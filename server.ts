import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, extname, resolve } from "node:path";
import { homedir } from "node:os";
import {
  cmd,
  data,
  db,
  detail,
  entire,
  getRun,
  log,
  runs,
  save,
  validRepo,
} from "./core.ts";
import type { Run, RunAction } from "./core.ts";
import { execute, head } from "./worker.ts";
import { createScheduler } from "./scheduler.ts";
import { estimateCost, loadRates } from "./usage.ts";
import { draftPlan, publishPlan } from "./planner.ts";
import { createEpic, listEpics, syncEpics, updateEpic } from "./epics.ts";
const port = Number(process.env.PORT || 4173),
  host = "127.0.0.1",
  origin = "http://" + host + ":" + port;
// Hold a separate SQLite write lock for the service lifetime, including across ports.
const singleton = new DatabaseSync(join(data, "worker-lock.sqlite"));
singleton.exec("BEGIN EXCLUSIVE");
const capacity = Number(process.env.RUNNER_CONCURRENCY || 2);
if (!Number.isInteger(capacity) || capacity < 1 || capacity > 4)
  throw Error("RUNNER_CONCURRENCY must be between 1 and 4");
const rates = loadRates(process.env.RUNNER_MODEL_PRICES);

async function cleanupContainer(run: Run) {
  if (!run.container) return;
  const signal = AbortSignal.timeout(3000);
  const ids = await cmd("docker", ["ps", "-aq", "--filter", "name=^/" + run.container + "$"], { signal });
  if (ids) await cmd("docker", ["rm", "-f", run.container], { signal });
  run.container = undefined;
  save(run);
}

const scheduler = createScheduler(capacity, async ({ run, action, instruction }, signal) => {
  await cleanupContainer(run);
  const continueWith = async (next: "review" | "fix") => {
    run.state = "running";
    run.phase = "Starting automatic " + next;
    save(run);
    await execute(run, next, signal);
  };
  const first = action === "review-fix" ? "review" : action;
  await execute(run, first, signal, instruction);
  if (signal.aborted || run.state !== "ready") return;
  const reviewAfterPublication = run.autoReview && (action === "start" || action === "retry");
  if (reviewAfterPublication && run.reviewSha !== run.published)
    await continueWith("review");
  if (
    (reviewAfterPublication || action === "review-fix") && !signal.aborted &&
    run.state === "ready" && run.reviewSha === run.published && run.findings.length && run.round < 3
  ) await continueWith("fix");
});

function makeRun(
  repo: string, d: Awaited<ReturnType<typeof detail>>, model: string, test: string,
  options: { id?: string; groupId?: string; autoReview?: boolean } = {},
): Run {
  const id = options.id ?? randomUUID();
  return {
    id, repo, trail: d.t.id, title: d.t.title, intent: d.t.body || "",
    remote: d.remote, base: d.base, baseSha: d.baseSha,
    branch: "codex/trail-" + d.t.number + "-" + id.slice(0, 8), model, test,
    state: "queued", phase: "Preparing", created: Date.now(), updated: Date.now(), findings: [], round: 0,
    groupId: options.groupId, autoReview: options.autoReview,
  };
}

function sync() {
  void syncEpics({
    getRun,
    async enqueue({ id, repo, trail, model, test }, isCurrent) {
      if (getRun(id)) return;
      const d = await detail(repo, trail);
      if (d.t.status !== "open") throw Error("Trail is closed");
      if (!isCurrent() || getRun(id)) return;
      scheduler.enqueue([{ run: makeRun(repo, d, model, test, { id }), action: "start" }]);
    },
  }).catch((error: unknown) => console.error("Epic sync failed:", error));
}

