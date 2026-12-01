// Opt-in acceptance exercise. Uses the real Docker/Codex worker and a local Git remote.
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import type { Run } from "../core.ts";
const parent = join(homedir(), ".cache", "entire-runner-acceptance");
await mkdir(parent, { recursive: true, mode: 0o700 });
process.env.RUNNER_DATA = await mkdtemp(join(parent, "repair-"));
const { cmd, data } = await import("../core.ts");
const { execute } = await import("../worker.ts");
const repo = join(data, "fixture.git"),
  dir = join(data, "sample", "publish"),
  bin = join(data, "bin");
await mkdir(dir, { recursive: true });
await mkdir(bin);
const cli = (await cmd("which", ["entire"])).trim();
await writeFile(
  join(bin, "entire"),
  `#!/bin/sh
case "$1 $2" in
 'checkpoint explain') exec "$REAL_ENTIRE" checkpoint explain "$3" --json ;;
 'trail show') echo '{"changes":[{"branch":"codex/fixture","id":"fixture","url":"https://example.invalid/fixture"}]}' ;;
 *) exec "$REAL_ENTIRE" "$@" ;;
esac
`,
  { mode: 0o700 },
);
Object.assign(process.env, {
  REAL_ENTIRE: cli,
  PATH: bin + ":" + process.env.PATH,
});
const git = (...args: string[]) => cmd("git", args, { cwd: dir });
await cmd("git", ["init", "--bare", "-b", "main", repo]);
await git("init", "-b", "main");
await git("remote", "add", "origin", repo);
await writeFile(join(dir, "README.md"), "# Sum fixture\n");
await git("add", ".");
await git("commit", "-m", "fixture base");
await git("push", "origin", "main");
const base = await git("rev-parse", "HEAD");
await git("switch", "-c", "codex/fixture");
await writeFile(join(dir, "sum.cjs"), "module.exports = (a, b) => a - b;\n");
await git("add", ".");
await git("commit", "-m", "Seed incorrect sum implementation");
await git("push", "origin", "codex/fixture");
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
  { cwd: dir },
);
await git("restore", "--staged", "--worktree", "--", ".");
const first = await git("rev-parse", "HEAD");
const r: Run = {
  id: "sample",
  repo: "et/fixture/sum",
  trail: "fixture",
  title: "Implement numeric addition",
  intent:
    "Export a function in sum.cjs returning the arithmetic sum of its two numeric arguments.",
  remote: repo,
  branch: "codex/fixture",
  base: "main",
  baseSha: base,
  target: first,
  published: first,
  changeId: "fixture",
  state: "ready",
  phase: "",
  created: Date.now(),
  updated: Date.now(),
  findings: [],
  round: 0,
  model: process.env.RUNNER_MODEL || "gpt-5.6-luna",
  test: `node -e "if(require('./sum.cjs')(3,2)!==5)process.exit(1)"`,
};
const signal = new AbortController().signal;
await execute(r, "review", signal);
assert.equal(r.state, "ready", r.error);
assert.ok(
  r.findings.some((x) => x.file?.includes("sum.cjs")),
  JSON.stringify(r.findings),
);
console.log("Seeded defect found at", r.reviewSha);
process.chdir(dir);
await execute(r, "fix", signal);
assert.equal(r.state, "ready", r.error);
assert.equal(r.testResult, "passed");
assert.notEqual(r.published, first);
assert.equal(r.reviewSha, r.published);
assert.equal(r.findings.length, 0);
console.log(
  "Fix and re-review passed at",
  r.published,
  "in",
  r.round,
  "round(s). Records:",
  data,
);
