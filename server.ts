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
  runs,
  save,
  validRepo,
} from "./core.ts";
import type { Run } from "./core.ts";
import { execute, head } from "./worker.ts";
const port = Number(process.env.PORT || 4173),
  host = "127.0.0.1",
  origin = "http://" + host + ":" + port;
// Hold a separate SQLite write lock for the service lifetime, including across ports.
const singleton = new DatabaseSync(join(data, "worker-lock.sqlite"));
singleton.exec("BEGIN EXCLUSIVE");
let active: { id: string; ctrl: AbortController } | undefined;
let sessionApiKey = process.env.OPENAI_API_KEY || "";
function start(r: Run, action: string) {
  if (active) throw Error("Worker busy");
  const ctrl = new AbortController();
  active = { id: r.id, ctrl };
  r.state = "running";
  r.error = undefined;
  save(r);
  void execute(r, action, ctrl.signal, sessionApiKey).finally(() => {
    active = undefined;
  });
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
        if (s.length > 16000) throw Error("Request too large");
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
        return json({ repos, model: process.env.RUNNER_MODEL || model, models, hasApiKey: !!sessionApiKey });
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
      if (u.pathname === "/api/runs")
        return json({ runs: runs(), active: active?.id });
      if (u.pathname === "/api/attempts")
        return json(
          db
            .prepare("SELECT * FROM attempts WHERE run=? ORDER BY id")
            .all(q("id")),
        );
      if (u.pathname === "/api/head") {
        const r = runs().find((r) => r.id === q("id"));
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
    if (req.method === "POST" && u.pathname === "/api/runs") {
      const b = await body();
      if (
        typeof b.model !== "string" ||
        !/^[-\w.]{1,100}$/.test(b.model) ||
        typeof b.test !== "string"
      )
        throw Error("Enter a model and valid test command");
      const d = await detail(b.repo, b.trail);
      if (d.t.status !== "open") throw Error("Trail is closed");
      const id = randomUUID();
      const r: Run = {
        id,
        repo: b.repo,
        trail: d.t.id,
        title: d.t.title,
        intent: d.t.body || "",
        remote: d.remote,
        base: d.base,
        baseSha: d.baseSha,
        branch: "codex/trail-" + d.t.number + "-" + id.slice(0, 8),
        model: b.model,
        test: b.test,
        state: "queued",
        phase: "Preparing",
        created: Date.now(),
        updated: Date.now(),
        findings: [],
        round: 0,
      };
      start(r, "start");
      return json({ id });
    }
    if (req.method === "POST" && u.pathname === "/api/credentials") {
      const b = await body();
      if (typeof b.apiKey !== 'string' || !b.apiKey.trim() || b.apiKey.length > 4096) throw Error('Enter a valid API key');
      sessionApiKey = b.apiKey.trim();
      return json({ ok: true });
    }
    if (req.method === "POST" && u.pathname === "/api/action") {
      const b = await body(),
        r = runs().find((x) => x.id === b.id);
      if (!r) throw Error("Run not found");
      if (b.action === "cancel" && active?.id === r.id) {
        active.ctrl.abort();
        return json({ ok: true });
      }
      if (
        b.action === "retry" &&
        ["partial", "attach failed"].includes(r.state)
      )
        start(r, "retry");
      else if (
        ["review", "fix"].includes(b.action) &&
        r.published &&
        r.target === r.published
      )
        start(r, b.action);
      else throw Error("Action unavailable");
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
for (const r of runs()) {
  if (r.container) {
    const list = await cmd("docker", [
      "ps",
      "-aq",
      "--filter",
      "name=^/" + r.container + "$",
    ]);
    if (list) await cmd("docker", ["rm", "-f", r.container]);
    r.container = undefined;
    save(r);
  }
}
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
});
