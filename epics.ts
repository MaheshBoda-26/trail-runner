import { randomUUID } from "node:crypto";
import { cmd, db, validRepo } from "./core.ts";
import type { Run } from "./core.ts";

export type EpicStep = {
  trail: string;
  title: string;
  runId: string;
  state: "pending" | "queued" | "waiting for merge" | "merged" | "blocked";
  url?: string;
  error?: string;
  retryWithNewRun?: boolean;
};

export type Epic = {
  id: string;
  name: string;
  repo: string;
  model: string;
  test: string;
  state: "active" | "blocked" | "completed" | "cancelled";
  steps: EpicStep[];
  created: number;
  updated: number;
  error?: string;
};

type Trail = {
  id: string;
  title: string;
  status: string;
  repoIds?: string[];
  changes?: {
    id?: string;
    number?: number;
    repository?: string;
    branch?: string;
    status?: string;
  }[];
};

type Enqueue = {
  id: string;
  repo: string;
  trail: string;
  model: string;
  test: string;
};

type EpicDependencies = {
  getRun: (id: string) => Run | undefined;
  enqueue: (input: Enqueue, isCurrent: () => boolean) => Promise<unknown>;
  readTrail?: typeof readTrail;
};

db.exec("CREATE TABLE IF NOT EXISTS epics(id TEXT PRIMARY KEY, value TEXT NOT NULL)");
const insert = db.prepare("INSERT INTO epics VALUES(?, ?)");
const read = db.prepare("SELECT value FROM epics WHERE id=?");
const list = db.prepare("SELECT value FROM epics ORDER BY rowid DESC");
const update = db.prepare("UPDATE epics SET value=? WHERE id=? AND value=?");

function parseRecord(row: Record<string, unknown>): Epic {
  return JSON.parse(String(row.value));
}

export function listEpics(): Epic[] {
  return list.all().map(parseRecord);
}

function getEpic(id: string): Epic | undefined {
  const row = read.get(id);
  return row && parseRecord(row);
}

function saveEpic(epic: Epic, before: string) {
  if (JSON.stringify(epic) === before) return;
  epic.updated = Date.now();
  // A cancellation can arrive while the poll is waiting for the Entire CLI.
  update.run(JSON.stringify(epic), epic.id, before);
}

async function readEntire(...args: string[]) {
  return JSON.parse(
    await cmd("entire", [...args, "--json"], { signal: AbortSignal.timeout(20000) }),
  );
}

async function readTrail(repo: string, trail: string): Promise<Trail> {
  return readEntire("trail", "show", trail, "--repo", repo);
}

async function verifyTrails(repo: string, selectors: string[]): Promise<Trail[]> {
  const info = await readEntire("repo", "view", repo);
  if (typeof info.id !== "string" || !info.id) throw Error("Repository could not be resolved");
  const trails = await Promise.all(
    selectors.map((selector) => readTrail(repo, selector)),
  );
  for (const [index, trail] of trails.entries()) {
    if (
      !trail ||
      !/^[A-Z0-9]{26}$/.test(trail.id) ||
      typeof trail.title !== "string" ||
      trail.status !== "open" ||
      !Array.isArray(trail.repoIds) ||
      !trail.repoIds.includes(info.id)
    )
      throw Error("Choose an open Trail in this repository for step " + (index + 1));
  }
  return trails;
}

export async function createEpic(
  input: unknown,
  resolveTrails = verifyTrails,
): Promise<Epic> {
  const { name, repo, trails, model, test } = (input ?? {}) as Record<string, unknown>;
  if (typeof name !== "string" || !name.trim() || name.trim().length > 120)
    throw Error("Enter an epic name of up to 120 characters");
  if (typeof repo !== "string") throw Error("Choose a native Entire repository");
  validRepo(repo);
  if (typeof model !== "string" || !/^[-\w.]{1,100}$/.test(model))
    throw Error("Choose a model for the epic");
  if (typeof test !== "string" || test.length > 2000)
    throw Error("Enter a test command of up to 2000 characters");
  if (
    !Array.isArray(trails) ||
    trails.length < 2 ||
    trails.length > 10 ||
    trails.some(
      (trail) => typeof trail !== "string" || !/^(?:\d+|[A-Z0-9]{26})$/.test(trail),
    )
  )
    throw Error("Choose 2 to 10 open Trails in execution order");
  const resolved = await resolveTrails(repo, trails);
  if (new Set(resolved.map((trail) => trail.id)).size !== trails.length)
    throw Error("Use each Trail only once in an epic");

  const now = Date.now();
  const epic: Epic = {
    id: randomUUID(),
    name: name.trim(),
    repo,
    model,
    test,
    state: "active",
    steps: resolved.map((trail) => ({
      trail: trail.id,
      title: trail.title,
      runId: randomUUID(),
      state: "pending",
    })),
    created: now,
    updated: now,
  };
  insert.run(epic.id, JSON.stringify(epic));
  return epic;
}

