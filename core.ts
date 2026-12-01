import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { resolve, join } from "node:path";

export const data = resolve(process.env.RUNNER_DATA || ".runtime");
mkdirSync(data, { recursive: true, mode: 0o700 });
export type Finding = { file?: string; line?: number; message: string };
export type RunAction = "start" | "retry" | "review" | "fix" | "review-fix" | "followup";
export type Run = {
  id: string;
  repo: string;
  trail: string;
  title: string;
  intent: string;
  remote: string;
  base: string;
  baseSha: string;
  branch: string;
  model: string;
  test: string;
  state: string;
  phase: string;
  created: number;
  updated: number;
  published?: string;
  target?: string;
  checkpoint?: string;
  preparedTree?: string;
  changeId?: string;
  url?: string;
  reviewSha?: string;
  findings: Finding[];
  round: number;
  error?: string;
  container?: string;
  session?: string;
  sessionDir?: string;
  usage?: Record<string, number>;
  testResult?: string;
  remoteHead?: string;
  groupId?: string;
  autoReview?: boolean;
  estimatedCostUsd?: number;
  queued?: {
    action: RunAction;
    order: number;
    previousState: string;
    previousPhase: string;
    instruction?: string;
  };
};
export const db = new DatabaseSync(join(data, "runner.sqlite"));
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY, run TEXT NOT NULL, time INTEGER, message TEXT);
CREATE INDEX IF NOT EXISTS events_run ON events(run,seq);
CREATE TABLE IF NOT EXISTS attempts(id INTEGER PRIMARY KEY,run TEXT,kind TEXT,sha TEXT,started INTEGER,finished INTEGER,result TEXT,usage TEXT,findings TEXT);`);
export function save(r: Run) {
  r.updated = Date.now();
  db.prepare("INSERT OR REPLACE INTO runs VALUES(?,?)").run(
    r.id,
    JSON.stringify(r),
  );
}
export function runs(): Run[] {
  return db
    .prepare("SELECT value FROM runs ORDER BY rowid DESC")
    .all()
    .map((x) => JSON.parse(String(x.value)))
    .sort((a, b) => b.created - a.created);
}
export function getRun(id: string): Run | undefined {
  const row = db.prepare("SELECT value FROM runs WHERE id=?").get(id);
  return row && JSON.parse(String(row.value));
}
export function log(id: string, s: string) {
  db.prepare("INSERT INTO events(run,time,message) VALUES(?,?,?)").run(
    id,
    Date.now(),
    s.slice(0, 16000),
  );
}
export type Options = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  line?: (line: string) => void;
  input?: string;
};
export async function cmd(
  bin: string,
  args: string[],
  o: Options = {},
): Promise<string> {
  return new Promise((ok, fail) => {
    const p = spawn(bin, args, {
      cwd: o.cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...o.env },
      signal: o.signal,
      stdio: "pipe",
    });
    let out = "",
      err = "";
    p.stdin.on("error", () => {});
    p.stdin.end(o.input);
    p.stdout.setEncoding("utf8");
    p.stderr.setEncoding("utf8");
    p.stdout.on("data", (s) => {
      out = (out + s).slice(-4000000);
    });
    p.stderr.on("data", (s) => {
      err = (err + s).slice(-12000);
    });
    if (o.line)
      for (const stream of [p.stdout, p.stderr])
        createInterface({ input: stream }).on("line", o.line);
    p.on("error", fail);
    p.on("close", (code) =>
      code === 0
        ? ok(out.trimEnd())
        : fail(
            Error(bin + " exited " + code + " " + (err || out).slice(-1800)),
          ),
    );
  });
}
export async function entire(...args: string[]) {
  return JSON.parse(await cmd("entire", [...args, "--json"]));
}
export function validRepo(repo: unknown) {
  if (typeof repo !== "string" || !/^et\/[\w.-]+\/[\w.-]+$/.test(repo))
    throw Error("Choose a native Entire repository");
  return repo;
}
export async function detail(repo: string, trail: string) {
  validRepo(repo);
  if (!/^(?:\d+|[A-Z0-9]{26})$/.test(trail)) throw Error("Invalid Trail");
  const [info, t] = await Promise.all([
    entire("repo", "view", repo),
    entire("trail", "show", trail, "--repo", repo),
  ]);
  if (t.repoIds?.length && !t.repoIds.includes(info.id))
    throw Error("Trail belongs to a different repository");
  const remote = info.placements.find(
    (x: any) => x.role === "primary",
  )?.cloneUrl;
  if (!remote?.startsWith("entire://")) throw Error("Missing native clone URL");
  const refs = await cmd("git", ["ls-remote", "--symref", remote, "HEAD"]);
  const base = refs.match(/^ref: refs\/heads\/(.+)\s+HEAD$/m)?.[1]?.trim(),
    baseSha = refs.match(/^([a-f0-9]{40,64})\s+HEAD$/m)?.[1];
  if (!base || !baseSha)
    throw Error("Repository needs a default branch with a commit");
  return { remote, base, baseSha, t };
}
export function publicationDecision(
  remote: string,
  expected: string,
  target: string,
) {
  if (remote === target) return "verify";
  if (remote !== expected)
    throw Error("Remote branch changed. Inspect it before continuing.");
  return "push";
}
export function verdict(
  previous: Finding[],
  current: Finding[],
  round: number,
) {
  const keys = (f: Finding[]) =>
    f
      .map((x) => [x.file, x.message.trim().toLowerCase()].join(":"))
      .sort()
      .join("\n");
  if (!current.length) return "clear";
  if (round >= 3) return "round limit";
  if (previous.length && keys(previous) === keys(current)) return "stalled";
  return "continue";
}
