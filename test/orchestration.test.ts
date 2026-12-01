import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Run } from "../core.ts";

test("launches a comparison from one base, cancels its queued work, and starts with Docker offline", { timeout: 15000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "trail-orchestration-"));
  const base = "a".repeat(40);
  const trailId = "01AAAAAAAAAAAAAAAAAAAAAAAA";
  const repo = "et/test/demo";
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  let child: ReturnType<typeof spawn> | undefined;
  let database: Awaited<typeof import("../core.ts")>["db"] | undefined;
  try {
    await once(probe, "listening");
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const origin = "http://127.0.0.1:" + port;
    process.env.RUNNER_DATA = root;
    const { db, save } = await import("../core.ts");
    database = db;
    save({
      id: "previous", repo, trail: trailId, title: "Previous run", intent: "", remote: "entire://fixture",
      base: "main", baseSha: base, branch: "codex/previous", model: "one", test: "", state: "running",
      phase: "Testing changes", created: 1, updated: 1, findings: [], round: 0, container: "entire-previous",
    });
    await Promise.all([
      writeFile(join(root, "entire"), `#!/bin/sh
case "$1 $2" in
  "repo view") echo '{"id":"repo-fixture","placements":[{"role":"primary","cloneUrl":"entire://fixture"}]}' ;;
  "trail show") echo '{"id":"${trailId}","number":1,"title":"Trail fixture","repoIds":["repo-fixture"],"status":"open"}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 }),
      writeFile(join(root, "git"), `#!/bin/sh
test "$1 $2" = 'ls-remote --symref' || exit 1
printf 'ref: refs/heads/main\tHEAD\n%s\tHEAD\n' '${base}'
`, { mode: 0o700 }),
      writeFile(join(root, "docker"), '#!/bin/sh\nif test "$1" = info; then exec sleep 10; fi\necho "daemon offline" >&2\nexit 1\n', { mode: 0o700 }),
    ]);
    child = spawn(process.execPath, ["server.ts"], {
      env: { ...process.env, PATH: root + ":" + process.env.PATH, PORT: String(port), RUNNER_CONCURRENCY: "2" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await Promise.race([
      once(child.stdout!, "data"),
      once(child, "exit").then(([code]) => { throw Error("Server exited at startup with " + code); }),
    ]);
    const get = async (): Promise<{ runs: Run[]; activeIds: string[]; capacity: number }> =>
      (await fetch(origin + "/api/runs")).json();
    const post = (path: string, body: object) => fetch(origin + "/api/" + path, {
      method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const recovered = (await get()).runs.find((run) => run.id === "previous");
    assert.equal(recovered?.state, "interrupted");
    assert.equal(recovered.container, "entire-previous");

    const result = await post("runs", { repo, trail: "1", models: ["one", "two", "three"], test: "", autoReview: true });
    const comparison: { id: string; ids: string[]; error?: string } = await result.json();
    assert.equal(result.status, 200, comparison.error);
    assert.equal(comparison.ids.length, 3);
    assert.equal(comparison.id, comparison.ids[0]);
    const [one, two, three] = comparison.ids;
    const initial = await get();
    assert.equal(initial.capacity, 2);
    assert.deepEqual(initial.activeIds, [one, two]);
    const variants = initial.runs.filter((run) => comparison.ids.includes(run.id));
    assert.equal(new Set(variants.map((run) => run.groupId)).size, 1);
    assert.ok(variants.every((run) => run.groupId && run.baseSha === base && run.autoReview));
    assert.equal(new Set(variants.map((run) => run.branch)).size, 3);
    assert.equal(variants.find((run) => run.id === three)?.state, "queued");
    assert.equal((await post("action", { id: three, action: "cancel" })).status, 200);
    for (const id of [one, two])
      assert.equal((await post("action", { id, action: "cancel" })).status, 200);
    for (let attempt = 0; attempt < 50 && (await get()).activeIds.length; attempt++) await delay(15);
    const complete = await get();
    assert.deepEqual(complete.activeIds, []);
    assert.ok(complete.runs.filter((run) => comparison.ids.includes(run.id)).every((run) => run.state === "cancelled"));
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const ended = once(child, "exit");
      child.kill();
      await ended;
    }
    database?.close();
    await rm(root, { recursive: true, force: true });
  }
});
