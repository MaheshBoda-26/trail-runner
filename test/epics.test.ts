import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";
import type { Run } from "../core.ts";

const temp = await mkdtemp(join(tmpdir(), "trail-runner-epics-"));
process.env.RUNNER_DATA = temp;
const { db } = await import("../core.ts");
const { createEpic, listEpics, syncEpics, updateEpic } = await import("../epics.ts");

after(async () => {
  db.close();
  await rm(temp, { recursive: true, force: true });
});
beforeEach(() => db.exec("DELETE FROM epics"));

const repo = "et/example/demo";
const first = "01M8K9FX5AYZ2N3VNWJJPJ6MHC";
const second = "01M8KBQA39NGZBTKXRWCMBZ5CK";
const input = { name: "Release", repo, trails: [first, second], model: "codex", test: "" };
const resolve = async () => [
  { id: first, title: "Foundation", status: "open" },
  { id: second, title: "Follow-up", status: "open" },
];

function fixture() {
  const runs = new Map<string, Run>();
  const queued: string[] = [];
  const readTrail = () => Promise.resolve({
    id: first,
    title: "Foundation",
    status: "open",
    changes: [{ id: "change-1", branch: "codex/step", status: "open" }],
  });
  const deps: Parameters<typeof syncEpics>[0] = {
    getRun: (id) => runs.get(id),
    enqueue: async ({ id, repo, trail, model, test }, isCurrent) => {
      if (!isCurrent()) return;
      assert(!runs.has(id));
      queued.push(id);
      runs.set(id, {
        id, repo, trail, model, test, state: "queued",
        title: "Step", intent: "", remote: "", base: "main", baseSha: "",
        branch: "codex/step", phase: "", findings: [], round: 0, created: 0, updated: 0,
      });
    },
    readTrail,
  };
  return { runs, queued, deps };
}

test("only the exact merged Change releases the next step", async () => {
  const epic = await createEpic(input, resolve);
  const [a, b] = epic.steps;
  const { runs, queued, deps } = fixture();
  await Promise.all([syncEpics(deps), syncEpics(deps)]);
  assert.deepEqual(queued, [a.runId]);
  assert.equal(listEpics()[0].steps[0].state, "queued");

  Object.assign(runs.get(a.runId)!, {
    state: "ready", target: "abc", published: "abc", changeId: "change-1", url: "https://entire.com/change",
  });
  const readTrail = deps.readTrail!;
  deps.readTrail = async () => {
    const trail = await readTrail(repo, first);
    trail.changes!.push({ id: "unrelated", branch: "codex/other", status: "merged" });
    return trail;
  };
  await syncEpics(deps);
  assert.equal(listEpics()[0].steps[0].state, "waiting for merge");
  assert.deepEqual(queued, [a.runId]);

  deps.readTrail = async () => { throw Error("temporary network failure"); };
  await syncEpics(deps);
  assert.equal(listEpics()[0].steps[0].error, "temporary network failure");
  assert.deepEqual(queued, [a.runId]);

  deps.readTrail = async () => ({
    ...await readTrail(repo, first),
    status: "open",
    changes: [{ id: "change-1", branch: "codex/step", status: "merged" }],
  });
  await syncEpics(deps);
  assert.equal(listEpics()[0].steps[0].state, "merged");
  assert.equal(listEpics()[0].steps[0].error, undefined);
  await syncEpics(deps);
  assert.deepEqual(queued, [a.runId, b.runId]);

  Object.assign(runs.get(b.runId)!, {
    state: "ready", target: "def", published: "def", changeId: "change-2",
  });
  deps.readTrail = async (repository, trail) => {
    assert.equal(repository, repo);
    assert.equal(trail, second);
    return {
      id: second, title: "Follow-up", status: "open",
      changes: [{ id: "change-2", status: "merged" }],
    };
  };
  await syncEpics(deps);
  assert.equal(listEpics()[0].state, "completed");
});

