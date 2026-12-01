import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Run } from "../core.ts";
const dir = await mkdtemp(join(tmpdir(), "entire-loop-"));
process.env.RUNNER_DATA = dir;
const { cmd, db } = await import("../core.ts");
const { execute } = await import("../worker.ts");
after(async () => {
  db.close();
  await rm(dir, { recursive: true, force: true });
});
test("worker handles failed tests, empty edits, missing login, cancellation and a reviewed repair", async () => {
  const bin = join(dir, "bin"),
    remote = join(dir, "upstream.git"),
    seed = join(dir, "seed");
  await mkdir(bin);
  await cmd("git", ["init", "--bare", "-b", "main", remote]);
  await cmd("git", ["init", "-b", "main", seed]);
  await cmd("git", ["-C", seed, "config", "user.name", "Test"]);
  await cmd("git", [
    "-C",
    seed,
    "config",
    "user.email",
    "test@example.invalid",
  ]);
  await writeFile(join(seed, "value"), "base");
  await cmd("git", ["-C", seed, "add", "."]);
  await cmd("git", ["-C", seed, "commit", "-m", "base"]);
  await cmd("git", ["-C", seed, "push", remote, "main"]);
  const sha = await cmd("git", ["-C", seed, "rev-parse", "HEAD"]);
  Object.assign(process.env, {
    PATH: bin + ":" + process.env.PATH,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
    CODEX_HOME: join(dir, "empty"),
  });
  delete process.env.OPENAI_API_KEY;
  await writeFile(
    join(bin, "entire"),
    `#!/bin/sh
case "$1 $2" in
"session attach")
 id=$(git rev-parse --short=26 HEAD)
 git commit --amend --no-edit --trailer "Entire-Checkpoint: $id" >/dev/null
 git update-ref "refs/entire/checkpoints/$(printf %s "$id" | cut -c25-26)/$id" HEAD ;;
"checkpoint explain") printf '{"checkpoint_id":"%s","sessions":[{"session_id":"fixture-session"}]}' "$3" ;;
"trail show") printf '{"changes":[{"id":"1","branch":"codex/repair","url":"https://entire.com/fixture","status":"%s"}]}' "\${TRAIL_CHANGE_STATUS:-open}" ;;
*) echo '{}' ;;
esac`,
    { mode: 0o700 },
  );
  await writeFile(
    join(bin, "docker"),
    `#!/usr/bin/env node
const fs=require('node:fs'), cp=require('node:child_process'), p=require('node:path');const a=process.argv.slice(2);
if(a[0]!=='run')process.exit(0);
const volume=(suffix)=>a.find(x=>x.endsWith(suffix))?.slice(0,-suffix.length);
const work=volume(':/work')||volume(':/work:ro'),out=volume(':/output');
if(!out){const result=cp.spawnSync('sh',['-c',a.at(-1)],{cwd:work,stdio:'inherit'});process.exit(result.status??1)}
let prompt='';process.stdin.on('data',s=>prompt+=s);process.stdin.on('end',()=>{
 if(prompt.includes('cancel fixture')){setTimeout(()=>{},5000);return}
 if(prompt.startsWith('Review')){const value=fs.readFileSync(p.join(work,'value'),'utf8'),bad=process.env.FORCE_ROUNDS||value==='broken';fs.writeFileSync(p.join(out,'answer'),JSON.stringify({findings:bad?[{file:'value',line:1,message:'Wrong value '+value}]:[]}))}
 else if(!prompt.includes('empty fixture'))fs.writeFileSync(p.join(work,'value'),prompt.includes('Write updated value')?'extended':process.env.FORCE_ROUNDS?String(Date.now()):prompt.startsWith('Fix')?'correct':'broken');
 console.log(JSON.stringify({thread_id:'fixture-session'}));console.log(JSON.stringify({usage:{input_tokens:10}}))
});`,
    { mode: 0o700 },
  );
  const make = (id: string, test = "") =>
    ({
      id,
      repo: "et/test/local",
      trail: "fixture",
      title: id,
      intent: id,
      remote,
      base: "main",
      baseSha: sha,
      branch: "codex/" + id,
      model: "test",
      test,
      state: "queued",
      phase: "",
      created: Date.now(),
      updated: Date.now(),
      findings: [],
      round: 0,
    }) as Run;
  const signal = new AbortController().signal,
    missing = make("missing");
  await execute(missing, "start", signal);
  assert.match(missing.error!, /login missing/);
  process.env.OPENAI_API_KEY = "test-only";
  const empty = make("empty fixture");
  empty.branch = "codex/empty";
  await execute(empty, "start", signal);
  assert.equal(empty.state, "no changes");
  const fail = make("tests", "exit 7");
  await execute(fail, "start", signal);
  assert.equal(fail.testResult, "failed");
  assert.equal(fail.published, undefined);
  const cancel = make("cancel fixture");
  cancel.branch = "codex/cancel";
  const ctrl = new AbortController();
  const watcher = setInterval(() => {
    if (cancel.phase === "Implementing Trail") ctrl.abort();
  }, 10);
  try {
    await execute(cancel, "start", ctrl.signal);
  } finally {
    clearInterval(watcher);
  }
  assert.equal(cancel.state, "cancelled");
  const run = make("repair", "test -s value");
  await execute(run, "start", signal);
  assert.equal(run.state, "ready", run.error);
  const first = run.published;
  await execute(run, "review", signal);
  assert.equal(run.reviewSha, first);
  assert.equal(run.findings[0].line, 1);
  await execute(run, "fix", signal);
  assert.equal(run.state, "ready", run.error);
  assert.equal(run.phase, "Review: clear");
  assert.equal(run.round, 1);
  assert.notEqual(run.published, first);
  assert.equal(run.reviewSha, run.published);
  process.env.FORCE_ROUNDS = "1";
  run.round = 0;
  await execute(run, "review", signal);
  await execute(run, "fix", signal);
  assert.equal(run.phase, "Review: round limit");
  assert.equal(run.round, 3);
  const previous = run.published;
  process.env.TRAIL_CHANGE_STATUS = "merged";
  await execute(run, "followup", signal, "Write updated value");
  assert.match(run.error!, /no longer open/);
  assert.equal(run.published, previous);
  assert.equal(run.round, 3);
  delete process.env.TRAIL_CHANGE_STATUS;
  await execute(run, "followup", signal, "Write updated value");
  assert.equal(run.state, "ready");
  assert.equal(run.changeId, "1");
  assert.equal(run.round, 0);
  assert.notEqual(run.published, previous);
  assert.equal(await cmd("git", ["--git-dir", remote, "show", "codex/repair:value"]), "extended");
});