export function updateEpic(input: unknown): Epic {
  const { id, action } = (input ?? {}) as Record<string, unknown>;
  const epic = typeof id === "string" ? getEpic(id) : undefined;
  if (!epic) throw Error("Epic not found");
  const before = JSON.stringify(epic);
  if (action === "cancel" && (epic.state === "active" || epic.state === "blocked")) {
    epic.state = "cancelled";
  } else if (action === "retry" && epic.state === "blocked") {
    const step = epic.steps.find((item) => item.state === "blocked");
    if (!step) throw Error("Epic step not found");
    if (step.retryWithNewRun) {
      step.runId = randomUUID();
      delete step.url;
    }
    step.state = "pending";
    delete step.retryWithNewRun;
    delete step.error;
    delete epic.error;
    epic.state = "active";
  } else {
    throw Error("Epic action unavailable");
  }
  saveEpic(epic, before);
  return epic;
}

function block(epic: Epic, step: EpicStep, reason: string, retryWithNewRun = false) {
  epic.state = step.state = "blocked";
  epic.error = step.error = reason;
  step.retryWithNewRun = retryWithNewRun;
}

function exactChange(trail: Trail, run: Run) {
  if (!Array.isArray(trail.changes)) throw Error("Missing Change statuses in Entire response");
  const repoName = run.repo.split("/").at(-1);
  return trail.changes.find(
    (change) =>
      (change.id === run.changeId ||
        (change.repository === repoName && String(change.number) === run.changeId)) &&
      (change.branch === run.branch || (!change.branch && change.status === "merged")),
  );
}

async function syncEpic(epic: Epic, deps: EpicDependencies) {
  const before = JSON.stringify(epic);
  const step = epic.steps.find((item) => item.state !== "merged");
  if (!step) return;
  const run = deps.getRun(step.runId);
  if (!run) {
    // Persisted step IDs allow a restart to find an enqueued run before scheduling again.
    const isCurrent = () => {
      const saved = getEpic(epic.id);
      return (
        saved?.state === "active" &&
        saved.steps.find((item) => item.state !== "merged")?.runId === step.runId
      );
    };
    try {
      await deps.enqueue(
        {
          id: step.runId,
          repo: epic.repo,
          trail: step.trail,
          model: epic.model,
          test: epic.test,
        },
        isCurrent,
      );
      step.state = "queued";
    } catch (error) {
      block(epic, step, error instanceof Error ? error.message : String(error));
    }
  } else if (["queued", "running", "attaching", "publishing"].includes(run.state)) {
    step.state = "queued";
    delete step.error;
  } else if (["partial", "attach failed"].includes(run.state)) {
    block(epic, step, "Retry publication in the run workspace, then retry this epic.");
  } else if (run.published && run.changeId && run.target === run.published) {
    step.state = "waiting for merge";
    step.url = run.url;
    try {
      const trail = await (deps.readTrail ?? readTrail)(run.repo, run.trail);
      const change = exactChange(trail, run);
      if (change?.status === "merged") {
        step.state = "merged";
        if (epic.steps.every((item) => item.state === "merged")) epic.state = "completed";
      } else if (!change || change.status === "closed") {
        block(epic, step, "The linked Change was closed or unlinked before merging.");
      } else if (change.status !== "open" && change.status !== "draft") {
        throw Error("Could not read the linked Change status");
      }
      if (epic.state !== "blocked") delete step.error;
    } catch (error) {
      // Read failures are safe to poll again. They never start a new run.
      step.error = error instanceof Error ? error.message : String(error);
    }
  } else {
    const retryWithNewRun = !run.published && !run.target && !run.session && !run.container;
    block(
      epic,
      step,
      run.error || "The run ended before publishing a Change (" + run.state + ").",
      retryWithNewRun,
    );
  }
  saveEpic(epic, before);
}

let syncing: Promise<void> | undefined;

export function syncEpics(deps: EpicDependencies): Promise<void> {
  if (!syncing) {
    syncing = Promise.all(
      listEpics()
        .filter((epic) => epic.state === "active")
        .map((epic) => syncEpic(epic, deps)),
    )
      .then(() => undefined)
      .finally(() => { syncing = undefined; });
  }
  return syncing;
}
