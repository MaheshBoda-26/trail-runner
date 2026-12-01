import { db, getRun, log, runs, save } from "./core.ts";
import type { Run, RunAction } from "./core.ts";

type Job = { run: Run; action: RunAction; instruction?: string };
type Perform = (job: Job, signal: AbortSignal) => Promise<void>;

export function createScheduler(capacity: number, perform: Perform) {
  const active = new Map<string, AbortController>();
  let order = runs().reduce((max, run) => Math.max(max, run.queued?.order ?? 0), 0);

  function pump() {
    if (active.size >= capacity) return;
    const waiting = runs()
      .filter((run) => run.state === "queued" && !active.has(run.id))
      .sort((a, b) => (a.queued?.order ?? a.created) - (b.queued?.order ?? b.created));
    for (const run of waiting.slice(0, capacity - active.size)) {
      const controller = new AbortController();
      const { action = "start", instruction } = run.queued ?? {};
      run.queued = undefined;
      run.state = "running";
      run.phase = action === "start" ? "Preparing checkout" : "Starting " + action;
      run.error = undefined;
      save(run);
      active.set(run.id, controller);
      void perform({ run, action, instruction }, controller.signal)
        .catch((error: unknown) => {
          run.state = run.target && run.target !== run.published
            ? "partial"
            : run.session && !run.target ? "attach failed" : controller.signal.aborted ? "cancelled" : "failed";
          run.error = error instanceof Error ? error.message : String(error);
          save(run);
          log(run.id, run.error);
        })
        .finally(() => {
          active.delete(run.id);
          pump();
        });
    }
  }

  function enqueue(jobs: Job[]) {
    const ids = new Set<string>();
    for (const { run } of jobs) {
      if (active.has(run.id) || getRun(run.id)?.state === "queued" || ids.has(run.id))
        throw Error("This run already has work in progress");
      ids.add(run.id);
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const { run, action, instruction } of jobs) {
        order = Math.max(Date.now(), order + 1);
        run.queued = { action, order, previousState: run.state, previousPhase: run.phase, instruction };
        run.state = "queued";
        run.phase = "Queued for " + (action === "start" ? "implementation" : action);
        save(run);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    pump();
  }

  function cancel(run: Run) {
    const controller = active.get(run.id);
    if (controller) {
      controller.abort();
      return;
    }
    if (run.state !== "queued") throw Error("This run is inactive");
    if (!run.queued || run.queued.action === "start") {
      run.state = "cancelled";
      run.phase = "Cancelled before starting";
    } else {
      run.state = run.queued.previousState;
      run.phase = run.queued.previousPhase;
    }
    run.queued = undefined;
    save(run);
    log(run.id, "Cancelled queued action");
  }

  return { enqueue, cancel, pump, activeIds: () => [...active.keys()] };
}
