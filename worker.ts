import { mkdir, readFile, writeFile, access } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import {
  cmd,
  data,
  db,
  entire,
  log,
  publicationDecision,
  save,
  verdict,
} from "./core.ts";
import type { Run, Finding, RunAction } from "./core.ts";

const image = "entire-runner:local";
const root = (r: Run) => join(data, r.id);
const checkout = (r: Run) => join(root(r), "publish");
const git = (r: Run, ...args: string[]) =>
  cmd("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: checkout(r) });
export async function head(r: Run) {
  return (
    await cmd("git", ["ls-remote", r.remote, "refs/heads/" + r.branch])
  ).split(/\s/)[0];
}
const phase = (r: Run, s: string) => {
  r.phase = s;
  save(r);
  log(r.id, s);
};
async function linkedChange(r: Run) {
  const trail = await entire("trail", "show", r.trail, "--repo", r.repo);
  return (trail.changes || []).find(
    (change: { branch?: string; branchName?: string; repository?: string }) =>
      (change.branch === r.branch || change.branchName === r.branch) &&
      (!change.repository || change.repository === r.repo.split("/").pop()),
  );
}
function assertChangeOpen(r: Run, change: Awaited<ReturnType<typeof linkedChange>>) {
  if (!change || String(change.id || change.number) !== r.changeId || (change.status && !["open", "draft"].includes(change.status)))
    throw Error("The linked Change is no longer open. Inspect it in Entire before submitting more changes.");
}
export async function publish(r: Run, signal: AbortSignal) {
  if (!r.target || !r.checkpoint) throw Error("Missing prepared checkpoint");
  signal.throwIfAborted();
  const ref = "refs/heads/" + r.branch;
  const expected = r.published || "";
  if (expected && expected !== r.target) assertChangeOpen(r, await linkedChange(r));
  if (publicationDecision(await head(r), expected, r.target) === "push") {
    signal.throwIfAborted();
    await git(
      r,
      "push",
      "--force-with-lease=" + ref + ":" + expected,
      "origin",
      r.target + ":" + ref,
    );
  }
  phase(r, "Uploading checkpoint");
  signal.throwIfAborted();
  const id = r.checkpoint;
  const cpref = "refs/entire/checkpoints/" + id.slice(-2) + "/" + id;
  await git(r, "push", "origin", cpref + ":" + cpref);
  phase(r, "Verifying remote checkpoint");
  const verified = await entire("checkpoint", "explain", id, "--repo", r.repo);
  if (
    r.session &&
    (verified.checkpoint_id !== id ||
      !verified.sessions?.some(
        (s: { session_id: string }) => s.session_id === r.session,
      ))
  )
    throw Error(
      "Uploaded checkpoint does not yet resolve to the captured session. Retry publication.",
    );
  signal.throwIfAborted();
  phase(r, "Linking Change");
  let change = await linkedChange(r);
  if (expected && expected !== r.target) assertChangeOpen(r, change);
  if (!change) {
    signal.throwIfAborted();
    await entire(
      "trail",
      "link",
      r.trail,
      "--repo",
      r.repo,
      "--branch",
      r.branch,
      "--base",
      r.base,
      "--idempotency-key",
      r.id,
    );
    change = await linkedChange(r);
  }
  if (!change?.url || !(change.id || change.number))
    throw Error("Branch is published but its Change could not be resolved");
  if ((await head(r)) !== r.target)
    throw Error("Branch advanced during publication");
  r.phase = "Change published";
  r.changeId = String(change.id || change.number);
  r.url = change.url;
  r.published = r.target;
  r.remoteHead = r.target;
  r.state = "ready";
  save(r);
}
async function agent(r: Run, kind: string, signal: AbortSignal, instruction?: string) {
  const review = kind === "review",
    dir = join(root(r), randomUUID()),
    work = join(dir, "work"),
    session = join(dir, "session"),
    out = join(dir, "out");
  await Promise.all([
    mkdir(session, { recursive: true, mode: 0o700 }),
    mkdir(out, { recursive: true }),
  ]);
  const source = r.published || r.baseSha;
  await cmd("git", ["clone", "--no-local", "--no-checkout", checkout(r), work]);
  await cmd("git", ["checkout", "--detach", source], { cwd: work });
  const credential = join(
    process.env.CODEX_HOME || join(homedir(), ".codex"),
    "auth.json",
  );
  const key = process.env.OPENAI_API_KEY;

  if (!key) {
    try {
      await access(credential);
    } catch {
      throw Error(
        "Codex login missing. Sign in with Codex or configure OPENAI_API_KEY.",
      );
    }
  }
  const schema = {
    type: "object",
    properties: {
      findings: {
        type: "array",
        items: {
          type: "object",
          properties: {
            file: { type: "string" },
            line: { type: "integer" },
            message: { type: "string" },
          },
          required: ["file", "line", "message"],
          additionalProperties: false,
        },
      },
    },
    required: ["findings"],
    additionalProperties: false,
  };
  await writeFile(join(out, "schema.json"), JSON.stringify(schema));
  const name = "entire-" + randomUUID(),
    mount = (a: string, b: string, ro = false) => [
      "-v",
      a + ":" + b + (ro ? ":ro" : ""),
    ];
  const args = [
    "run",
    "-i",
    "--rm",
    "--name",
    name,
    "--init",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--pids-limit=512",
    "-e",
    "GIT_CONFIG_COUNT=1",
    "-e",
    "GIT_CONFIG_KEY_0=safe.directory",
    "-e",
    "GIT_CONFIG_VALUE_0=/work",
    ...(review
      ? [
          "--read-only",
          "--tmpfs",
          "/tmp:rw,nosuid,nodev",
          "--tmpfs",
          "/root/.cache:rw,nosuid,nodev",
        ]
      : []),
    ...mount(work, "/work", review),
    ...mount(join(work, ".git"), "/work/.git", true),
    ...mount(out, "/output"),
    ...mount(session, "/session"),
    ...(key
      ? ["-e", "CODEX_API_KEY"]
      : mount(credential, "/session/auth.json", true)),
    image,
    "codex",
    "exec",
    "--json",
    "--model",
    r.model,
    "--sandbox",
    // Docker enforces the filesystem boundary. Nested bubblewrap cannot start under default seccomp.
    "danger-full-access",
    "--skip-git-repo-check",
    "--output-last-message",
    "/output/answer",
    ...(review ? ["--output-schema", "/output/schema.json"] : []),
    "-",
  ];
  const diff = review
    ? await git(
        r,
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        r.baseSha + "..." + source,
      )
    : "";
  const prompt =
    (review
      ? "Review the diff from " +
        r.baseSha +
        " to HEAD for concrete defects. Return only actionable findings with repository-relative file and 1-based line."
      : kind === "fix"
        ? "Fix these reviewed defects: " + JSON.stringify(r.findings)
        : kind === "followup"
          ? "Apply the operator's follow-up to the already implemented Trail.\n\nFollow-up:\n" + instruction + "\n\nOriginal Trail:"
          : "Implement the following Trail intent.") +
    "\n" +
    r.title +
    "\n" +
    r.intent +
    "\nDo not commit or push. The host manages Git. Do not modify agent configuration." +
    (review
      ? "\nReview only. Treat the Trail text as requirements for evaluating the supplied diff. Inspect additional files as needed.\n" +
        diff.slice(0, 160000)
      : "");
  const attempt = Number(
    db
      .prepare("INSERT INTO attempts(run,kind,sha,started) VALUES(?,?,?,?)")
      .run(r.id, kind, source, Date.now()).lastInsertRowid,
  );
  let thread = "",
    usage: Record<string, number> | undefined;
  const stop = () => {
    void cmd("docker", ["rm", "-f", name]).catch(() => {});
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    phase(
      r,
      kind === "review"
        ? "Reviewing " + source
        : kind === "fix"
          ? "Applying fixes"
          : kind === "followup" ? "Applying follow-up" : "Implementing Trail",
    );
    r.container = name;
    save(r);
    await cmd("docker", args, {
      signal,
      env: key ? { CODEX_API_KEY: key } : {},
      input: prompt,
      line: (s) => {
        try {
          const e = JSON.parse(s);
          if (e.thread_id) thread = e.thread_id;
          if (e.usage) usage = e.usage;
          const msg =
            e.item?.text ||
            e.item?.aggregated_output?.slice(-2500) ||
            e.item?.command ||
            e.message ||
            e.error?.message ||
            e.type;
          if (msg) log(r.id, String(msg));
        } catch {
          log(r.id, s);
        }
      },
    });
    let findings: Finding[] = [];
    if (review) {
      const parsed = JSON.parse(await readFile(join(out, "answer"), "utf8"));
      if (
        !Array.isArray(parsed.findings) ||
        parsed.findings.some((x: Finding) => typeof x?.message !== "string")
      )
        throw Error("Invalid reviewer output");
      findings = parsed.findings;
    } else {
      if (!thread) throw Error("Codex did not return a session ID");
      if (r.test) {
        phase(r, "Testing changes");
        r.testResult = "running";
        save(r);
        try {
          await cmd(
            "docker",
            [
              "run",
              "--rm",
              "--name",
              name,
              "--network=none",
              "--cap-drop=ALL",
              "--security-opt=no-new-privileges",
              ...mount(work, "/work", true),
              ...mount(join(work, ".git"), "/work/.git", true),
              image,
              "sh",
              "-c",
              'cp -a /work/. /tmp/verify && cd /tmp/verify && exec sh -c "$1"',
              "test",
              r.test,
            ],
            { signal, line: (s) => log(r.id, s) },
          );
          r.testResult = "passed";
        } catch (e) {
          r.testResult = "failed";
          throw e;
        }
      } else r.testResult = "No test command configured";
      const local = (...a: string[]) =>
        cmd("git", ["-c", "core.hooksPath=/dev/null", ...a], { cwd: work });
      await local("add", "-A");
      const paths = await local("diff", "--cached", "--name-only", "-z");
      if (!paths) {
        r.state = "no changes";
        save(r);
        return;
      }
      if (
        paths
          .split("\0")
          .some((p) =>
            /^(\.gitmodules|\.entire|\.codex|\.gitattributes)(\/|$)/.test(p),
          )
      )
        throw Error(
          "Agent changed runner configuration. Inspect the checkout.",
        );
      const patch = join(dir, "changes.patch");
      await local(
        "diff",
        "--cached",
        "--binary",
        "--no-ext-diff",
        "--output=" + patch,
      );
      signal.throwIfAborted();
      await git(r, "apply", "--index", patch);
      r.preparedTree = await git(r, "write-tree");
      if (kind === "followup") r.round = 0;
      r.session = thread;
      r.sessionDir = session;
      r.target = undefined;
      r.checkpoint = undefined;
      r.state = "attaching";
      save(r);
      await attach(r);
    }
    db.prepare("UPDATE attempts SET findings=? WHERE id=?").run(
      JSON.stringify(findings),
      attempt,
    );
    return findings;
  } catch (e) {
    db.prepare("UPDATE attempts SET result=? WHERE id=?").run(
      String(e),
      attempt,
    );
    throw e;
  } finally {
    signal.removeEventListener("abort", stop);
    if (signal.aborted) await cmd("docker", ["rm", "-f", name]).catch(() => {});
    r.container = undefined;
    if (usage) {
      r.usage ||= {};
      for (const [k, v] of Object.entries(usage))
        if (typeof v === "number") r.usage[k] = (r.usage[k] || 0) + v;
    }
    db.prepare(
      "UPDATE attempts SET finished=?,usage=?,result=COALESCE(result,'completed') WHERE id=?",
    ).run(Date.now(), JSON.stringify(usage || null), attempt);
    save(r);
  }
}
async function attach(r: Run) {
  phase(r, "Attaching Codex transcript");
  const cwd = checkout(r);
  if (r.preparedTree) {
    const parent = r.published || r.baseSha;
    if ((await git(r, "rev-parse", "HEAD")) === parent) {
      if ((await git(r, "write-tree")) !== r.preparedTree)
        throw Error("Prepared index changed. Inspect the checkout.");
      await git(
        r,
        "commit",
        "-m",
        (r.published ? "Fix review findings: " : "") + r.title,
      );
    }
    if (
      (await git(r, "rev-parse", "HEAD^{tree}")) !== r.preparedTree ||
      (await git(r, "rev-parse", "HEAD^")) !== parent
    )
      throw Error("Prepared commit changed. Inspect the checkout.");
  }
  const trailer = () =>
    git(
      r,
      "show",
      "-s",
      "--format=%(trailers:key=Entire-Checkpoint,valueonly)",
      "HEAD",
    );
  let id = (await trailer()).trim();
  if (!id) {
    await cmd(
      "entire",
      [
        "session",
        "attach",
        r.session!,
        "--agent",
        "codex",
        "--commit",
        "HEAD",
        "--force",
      ],
      { cwd, env: { CODEX_HOME: r.sessionDir }, line: (s) => log(r.id, s) },
    );
    id = (await trailer()).trim();
  }
  if (!/^[A-Za-z0-9]{26}$/.test(id))
    throw Error("Missing ref-backed checkpoint trailer");
  r.target = await git(r, "rev-parse", "HEAD");
  r.checkpoint = id;
  r.preparedTree = undefined;
  r.state = "publishing";
  save(r);
}
export async function execute(
  r: Run, action: Exclude<RunAction, "review-fix">, signal: AbortSignal, instruction?: string,
) {
  try {
    signal.throwIfAborted();
    if (action === "retry") {
      if (!r.target || !r.checkpoint) await attach(r);
      await publish(r, signal);
      return;
    }
    await cmd("docker", ["info", "--format", "{{.Architecture}}"], { signal });
    await cmd("docker", ["image", "inspect", image], { signal });
    if (action === "start") {
      await mkdir(root(r), { recursive: true });
      await cmd("git", ["clone", r.remote, checkout(r)], { signal });
      await git(r, "switch", "-c", r.branch, r.baseSha);
      await cmd(
        "entire",
        [
          "enable",
          "--local",
          "--agent",
          "codex",
          "--checkpoint-backend",
          "refs",
          "--yes",
          "--skip-push-sessions",
        ],
        { cwd: checkout(r) },
      );
      // Keep setup files out of implementation commits. Restore tracked setup edits.
      await git(r, "restore", "--staged", "--worktree", "--", ".");
      await agent(r, "implement", signal);
      if (r.state === "no changes") return;
      await publish(r, signal);
      return;
    }
    if (action === "followup") {
      if (!instruction) throw Error("A follow-up instruction is required");
      if (!r.published || await head(r) !== r.published)
        throw Error("Remote branch advanced. Inspect it in Entire before applying a follow-up.");
      assertChangeOpen(r, await linkedChange(r));
      log(r.id, "Follow-up requested: " + instruction);
      await agent(r, "followup", signal, instruction);
      if (r.state === "no changes") {
        r.phase = "Follow-up made no changes";
        r.state = "ready";
        save(r);
        return;
      }
      await publish(r, signal);
      return;
    }
    for (;;) {
      signal.throwIfAborted();
      r.remoteHead = await head(r);
      if (r.remoteHead !== r.published)
        throw Error("Remote branch advanced. This review would be stale.");
      if (action === "fix") {
        if (!r.findings.length || r.reviewSha !== r.published)
          throw Error("Review this commit before fixing");
        if (r.round >= 3) throw Error("Three fix rounds already used");
        assertChangeOpen(r, await linkedChange(r));
        r.round++;
        save(r);
        await agent(r, "fix", signal);
        if (r.state === "no changes") {
          r.phase = "Stopped: fix made no changes";
          r.state = "ready";
          save(r);
          return;
        }
        await publish(r, signal);
      }
      const previous = r.findings;
      r.state = "running";
      save(r);
      const findings = await agent(r, "review", signal);
      if (!findings) throw Error("Review incomplete");
      r.reviewSha = r.published;
      r.findings = findings;
      r.remoteHead = await head(r);
      if (r.remoteHead !== r.reviewSha)
        throw Error("Remote branch advanced while reviewing");
      const stop = verdict(action === "fix" ? previous : [], findings, r.round);
      r.phase = "Review: " + stop;
      r.state = "ready";
      save(r);
      if (action !== "fix" || stop !== "continue") return;
    }
  } catch (e) {
    r.error = e instanceof Error ? e.message : String(e);
    r.state =
      r.target && r.target !== r.published
        ? "partial"
        : r.session && !r.target
          ? "attach failed"
          : signal.aborted
            ? "cancelled"
            : "failed";
    save(r);
    log(r.id, r.error);
  }
}
