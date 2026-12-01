import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { Run } from "../core.ts";
import { estimateCost, loadRates } from "../usage.ts";

const root = await mkdtemp(join(tmpdir(), "trail-queue-"));
process.env.RUNNER_DATA = root;
const { db, getRun, save } = await import("../core.ts");
const { createScheduler } = await import("../scheduler.ts");

after(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});

function fixture(id: string): Run {
  return {
    id, repo: "et/test/queue", trail: "1", title: id, intent: "",
    remote: "entire://example.invalid/et/test/queue", base: "main", baseSha: "base",
    branch: "codex/" + id, model: "fixture", test: "", state: "ready", phase: "Change published",
    created: 1, updated: 1, findings: [], round: 0,
  };
}

test("limits concurrency, preserves queue order and cancels queued or running actions", async () => {
  const started: string[] = [];
  const complete = new Map<string, () => void>();
  const scheduler = createScheduler(2, async ({ run, instruction }, signal) => {
    started.push(run.id);
    if (run.id === "four") assert.equal(instruction, "Update the existing change");
    await new Promise<void>((resolve) => {
      complete.set(run.id, resolve);
      signal.addEventListener("abort", resolve.bind(null, undefined), { once: true });
    });
    run.state = signal.aborted ? "cancelled" : "ready";
    save(run);
  });

  const [one, two, three, four, five] = ["one", "two", "three", "four", "five"].map(fixture);
  scheduler.enqueue([
    { run: one, action: "start" }, { run: two, action: "start" },
    { run: three, action: "start" },
    { run: four, action: "followup", instruction: "Update the existing change" },
    { run: five, action: "review" },
  ]);
  assert.deepEqual(scheduler.activeIds(), ["one", "two"]);
  assert.equal(getRun("four")?.state, "queued");
  assert.throws(() => scheduler.enqueue([{ run: getRun("four")!, action: "review" }]), /in progress/);
  scheduler.cancel(getRun("three")!);
  scheduler.cancel(getRun("five")!);
  scheduler.cancel(getRun("one")!);
  await setImmediate();
  assert.equal(getRun("one")?.state, "cancelled");
  assert.equal(getRun("three")?.state, "cancelled");
  assert.equal(getRun("five")?.state, "ready");
  assert.equal(getRun("five")?.phase, "Change published");
  assert.deepEqual(started, ["one", "two", "four"]);
  complete.get("two")?.();
  complete.get("four")?.();
  await setImmediate();
  assert.deepEqual(scheduler.activeIds(), []);
});

test("recovers waiting jobs from SQLite in FIFO order", async () => {
  const start = { ...fixture("restart-start"), state: "queued" };
  const followup = {
    ...fixture("restart-followup"), state: "queued",
    queued: { action: "followup" as const, order: 2, previousState: "ready", previousPhase: "Change published", instruction: "Preserved" },
  };
  save(followup);
  save(start);
  const processed: string[] = [];
  const scheduler = createScheduler(1, async ({ run, action, instruction }) => {
    processed.push([run.id, action, instruction].filter(Boolean).join(" "));
    run.state = "ready";
    save(run);
  });
  scheduler.pump();
  await setImmediate();
  assert.deepEqual(processed, ["restart-start start", "restart-followup followup Preserved"]);
  assert.equal(getRun(followup.id)?.queued, undefined);
});

test("estimates recorded usage using input, cached, and output rates", () => {
  const rate = loadRates('{"fixture":{"input":4,"cachedInput":1,"output":10}}').get("fixture");
  assert.equal(estimateCost(rate, { input_tokens: 20_000, cached_input_tokens: 10_000, output_tokens: 10_000 }), 0.15);
  assert.equal(estimateCost(rate, { input_tokens: 20_000 }), undefined);
  assert.equal(estimateCost(undefined, { input_tokens: 100, output_tokens: 100 }), undefined);
  assert.throws(() => loadRates('{"fixture":{"input":4,"output":-1}}'), /Invalid/);
});
