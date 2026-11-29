import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import type { Run } from "../core.ts";
const temp = await mkdtemp(join(tmpdir(), "trail-runner-test-"));
process.env.RUNNER_DATA = temp;
const { cmd, db, save, publicationDecision, verdict, validRepo } =
  await import("../core.ts");
const { publish, execute } = await import("../worker.ts");
after(async () => {
  db.close();
  await rm(temp, { recursive: true, force: true });
});
const finding = {
  file: "greet.cjs",
  line: 2,
  message: "Fails on an empty name",
};
test("fix loop stops on clear, repeated findings, and third round", () => {
  assert.equal(verdict([finding], [], 1), "clear");
  assert.equal(verdict([finding], [{ ...finding, line: 5 }], 2), "stalled");
  assert.equal(verdict([], [finding], 2), "continue");
  assert.equal(verdict([], [finding], 3), "round limit");
});
test("reject unrelated remote heads and non-native repo selectors", () => {
  assert.throws(() => publicationDecision("other", "old", "new"), /changed/);
  assert.equal(publicationDecision("new", "old", "new"), "verify");
  assert.throws(() => validRepo("--context=foo"));
  assert.throws(() => validRepo("gh/org/project"));
});
test("publication recovers after checkpoint upload failure and after linking; preserves competing branch", async () => {
  const bin = join(temp, "bin");
  await mkdir(bin);
  const repo = join(temp, "remote.git"),
    dir = join(temp, "acceptance", "publish");
  await mkdir(dir, { recursive: true });
  const git = (...args: string[]) => cmd("git", args, { cwd: dir });
  await cmd("git", ["init", "--bare", repo]);
  await git("init", "-b", "main");
  await git("config", "user.email", "runner@example.invalid");
  await git("config", "user.name", "Runner Test");
  await writeFile(join(dir, "example"), "base");
  await git("add", ".");
  await git("commit", "-m", "base");
  const base = await git("rev-parse", "HEAD");
  await git("remote", "add", "origin", repo);
  await writeFile(join(dir, "example"), "updated");
  await git("commit", "-am", "update");
  const target = await git("rev-parse", "HEAD");
  const r = {
    id: "acceptance",
    title: "acceptance",
    intent: "",
    model: "test",
    test: "",
    state: "publishing",
    phase: "",
    created: 0,
    updated: 0,
    repo: "et/test/demo",
    trail: "testtrail",
    branch: "codex/test",
    base: "main",
    baseSha: base,
    target,
    remote: repo,
    checkpoint: "01234567890123456789012345",
    findings: [],
    round: 0,
  } as Run;
  const signal = new AbortController().signal,
    oldPath = process.env.PATH;
  process.env.PATH = bin + ":" + oldPath;
  await writeFile(
    join(bin, "entire"),
    `#!/bin/sh
case "$1 $2" in
 "checkpoint explain") if test -e "$RUNNER_DATA/crash-once"; then mv "$RUNNER_DATA/crash-once" "$RUNNER_DATA/crashed"; kill -KILL "$PPID"; exit 1; fi; echo '{}' ;;
 "trail show") if test -e "$RUNNER_DATA/linked"; then echo '{"changes":[{"id":"change-1","branch":"codex/test","url":"https://entire.com/test"}]}'; else echo '{}'; fi ;;
 "trail link") test ! -e "$RUNNER_DATA/linked" || exit 2; touch "$RUNNER_DATA/linked"; echo '{}' ;;
 *) exit 3 ;;
esac\n`,
    { mode: 0o700 },
  );
  try {
    await assert.rejects(publish(r, signal));
    assert.equal(
      (await git("ls-remote", "origin", "refs/heads/codex/test")).split(
        /\s/,
      )[0],
      target,
    );
    await git(
      "update-ref",
      "refs/entire/checkpoints/45/" + r.checkpoint,
      target,
    );
    // Crash the service after the branch push and before Trail linking.
    const probe = createServer();
    probe.listen(0, "127.0.0.1");
    await once(probe, "listening");
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((done) => probe.close(() => done()));
    const origin = "http://127.0.0.1:" + port;
    const launch = async () => {
      const child = spawn(process.execPath, ["server.ts"], {
        env: { ...process.env, PORT: String(port) },
        stdio: ["ignore", "pipe", "pipe"],
      });
      await once(child.stdout, "data");
      return child;
    };
    const request = () =>
      fetch(origin + "/api/action", {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({ id: r.id, action: "retry" }),
      });
    save({ ...r, state: "partial" });
    await writeFile(join(temp, "crash-once"), "1");
    const first = await launch();
    const dead = once(first, "exit");
    try {
      assert.equal((await request()).status, 200);
      await dead;
    } finally {
      first.kill();
    }
    const second = await launch();
    const ended = once(second, "exit");
    try {
      const status = async () =>
        (await (await fetch(origin + "/api/runs")).json()).runs[0];
      assert.equal((await status()).state, "partial");
      assert.equal((await request()).status, 200);
      for (let i = 0; i < 100; i++) {
        if ((await status()).state === "ready") break;
        await delay(50);
      }
      Object.assign(r, await status());
      assert.equal(r.state, "ready", r.error);
    } finally {
      second.kill();
      await ended;
    }
    assert.equal(r.changeId, "change-1");
    assert.equal(r.published, target);
    // Simulate losing the local success record after the server linked the Change.
    r.published = undefined;
    await publish(r, signal);
    assert.equal(r.published, target);
    await git("push", "--force", "origin", base + ":refs/heads/codex/test");
    await assert.rejects(publish(r, signal), /changed/);
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(publish(r, abort.signal), /abort/i);
    await writeFile(
      join(bin, "docker"),
      '#!/bin/sh\necho "daemon offline" >&2\nexit 1\n',
      { mode: 0o700 },
    );
    await execute(r, "review", signal);
    assert.equal(r.state, "failed");
    assert.match(r.error!, /daemon offline/);
  } finally {
    process.env.PATH = oldPath;
  }
});