test("a failed step stops progression and requires an explicit retry", async () => {
  const epic = await createEpic(input, resolve);
  const [a, b] = epic.steps;
  const { runs, queued, deps } = fixture();
  await syncEpics(deps);
  Object.assign(runs.get(a.runId)!, { state: "failed", error: "Tests failed" });
  await syncEpics(deps);
  await syncEpics(deps);
  assert.equal(listEpics()[0].state, "blocked");
  assert.equal(listEpics()[0].steps[0].error, "Tests failed");
  assert.deepEqual(queued, [a.runId]);

  const reopened = updateEpic({ id: epic.id, action: "retry" });
  assert.notEqual(reopened.steps[0].runId, a.runId);
  assert.equal(reopened.steps[1].runId, b.runId);
  await syncEpics(deps);
  assert.deepEqual(queued, [a.runId, reopened.steps[0].runId]);
});

test("a partial publication keeps its original run on retry", async () => {
  const epic = await createEpic(input, resolve);
  const { runs, queued, deps } = fixture();
  await syncEpics(deps);
  const id = epic.steps[0].runId;
  Object.assign(runs.get(id)!, { state: "partial", target: "abc" });
  await syncEpics(deps);
  assert.equal(listEpics()[0].state, "blocked");
  Object.assign(runs.get(id)!, { state: "ready", published: "abc", changeId: "change-1" });
  updateEpic({ id: epic.id, action: "retry" });
  await syncEpics(deps);
  assert.deepEqual(queued, [id]);
  assert.equal(listEpics()[0].steps[0].state, "waiting for merge");
});

test("cancelling while resolving a step prevents it from being enqueued", async () => {
  const epic = await createEpic(input, resolve);
  const { queued, deps } = fixture();
  let resume!: () => void;
  const wait = new Promise<void>((done) => { resume = done; });
  const enqueue = deps.enqueue;
  deps.enqueue = async (input, isCurrent) => {
    await wait;
    return enqueue(input, isCurrent);
  };
  const sync = syncEpics(deps);
  updateEpic({ id: epic.id, action: "cancel" });
  resume();
  await sync;
  assert.equal(listEpics()[0].state, "cancelled");
  assert.deepEqual(queued, []);
  assert.throws(() => updateEpic({ id: epic.id, action: "retry" }), /unavailable/);
});

test("invalid or aliased duplicate selections never create an epic", async () => {
  await assert.rejects(createEpic({ ...input, trails: ["--project=demo", second] }, resolve), /Choose 2 to 10/);
  await assert.rejects(createEpic({ ...input, repo: "gh/example/demo" }, resolve), /native Entire/);
  const [trail] = await resolve();
  await assert.rejects(createEpic({ ...input, trails: ["1", first] }, async () => [trail, trail]), /only once/);
  assert.deepEqual(listEpics(), []);
});

test("creation resolves every selector and rejects a later Trail in a different repo", async () => {
  const bin = join(temp, "bin");
  await mkdir(bin);
  const shim = [
    "#!/bin/sh",
    'test "$#" -ge 4 || exit 99',
    'case "$1 $2" in',
    '  "repo view") test "$3 $4" = "et/example/demo --json" || exit 98',
    '    echo \'{"id":"demo-repo"}\' ;;',
    '  "trail show") test "$4 $5 $6" = "--repo et/example/demo --json" || exit 97',
    '    case "$3" in',
    `      1) echo '{"id":"${first}","title":"Foundation","status":"open","repoIds":["demo-repo"]}' ;;`,
    `      2) echo '{"id":"${second}","title":"Follow-up","status":"open","repoIds":["other-repo"]}' ;;`,
    '      *) exit 96 ;;',
    '    esac ;;',
    '  *) exit 95 ;;',
    'esac',
  ].join("\n");
  await writeFile(join(bin, "entire"), shim, { mode: 0o700 });
  const originalPath = process.env.PATH;
  process.env.PATH = bin + ":" + originalPath;
  try {
    await assert.rejects(createEpic({ ...input, trails: ["1", "2"] }), /step 2/);
    assert.deepEqual(listEpics(), []);
  } finally {
    process.env.PATH = originalPath;
  }
});