function validModel(model: unknown): model is string {
  return typeof model === "string" && /^[-\w.]{1,100}$/.test(model);
}
const server = http.createServer(async (req, res) => {
  try {
    if (
      req.headers.host !== host + ":" + port &&
      req.headers.host !== "localhost:" + port
    )
      throw Error("Invalid host");
    const u = new URL(req.url || "/", origin),
      q = (k: string) => u.searchParams.get(k) || "";
    if (
      req.method === "POST" &&
      (req.headers.origin !== "http://" + req.headers.host ||
        req.headers["content-type"] !== "application/json")
    )
      throw Error("Expected a same-origin JSON request");
    const json = (v: unknown) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(v));
    };
    const body = async () => {
      let s = "";
      for await (const b of req) {
        s += b;
        if (s.length > 24000) throw Error("Request too large");
      }
      return JSON.parse(s || "{}");
    };
    if (req.method === "GET") {
      if (u.pathname === "/api/catalog") {
        const projects = await entire("project", "list");
        const repos = (
          await Promise.all(
            projects.map(async (p: any) =>
              (await entire("repo", "list", "--project", p.id, "--all"))
                .filter(
                  (r: any) =>
                    r.provider === "entire" && r.capabilities?.canPush,
                )
                .map((r: any) => "et/" + p.name + "/" + r.name),
            ),
          )
        ).flat();
        let model = "";
        try {
          model =
            (
              await readFile(
                join(
                  process.env.CODEX_HOME || join(homedir(), ".codex"),
                  "config.toml",
                ),
                "utf8",
              )
            ).match(/^model\s*=\s*"([^"]+)"/m)?.[1] || "";
        } catch {}
        let models: { slug: string; display_name: string }[] = [];
        try {
          const cache = JSON.parse(await readFile(join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'models_cache.json'), 'utf8'));
          models = cache.models.filter((item: any) => item.visibility === 'list' && typeof item.slug === 'string').map((item: any) => ({slug: item.slug, display_name: item.display_name || item.slug}));
        } catch {}
        return json({ repos, model: process.env.RUNNER_MODEL || model, models });
      }
      if (u.pathname === "/api/trails") {
        const repo = validRepo(q("repo"));
        let cursor = "";
        const items = [];
        do {
          const page = await entire(
            "trail",
            "list",
            "--project",
            repo.split("/").slice(0, 2).join("/"),
            "--repo",
            repo,
            "--status",
            "open",
            ...(cursor ? ["--page-token", cursor] : []),
          );
          items.push(...page.items);
          cursor = page.nextPageToken;
        } while (cursor);
        return json(items);
      }
      if (u.pathname === "/api/trail")
        return json(await detail(q("repo"), q("trail")));
      if (u.pathname === "/api/runs") {
        const activeIds = scheduler.activeIds();
        return json({
          runs: runs().map((run) => ({ ...run, estimatedCostUsd: estimateCost(rates.get(run.model), run.usage) })),
          active: activeIds[0], activeIds, capacity,
        });
      }
      if (u.pathname === "/api/epics") return json({ epics: listEpics() });
      if (u.pathname === "/api/attempts")
        return json(
          db
            .prepare("SELECT * FROM attempts WHERE run=? ORDER BY id")
            .all(q("id")),
        );
      if (u.pathname === "/api/head") {
        const r = getRun(q("id"));
        return json({ sha: r?.published ? await head(r) : null });
      }
      if (u.pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
        });
        res.write(": connected\n\n");
        let seq = Number(req.headers["last-event-id"] || 0);
        const flush = () => {
          for (const e of db
            .prepare(
              "SELECT * FROM events WHERE run=? AND seq>? ORDER BY seq LIMIT 250",
            )
            .all(q("id"), seq)) {
            seq = Number(e.seq);
            res.write("id: " + seq + "\ndata: " + JSON.stringify(e) + "\n\n");
          }
        };
        flush();
        const t = setInterval(flush, 800);
        req.on("close", () => clearInterval(t));
        return;
      }
      if (u.pathname === "/" || /^\/assets\/[\w.-]+$/.test(u.pathname)) {
        const file = resolve(
          "dist" + (u.pathname === "/" ? "/index.html" : u.pathname),
        );
        res.setHeader(
          "Content-Type",
          (
            {
              ".html": "text/html",
              ".js": "text/javascript",
              ".css": "text/css",
            } as Record<string, string>
          )[extname(file)] || "application/octet-stream",
        );
        return res.end(await readFile(file));
      }
    }
    if (req.method === "POST" && u.pathname === "/api/plans/draft")
      return json(await draftPlan(await body()));
    if (req.method === "POST" && u.pathname === "/api/plans/publish")
      return json(await publishPlan(await body()));
    if (req.method === "POST" && u.pathname === "/api/epics") {
      const epic = await createEpic(await body());
      sync();
      return json(epic);
    }
    if (req.method === "POST" && u.pathname === "/api/epics/action") {
      const epic = updateEpic(await body());
      sync();
      return json(epic);
    }
    if (req.method === "POST" && u.pathname === "/api/runs") {
      const b = await body();
      const models: unknown = b.models ?? [b.model];
      if (
        !Array.isArray(models) || !models.length || models.length > 4 ||
        !models.every(validModel) || new Set(models).size !== models.length ||
        typeof b.test !== "string" || b.test.length > 2000 ||
        (b.autoReview !== undefined && typeof b.autoReview !== "boolean")
      )
        throw Error("Enter up to four distinct models and a valid test command");
      const repo = validRepo(b.repo);
      const d = await detail(repo, b.trail);
      if (d.t.status !== "open") throw Error("Trail is closed");
      const groupId = models.length > 1 ? randomUUID() : undefined;
      const jobs = models.map((model) => ({
        run: makeRun(repo, d, model, b.test, { groupId, autoReview: b.autoReview }),
        action: "start" as const,
      }));
      scheduler.enqueue(jobs);
      const ids = jobs.map(({ run }) => run.id);
      return json({ id: ids[0], ids });
    }
    if (req.method === "POST" && u.pathname === "/api/action") {
      const b = await body();
      const r = typeof b.id === "string" ? getRun(b.id) : undefined;
      if (!r) throw Error("Run not found");
      if (b.action === "cancel") {
        scheduler.cancel(r);
        return json({ ok: true });
      }
      let action: RunAction;
      if (
        b.action === "retry" &&
        ["partial", "attach failed"].includes(r.state)
      )
        action = "retry";
      else if (
        (b.action === "review" || b.action === "fix" || b.action === "review-fix" || b.action === "followup") &&
        r.published &&
        r.target === r.published
      )
        action = b.action;
      else throw Error("Action unavailable");
      let instruction: string | undefined;
      if (action === "followup") {
        if (typeof b.instruction !== "string" || !b.instruction.trim() || b.instruction.length > 4000)
          throw Error("Enter a follow-up instruction up to 4,000 characters");
        instruction = b.instruction.trim();
      }
      scheduler.enqueue([{ run: r, action, instruction }]);
      return json({ ok: true });
    }
    res.writeHead(404);
    res.end();
  } catch (e) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({ error: e instanceof Error ? e.message : String(e) }),
    );
  }
});
await Promise.all(runs().filter((r) => r.container).map(async (r) => {
  try {
    await cleanupContainer(r);
  } catch {
    log(r.id, "Could not clean up the previous worker container. Cleanup will be retried before another action for this run.");
  }
}));
server.listen(port, host, () => {
  for (const r of runs()) {
    if (["attaching", "publishing", "running"].includes(r.state)) {
      r.state =
        r.target && r.target !== r.published
          ? "partial"
          : r.session && !r.target
            ? "attach failed"
            : "interrupted";
      r.error = "Service restarted during " + r.phase;
      save(r);
    }
  }
  db.prepare(
    "UPDATE attempts SET finished=?,result='interrupted' WHERE finished IS NULL",
  ).run(Date.now());
  console.log("Trail Runner at " + origin);
  scheduler.pump();
  sync();
  setInterval(sync, 15_000).unref();
});
