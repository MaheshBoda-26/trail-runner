import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import type { Run } from "./core.ts";

export type Model = { slug: string; display_name: string };

class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export async function api<T = any>(path: string, body?: unknown): Promise<T> {
  const response = await fetch("/api/" + path, body === undefined ? {} : {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new ApiError(result.error || response.statusText, response.status);
  return result;
}

export function Status({ state, running = false }: { state: string; running?: boolean }) {
  const tone = running || state === "active" ? "running" :
    ["ready", "merged", "completed"].includes(state) ? "ready" :
    ["failed", "partial", "attach failed", "interrupted", "blocked"].includes(state) ? "attention" : "neutral";
  return <span className={`status status--${tone}`}>{state}</span>;
}

export function tokenUsage(run: Run) {
  return run.usage && Object.keys(run.usage).length
    ? Object.entries(run.usage).map(([key, value]) => `${value.toLocaleString()} ${key}`).join(" · ")
    : "Unknown";
}

const currency = new Intl.NumberFormat(undefined, { currency: "USD", style: "currency", maximumFractionDigits: 6 });

export function estimatedCost(run: Run) {
  return run.estimatedCostUsd === undefined ? "Unknown" : currency.format(run.estimatedCostUsd);
}

export function ModelInput({ label, value, onChange, disabled }: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <label>
      {label}
      <input list="codex-model-options" value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)} maxLength={100} placeholder="Choose or enter a model ID" />
    </label>
  );
}

function RepositoryField({ repos, repo, onRepoChange, disabled }: {
  repos: string[];
  repo: string;
  onRepoChange: (name: string) => void;
  disabled?: boolean;
}) {
  return (
    <label>
      Repository
      <select value={repo} onChange={(event) => onRepoChange(event.target.value)} disabled={disabled || !repos.length}>
        {!repos.length && <option value="">No repositories available</option>}
        {repos.map((name) => <option key={name}>{name}</option>)}
      </select>
    </label>
  );
}

type PlanItem = { title: string; body: string };
type PlanResult = PlanItem & { trail?: { id: string; number: number; url?: string }; error?: string; uncertain?: boolean };
type PlanRow = PlanResult & { key: string };
type Plan = { repo: string; requestId: string; items: PlanRow[] };
const planStorage = "trail-runner-planner-draft";

function restorePlan(): Plan | undefined {
  try {
    const value = sessionStorage.getItem(planStorage);
    return value ? JSON.parse(value) : undefined;
  } catch {
    return undefined;
  }
}

export function Planner({ repos, repo, defaultModel, onRepoChange, onFiled, onEpic }: {
  repos: string[];
  repo: string;
  defaultModel: string;
  onRepoChange: (name: string) => void;
  onFiled: () => void;
  onEpic: (repo: string, ids: string[]) => void;
}) {
  const [prompt, setPrompt] = useState("");
  const [chosenModel, setChosenModel] = useState<string>();
  const [plan, setPlan] = useState(restorePlan);
  const [working, setWorking] = useState<"draft" | "publish" | null>(null);
  const [error, setError] = useState("");
  const model = chosenModel ?? defaultModel;
  const remaining = plan?.items.filter((item) => !item.trail) ?? [];
  const filed = plan?.items.flatMap((item) => item.trail ? [item.trail.id] : []) ?? [];
  const needsReconciliation = remaining.some((item) => item.uncertain);

  function keepPlan(next: Plan) {
    try {
      sessionStorage.setItem(planStorage, JSON.stringify(next));
    } catch {
      // A disabled browser store still allows editing during this session.
    }
    setPlan(next);
  }

  async function draft(event: FormEvent) {
    event.preventDefault();
    setWorking("draft");
    setError("");
    try {
      const result = await api<{ items: PlanItem[] }>("plans/draft", { repo, model: model.trim(), prompt: prompt.trim() });
      keepPlan({ repo, requestId: crypto.randomUUID(), items: result.items.map((item) => ({ ...item, key: crypto.randomUUID() })) });
    } catch (error) {
      setError(String(error));
    } finally {
      setWorking(null);
    }
  }

  function edit(key: string, field: "title" | "body", value: string) {
    if (!plan) return;
    keepPlan({ ...plan, items: plan.items.map((item) => item.key === key
      ? { ...item, [field]: value, error: undefined }
      : item) });
  }

  async function publish() {
    if (!plan) return;
    setWorking("publish");
    setError("");
    const inFlight = { ...plan, items: plan.items.map((item) => item.trail ? item : { ...item, uncertain: true }) };
    keepPlan(inFlight);
    try {
      const submitted = remaining.map(({ title, body }) => ({ title: title.trim(), body: body.trim() }));
      const result = await api<{ items: PlanResult[] }>("plans/publish", { repo: plan.repo, requestId: plan.requestId, items: submitted });
      const byKey = new Map(remaining.map((item, index) => [item.key, result.items[index]]));
      keepPlan({ ...inFlight, items: inFlight.items.map((item) => {
        const outcome = byKey.get(item.key);
        return outcome ? { ...item, error: undefined, uncertain: false, ...outcome } : item;
      }) });
      if (result.items.some((item) => item.trail)) onFiled();
    } catch (error) {
      if (error instanceof ApiError && error.status >= 400 && error.status < 500) keepPlan(plan);
      setError(String(error));
    } finally {
      setWorking(null);
    }
  }

  return (
    <>
      <section className="panel" aria-labelledby="plan-request">
        <div className="panel-heading">
          <h2 id="plan-request">Describe the work</h2>
          <p>Codex reads the repository and drafts review-sized Trails.</p>
        </div>
        <form onSubmit={draft}>
          <div className="studio-body">
            <div className="field-pair">
              <RepositoryField repos={repos} repo={repo} onRepoChange={onRepoChange} disabled={!!working} />
              <ModelInput label="Planning model" value={model} onChange={setChosenModel} disabled={!!working} />
            </div>
            <label>
              Project request
              <textarea value={prompt} onChange={(event) => setPrompt(event.target.value)} disabled={!!working} maxLength={6000} rows={4} placeholder="Describe the outcome, constraints, and what should pass when the work is done." />
            </label>
          </div>
          <div className="launch-footer">
            <p>{working === "draft" ? "Reading the repository and drafting Trails…" : needsReconciliation ? "Check the previous filing before drafting another plan." : "Review each draft before creating a Trail in Entire."}</p>
            <button type="submit" className="primary" disabled={!!working || needsReconciliation || !repo || !prompt.trim() || !model.trim()}>{working === "draft" ? "Drafting…" : "Draft plan"}</button>
          </div>
        </form>
      </section>
      {error && <p className="alert" role="alert">{error}</p>}
      {plan && (
        <section className="panel" aria-labelledby="plan-drafts">
          <div className="panel-heading">
            <h2 id="plan-drafts">Review draft Trails</h2>
            <p>{plan.repo}</p>
          </div>
          <ol className="studio-body draft-list">
            {plan.items.map((item, index) => (
              <li className="draft-item" key={item.key}>
                {item.trail ? (
                  <div className="item-heading">
                    <h3>{item.title}</h3>
                    {item.trail.url ? <a href={item.trail.url}>Open Trail #{item.trail.number} ↗</a> : <span className="status status--ready">Trail #{item.trail.number} created</span>}
                  </div>
                ) : (
                  <>
                    <div className="field-with-action">
                      <label>
                        Trail {index + 1} title
                        <input value={item.title} onChange={(event) => edit(item.key, "title", event.target.value)} disabled={!!working || item.uncertain} maxLength={120} />
                      </label>
                      <button type="button" disabled={!!working || item.uncertain} onClick={() => keepPlan({ ...plan, items: plan.items.filter((row) => row.key !== item.key) })} aria-label={`Remove draft Trail ${index + 1}`}>Remove</button>
                    </div>
                    <label>
                      Description and acceptance criteria
                      <textarea value={item.body} onChange={(event) => edit(item.key, "body", event.target.value)} disabled={!!working || item.uncertain} maxLength={1600} rows={4} />
                    </label>
                  </>
                )}
                {item.error && <p className="inline-error" role="alert">{item.error}</p>}
                {!working && item.uncertain && <p className="muted">Check whether Entire created this Trail before editing it.</p>}
              </li>
            ))}
            {!plan.items.length && <li className="muted">All draft Trails were removed.</li>}
          </ol>
          <div className="launch-footer">
            <p aria-live="polite">{filed.length} of {plan.items.length} created</p>
            <div className="footer-actions">
              {filed.length > 1 && <button type="button" disabled={!!working} onClick={() => onEpic(plan.repo, filed)}>Use in an Epic</button>}
              {!!remaining.length && <button type="button" className="primary" disabled={!!working || remaining.some((item) => !item.title.trim() || !item.body.trim())} onClick={() => void publish()}>{working === "publish" ? "Checking Trails…" : needsReconciliation ? "Check Trail filing" : `Create ${remaining.length} ${remaining.length === 1 ? "Trail" : "Trails"}`}</button>}
            </div>
          </div>
        </section>
      )}
    </>
  );
}

type EpicStep = {
  trail: string;
  title?: string;
  runId: string;
  state: "pending" | "queued" | "waiting for merge" | "merged" | "blocked";
  url?: string;
  error?: string;
};
type Epic = {
  id: string;
  name: string;
  repo: string;
  model: string;
  state: "active" | "blocked" | "completed" | "cancelled";
  steps: EpicStep[];
  error?: string;
};
type TrailChoice = { id: string; title: string; number: number };

export function Epics({ repos, repo, defaultModel, trails, runs, visible, selected, onSelection, onRepoChange, onRun }: {
  repos: string[];
  repo: string;
  defaultModel: string;
  trails: TrailChoice[];
  runs: Run[];
  visible: boolean;
  selected: string[];
  onSelection: (ids: string[]) => void;
  onRepoChange: (name: string) => void;
  onRun: (id: string) => void;
}) {
  const [name, setName] = useState("");
  const [chosenModel, setChosenModel] = useState<string>();
  const [test, setTest] = useState("");
  const [choice, setChoice] = useState("");
  const [epics, setEpics] = useState<Epic[]>([]);
  const [pending, setPending] = useState<string>();
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const model = chosenModel ?? defaultModel;
  const available = trails.filter((trail) => !selected.includes(trail.id));
  const next = available.find((trail) => trail.id === choice)?.id || available[0]?.id || "";

  useEffect(() => {
    if (!visible || pending) return;
    let alive = true;
    const refresh = () => api<{ epics: Epic[] }>("epics")
      .then(({ epics }) => {
        if (alive) { setEpics(epics); setLoadError(""); }
      })
      .catch((error) => { if (alive) setLoadError(String(error)); });
    void refresh();
    const timer = setInterval(refresh, 3000);
    return () => { alive = false; clearInterval(timer); };
  }, [visible, pending]);

  function trailLabel(id: string) {
    const match = trails.find((trail) => trail.id === id);
    return match ? `#${match.number} · ${match.title}` : `Trail ${id}`;
  }

  function move(index: number, direction: number) {
    const changed = [...selected];
    [changed[index], changed[index + direction]] = [changed[index + direction], changed[index]];
    onSelection(changed);
  }

  async function start(event: FormEvent) {
    event.preventDefault();
    setPending("start");
    setError("");
    try {
      const epic = await api<Epic>("epics", { name: name.trim(), repo, trails: selected, model: model.trim(), test });
      setEpics((current) => [epic, ...current.filter((item) => item.id !== epic.id)]);
      setName("");
      onSelection([]);
    } catch (error) {
      setError(String(error));
    } finally {
      setPending(undefined);
    }
  }

  async function action(id: string, action: "cancel" | "retry") {
    setPending(id);
    setError("");
    try {
      const epic = await api<Epic>("epics/action", { id, action });
      setEpics((current) => current.map((item) => item.id === epic.id ? epic : item));
    } catch (error) {
      setError(String(error));
    } finally {
      setPending(undefined);
    }
  }

  return (
    <>
      <section className="panel" aria-labelledby="new-epic">
        <div className="panel-heading">
          <h2 id="new-epic">Sequence Trails</h2>
          <p>Each Trail waits for the preceding Change to merge in Entire.</p>
        </div>
        <form onSubmit={start}>
          <div className="studio-body">
            <div className="field-pair">
              <label>Epic name<input value={name} onChange={(event) => setName(event.target.value)} maxLength={120} disabled={!!pending} placeholder="e.g. Account settings" /></label>
              <RepositoryField repos={repos} repo={repo} onRepoChange={onRepoChange} disabled={!!pending} />
            </div>
            <div className="field-pair">
              <ModelInput label="Codex model" value={model} onChange={setChosenModel} disabled={!!pending} />
              <label>Test command <span className="field-note">Optional</span><input className="mono" value={test} onChange={(event) => setTest(event.target.value)} disabled={!!pending} placeholder="e.g. npm test" /></label>
            </div>
            <div className="field-with-action">
              <label>
                Open Trail to add
                <select value={next} disabled={!!pending || !available.length || selected.length >= 10} onChange={(event) => setChoice(event.target.value)}>
                  {!available.length && <option value="">No more open Trails</option>}
                  {available.map((trail) => <option key={trail.id} value={trail.id}>#{trail.number} · {trail.title}</option>)}
                </select>
              </label>
              <button type="button" disabled={!!pending || !next || selected.length >= 10} onClick={() => onSelection([...selected, next])}>Add Trail</button>
            </div>
            {!!selected.length && (
              <ol className="epic-steps" aria-label="Epic execution order">
                {selected.map((id, index) => (
                  <li key={id}>
                    <strong>{trailLabel(id)}</strong>
                    <div className="step-actions">
                      <button type="button" disabled={!!pending || !index} onClick={() => move(index, -1)} aria-label={`Move Trail ${index + 1} up`}>↑</button>
                      <button type="button" disabled={!!pending || index === selected.length - 1} onClick={() => move(index, 1)} aria-label={`Move Trail ${index + 1} down`}>↓</button>
                      <button type="button" disabled={!!pending} onClick={() => onSelection(selected.filter((trail) => trail !== id))} aria-label={`Remove Trail ${index + 1}`}>Remove</button>
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </div>
          <div className="launch-footer">
            <p>Choose 2–10 Trails in execution order.</p>
            <button className="primary" type="submit" disabled={!!pending || !name.trim() || !repo || !model.trim() || selected.length < 2}>{pending === "start" ? "Starting…" : "Start Epic"}</button>
          </div>
        </form>
      </section>
      {(error || loadError) && <p className="alert" role="alert">{error || loadError}</p>}
      <section className="panel" aria-labelledby="epic-history">
        <div className="panel-heading"><h2 id="epic-history">Epic history</h2></div>
        {!epics.length && <p className="empty-run">No Epics yet.</p>}
        {!!epics.length && <div className="studio-body">
          {epics.map((epic) => (
            <article className="epic-card" key={epic.id}>
              <div className="item-heading"><h3>{epic.name}</h3><Status state={epic.state} /></div>
              <p className="muted">{epic.repo} · {epic.model}</p>
              {epic.error && <p className="inline-error">{epic.error}</p>}
              <ol className="epic-steps">
                {epic.steps.map((step) => {
                  const run = runs.find((run) => run.id === step.runId);
                  return (
                    <li key={step.runId}>
                      <div>
                        <strong>{step.title || run?.title || trailLabel(step.trail)}</strong>
                        {step.error && <p className="inline-error">{step.error}</p>}
                      </div>
                      <div className="step-actions">
                        <Status state={step.state} />
                        {run && <button type="button" onClick={() => onRun(run.id)}>View run</button>}
                        {step.url && <a className="button" href={step.url}>Open Change ↗</a>}
                      </div>
                    </li>
                  );
                })}
              </ol>
              {(epic.state === "active" || epic.state === "blocked") && (
                <div className="footer-actions">
                  {epic.state === "blocked" && <button type="button" disabled={!!pending} onClick={() => void action(epic.id, "retry")}>Retry blocked step</button>}
                  <button className="cancel" type="button" disabled={!!pending} onClick={() => void action(epic.id, "cancel")}>Stop future steps</button>
                </div>
              )}
            </article>
          ))}
        </div>}
      </section>
    </>
  );
}

export function Comparison({ runs, activeIds, current, onRun }: {
  runs: Run[];
  activeIds: string[];
  current: string;
  onRun: (id: string) => void;
}) {
  return (
    <section className="panel" aria-labelledby="run-comparison">
      <div className="panel-heading"><h2 id="run-comparison">Model comparison</h2></div>
      <div className="comparison-scroll" tabIndex={0} role="region" aria-label="Model comparison results">
        <table className="comparison-table">
          <thead><tr><th scope="col">Model</th><th scope="col">Status</th><th scope="col">Tests</th><th scope="col">Tokens</th><th scope="col">Estimated cost</th><th scope="col">Change</th></tr></thead>
          <tbody>
            {runs.map((run) => (
              <tr key={run.id}>
                <th scope="row"><button className="inline-button" type="button" aria-pressed={current === run.id} onClick={() => onRun(run.id)}>{run.model}</button></th>
                <td><Status state={run.state} running={activeIds.includes(run.id)} /></td>
                <td>{run.testResult || "—"}</td>
                <td>{tokenUsage(run)}</td>
                <td>{estimatedCost(run)}</td>
                <td>{run.url ? <a href={run.url}>Open Change ↗</a> : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
