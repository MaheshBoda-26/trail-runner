import React, { useState, useEffect } from "react";
import { createRoot } from "react-dom/client";
import type { Run } from "./core.ts";
import { api, Comparison, Epics, estimatedCost, ModelInput, Planner, Status, tokenUsage } from "./workspace.tsx";
import type { Model } from "./workspace.tsx";
import "./style.css";
type Trail = {
  id: string;
  number: number;
  title: string;
  body: string;
  changes?: { id: string; branch: string; url: string }[];
};
type Attempt = { id: number; kind: string; result?: string; sha?: string };
type View = "Runs" | "Planner" | "Epics";

const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const viewDescriptions: Record<View, string> = {
  Runs: "Implement and review Entire Trails with Codex.",
  Planner: "Turn a project request into editable Entire Trails.",
  Epics: "Run a sequence of Trails with a merge between steps.",
};

function Followup({ disabled, onSubmit }: { disabled: boolean; onSubmit: (instruction: string) => Promise<boolean> }) {
  const [instruction, setInstruction] = useState("");
  return (
    <details className="run-metadata">
      <summary>Follow-up request</summary>
      <form className="follow-up" onSubmit={async (event) => {
        event.preventDefault();
        if (await onSubmit(instruction.trim())) setInstruction("");
      }}>
        <label>
          Changes to make on this branch
          <textarea value={instruction} rows={3} maxLength={4000} onChange={(event) => setInstruction(event.target.value)} />
        </label>
        <button type="submit" disabled={disabled || !instruction.trim()}>Queue follow-up</button>
      </form>
    </details>
  );
}

function App() {
  const [repos, setRepos] = useState<string[]>([]),
    [repo, setRepo] = useState(""),
    [trails, setTrails] = useState<Trail[]>([]),
    [trail, setTrail] = useState(""),
    [detail, setDetail] = useState<{ repo: string; trail: string; base: string; t: Trail } | null>(null),
    [detailError, setDetailError] = useState(false);
  const [rows, setRows] = useState<Run[]>([]),
    [view, setView] = useState<View>("Runs"),
    [historyOpen, setHistoryOpen] = useState(false),
    [id, setRunId] = useState(""),
    [activeIds, setActiveIds] = useState<string[]>([]),
    [capacity, setCapacity] = useState(1),
    [logs, setLogs] = useState<string[]>([]),
    [err, setError] = useState(""),
    [model, setModel] = useState(""),
    [models, setModels] = useState<Model[]>([]),
    [customModel, setCustomModel] = useState(false),
    [comparison, setComparison] = useState<string[]>([]),
    [autoReview, setAutoReview] = useState(false),
    [epicTrails, setEpicTrails] = useState<string[]>([]),
    [trailRevision, setTrailRevision] = useState(0),
    [test, setTest] = useState(""),
    [pending, setPending] = useState(false),
    [catalogLoading, setCatalogLoading] = useState(true),
    [trailsLoading, setTrailsLoading] = useState(false),
    [catalogError, setCatalogError] = useState(false),
    [trailsError, setTrailsError] = useState(false);
  const [attempts, setAttempts] = useState<{ id: string; items: Attempt[] } | null>(null),
    [remoteHead, setRemoteHead] = useState<{ id: string; sha: string | null } | null>(null);
  const run = rows.find((x) => x.id === id) || rows[0],
    rid = run?.id;
  const activeRun = !!rid && activeIds.includes(rid);
  const queued = rows.filter((row) => row.state === "queued").length;
  const variants = run?.groupId ? rows.filter((row) => row.groupId === run.groupId).toReversed() : [];
  const requestedModels = [model, ...comparison].map((value) => value.trim());
  const duplicateModels = new Set(requestedModels.filter(Boolean)).size !== requestedModels.filter(Boolean).length;
  const invalidModels = requestedModels.some((value) => !/^[-\w.]{1,100}$/.test(value));
  const latestChange = rows.find(
    (row) => row.trail === trail && row.repo === repo && row.published,
  )?.published;
  useEffect(() => {
    api("catalog")
      .then((v) => {
        const defaultModel = v.model || v.models?.[0]?.slug || "";
        setRepos(v.repos);
        setRepo(v.repos[0] || "");
        setModel(defaultModel);
        setModels(v.models || []);
        setCustomModel(!!defaultModel && !(v.models || []).some((item: Model) => item.slug === defaultModel));
      })
      .catch((e) => {
        setCatalogError(true);
        setError(e.message);
      })
      .finally(() => setCatalogLoading(false));
  }, []);
  useEffect(() => {
    let alive = true;
    setTrailsError(false);
    setTrailsLoading(!!repo);
    if (repo)
      api("trails?repo=" + encodeURIComponent(repo))
        .then((v) => {
          if (alive) {
            setTrails(v);
            setTrail((current) => v.some((item: Trail) => item.id === current) ? current : v[0]?.id || "");
          }
        })
        .catch((e) => {
          if (alive) {
            setTrailsError(true);
            setError(e.message);
          }
        })
        .finally(() => alive && setTrailsLoading(false));
    return () => {
      alive = false;
    };
  }, [repo, trailRevision]);
  useEffect(() => {
    let alive = true;
    setDetail(null);
    setDetailError(false);
    if (repo && trail)
      api("trail?" + new URLSearchParams({ repo, trail }))
        .then(({ base, t }) => alive && setDetail({ repo, trail, base, t }))
        .catch((e) => {
          if (alive) {
            setDetailError(true);
            setError(e.message);
          }
        });
    return () => {
      alive = false;
    };
  }, [repo, trail, latestChange]);
  async function refresh() {
    const d = await api<{ runs: Run[]; active?: string; activeIds?: string[]; capacity?: number }>("runs");
    setRows(d.runs);
    setActiveIds(d.activeIds || (d.active ? [d.active] : []));
    setCapacity(d.capacity || 1);
  }
  useEffect(() => {
    const update = () => refresh().catch((e) => setError(e.message));
    update();
    const timer = setInterval(update, 1500);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    setLogs([]);
    if (!rid) return;
    const s = new EventSource("/api/events?id=" + rid);
    s.onmessage = (e) => {
      const v = JSON.parse(e.data);
      setLogs((a) => [
        ...a.slice(-249),
        new Date(v.time).toLocaleTimeString() + "  " + v.message,
      ]);
    };
    return () => s.close();
  }, [rid]);
  useEffect(() => {
    let alive = true;
    if (rid)
      api("attempts?id=" + rid)
        .then((items) => alive && setAttempts({ id: rid, items }))
        .catch((e) => alive && setError(e.message));
    return () => { alive = false; };
  }, [rid, run?.updated]);
  useEffect(() => {
    let alive = true;
    setRemoteHead(null);
    if (!rid || !run?.published) return;
    const update = () =>
      api<{ sha: string | null }>("head?id=" + rid)
        .then(({ sha }) => alive && setRemoteHead({ id: rid, sha }))
        .catch(() => alive && setRemoteHead(null));
    update();
    const interval = setInterval(update, 20000);
    return () => {
      alive = false;
      clearInterval(interval);
    };
  }, [rid, run?.published]);
  function chooseRepo(name: string) {
    if (name === repo) return;
    setRepo(name);
    setTrail("");
    setDetail(null);
    setTrails([]);
    setEpicTrails([]);
    setTrailsLoading(!!name);
  }

  function viewRun(id: string) {
    setRunId(id);
    setView("Runs");
  }

  async function act(action: string, instruction?: string) {
    setPending(true);
    setError("");
    try {
      if (action === "start") {
        const v = await api<{ id: string }>("runs", {
          repo, trail, model: requestedModels[0], test, autoReview,
          ...(comparison.length ? { models: requestedModels } : {}),
        });
        setRunId(v.id);
      } else await api("action", { id: rid, action, instruction });
      void refresh().catch((error) => setError(String(error)));
      return true;
    } catch (e) {
      setError(String(e));
      return false;
    } finally {
      setPending(false);
    }
  }
  const busy = activeRun || run?.state === "queued" || pending;
  const remoteAdvanced = !!run?.published && remoteHead?.id === run.id && remoteHead.sha !== null && remoteHead.sha !== run.published;
  const stale = !!run?.reviewSha && (remoteAdvanced || run.reviewSha !== run.published);
  const runAttempts = attempts && attempts.id === rid ? attempts.items : [];
  const selectedTrail = detail?.repo === repo && detail.trail === trail ? detail : null;

  return (
    <div className="workspace">
      <a className="skip-link" href="#workspace">Skip to workspace</a>
      <aside className="sidebar" aria-labelledby="history-title">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true"><i /><i /><i /></span>
          <strong>Trail Runner</strong>
        </div>
        <nav className="workspace-nav" aria-label="Workspace">
          {(["Runs", "Planner", "Epics"] as const).map((name) => (
            <button type="button" key={name} aria-current={view === name ? "page" : undefined} onClick={() => setView(name)}>{name}</button>
          ))}
        </nav>
        <div className="history">
          <h2 id="history-title">Run history <span>{rows.length}</span></h2>
          <button className="history-toggle" aria-expanded={historyOpen} aria-controls="history-runs" onClick={() => setHistoryOpen(!historyOpen)}>
            Run history <span>{rows.length}</span>
          </button>
          <div className={historyOpen ? "history-runs history-runs--open" : "history-runs"} id="history-runs">
            {rows.length === 0 && <p className="history-empty">Run a Trail to start your history.</p>}
            <div className="history-list">
              {rows.map((row) => (
                <button
                  className="history-item"
                  aria-pressed={view === "Runs" && row.id === rid}
                  key={row.id}
                  onClick={() => viewRun(row.id)}
                >
                  <strong>{row.title}</strong>
                  {row.groupId && <span className="history-model">{row.model}</span>}
                  <span className="history-meta">
                    <Status state={row.state} running={activeIds.includes(row.id)} />
                    <time dateTime={new Date(row.created).toISOString()}>{date.format(row.created)}</time>
                  </span>
                </button>
              ))}
            </div>
          </div>
        </div>
        <footer className="sidebar-footer"><span aria-hidden="true" /> Local workspace</footer>
      </aside>
      <main id="workspace" tabIndex={-1}>
        <div className="topbar">
          <span>Entire <span className="slash" aria-hidden="true">/</span> Workspace</span>
          <span className={`worker ${activeIds.length ? "worker--active" : ""}`} role="status">
            {activeIds.length}/{capacity} active{queued > 0 ? ` · ${queued} queued` : ""}
          </span>
        </div>
        <div className="content">
          <div className="page-heading">
            <div>
              <h1>{view === "Runs" ? "Run workspace" : view}</h1>
              <p>{viewDescriptions[view]}</p>
            </div>
            {view === "Runs" && <ol className="route" aria-label="Run workflow">
              <li><i aria-hidden="true" />Trail</li>
              <li><i aria-hidden="true" />Codex</li>
              <li><i aria-hidden="true" />Review</li>
            </ol>}
          </div>
          <datalist id="codex-model-options">
            {models.map((item) => <option key={item.slug} value={item.slug}>{item.display_name}</option>)}
          </datalist>
          {err && (
            <div className="alert" role="alert">
              <span>{err}</span>
              <button type="button" onClick={() => setError("")}>Dismiss</button>
            </div>
          )}
          <div hidden={view !== "Planner"}>
            <Planner repos={repos} repo={repo} defaultModel={model} onRepoChange={chooseRepo} onFiled={() => setTrailRevision((value) => value + 1)} onEpic={(name, ids) => {
              chooseRepo(name);
              setEpicTrails(ids.slice(0, 10));
              setView("Epics");
            }} />
          </div>
          <div hidden={view !== "Epics"}>
            <Epics repos={repos} repo={repo} defaultModel={model} trails={trails} runs={rows} visible={view === "Epics"} selected={epicTrails} onSelection={setEpicTrails} onRepoChange={chooseRepo} onRun={viewRun} />
          </div>
          <div hidden={view !== "Runs"}>
          <section className="panel launch" aria-labelledby="launch-title">
            <div className="panel-heading">
              <h2 id="launch-title">Launch from a Trail</h2>
              <p>Choose what Codex will implement and how to check it.</p>
            </div>
            <div className="launch-grid">
              <div className="setup-fields">
                <div className="field-pair">
                  <label>
                    Repository
                    <select value={repo} disabled={catalogLoading || !repos.length} onChange={(e) => chooseRepo(e.target.value)}>
                      {!repos.length && <option value="">{catalogLoading ? "Loading repositories…" : catalogError ? "Repositories unavailable" : "No repositories available"}</option>}
                      {repos.map((name) => <option key={name}>{name}</option>)}
                    </select>
                  </label>
                  <label>
                    Open Trail
                    <select value={trail} disabled={!trails.length} onChange={(e) => {
                      setTrail(e.target.value);
                      setDetail(null);
                    }}>
                      {!trails.length && <option value="">{trailsLoading ? "Loading Trails…" : trailsError ? "Trails unavailable" : repo ? "No open Trails" : "Select a repository"}</option>}
                      {trails.map((item) => (
                        <option key={item.id} value={item.id}>#{item.number} · {item.title}</option>
                      ))}
                    </select>
                  </label>
                </div>
                <div className="field-pair">
                  <label>
                    Codex model
                    <select value={customModel ? "__custom" : model} onChange={(e) => {
                      const custom = e.target.value === "__custom";
                      setCustomModel(custom);
                      setModel(custom ? "" : e.target.value);
                    }}>
                      <option value="">Select a model</option>
                      {models.map((item) => <option key={item.slug} value={item.slug}>{item.display_name}</option>)}
                      <option value="__custom">Other model…</option>
                    </select>
                  </label>
                  <label>
                    Test command <span className="field-note">Optional</span>
                    <input className="mono" value={test} onChange={(e) => setTest(e.target.value)} placeholder="e.g. npm test" />
                  </label>
                </div>
                {customModel && (
                  <label className="custom-model">
                    Custom model name
                    <input value={model} onChange={(e) => setModel(e.target.value)} placeholder="Model ID" />
                  </label>
                )}
                <div className="run-options">
                  <label className="checkbox-field">
                    <input type="checkbox" checked={autoReview} onChange={(event) => setAutoReview(event.target.checked)} />
                    Review and fix after publishing
                  </label>
                  <details className="run-metadata">
                    <summary>Compare models{comparison.length ? ` (${requestedModels.length} selected)` : ""}</summary>
                    <div className="comparison-options">
                      {comparison.map((value, index) => (
                        <div className="field-with-action" key={index}>
                          <ModelInput label={`Comparison model ${index + 2}`} value={value} onChange={(next) => setComparison(comparison.map((item, position) => position === index ? next : item))} />
                          <button type="button" onClick={() => setComparison(comparison.filter((_, position) => position !== index))} aria-label={`Remove comparison model ${index + 2}`}>Remove</button>
                        </div>
                      ))}
                      {duplicateModels && <p className="inline-error">Choose a different model for each run.</p>}
                      {comparison.length < 3 && <button type="button" onClick={() => setComparison([...comparison, ""])}>Add comparison model</button>}
                    </div>
                  </details>
                </div>
              </div>
              <div className="trail-brief">
                <h3>Trail brief</h3>
                {selectedTrail ? (
                  <>
                    <div className="trail-id">#{selectedTrail.t.number}</div>
                    <strong>{selectedTrail.t.title}</strong>
                    <p>{selectedTrail.t.body}</p>
                    <div className="branch-line"><span>Target branch</span><code>{selectedTrail.base}</code></div>
                    {!!selectedTrail.t.changes?.length && (
                      <ul className="trail-links">
                        {selectedTrail.t.changes.map((item) => (
                          <li key={item.id}><a href={item.url}>{item.branch} ↗</a></li>
                        ))}
                      </ul>
                    )}
                  </>
                ) : <p>{detailError ? "Trail details unavailable." : trail ? "Loading Trail details…" : "Select an open Trail to see its intent and target branch."}</p>}
              </div>
            </div>
            <div className="launch-footer">
              <p>{comparison.length ? "Each model gets its own branch and Change." : "Codex can publish a branch and checkpoint to Entire."}</p>
              <button className="primary" disabled={pending || !selectedTrail || invalidModels || duplicateModels} onClick={() => act("start")}>
                <span className="play-icon" aria-hidden="true" /> {comparison.length ? "Queue comparison" : "Run Codex"}
              </button>
            </div>
          </section>
          {rid && variants.length > 1 && <Comparison runs={variants} activeIds={activeIds} current={rid} onRun={viewRun} />}

          <section className="panel run-panel" aria-labelledby="run-title">
            <div className="panel-heading run-heading">
              <div>
                <h2 id="run-title">{run ? run.title : "Run details"}</h2>
                {run && <p>{run.repo}</p>}
              </div>
              {run && <Status state={run.state} running={activeRun} />}
            </div>
            {run ? (
              <>
                {run.error && <p className="alert run-error" role="alert">{run.error}</p>}
                <div className="run-overview">
                  <dl className="run-stats">
                    <div><dt>Phase</dt><dd>{run.phase || "Pending"}</dd></div>
                    <div><dt>Model</dt><dd>{run.model}</dd></div>
                    <div><dt>Tests</dt><dd>{run.testResult || "Pending"}</dd></div>
                    <div><dt>Elapsed</dt><dd>{run.state === "queued" ? "—" : `${Math.round(((activeRun ? Date.now() : run.updated) - run.created) / 1000)} s`}</dd></div>
                  </dl>
                  <div className="actions">
                    {run.url && <a className="button" href={run.url}>Gates and merge ↗</a>}
                    <button disabled={busy || !run.published || run.target !== run.published} onClick={() => act("review")}>Review</button>
                    <button disabled={busy || remoteAdvanced || !run.published || run.target !== run.published} onClick={() => act("review-fix")}>Review and fix</button>
                    <button disabled={busy || !run.findings.length || stale || run.round >= 3 || run.target !== run.published} onClick={() => act("fix")}>Fix and re-review</button>
                    {["partial", "attach failed"].includes(run.state) && <button disabled={busy} onClick={() => act("retry")}>Retry publication</button>}
                    {(activeRun || run.state === "queued") && <button className="cancel" disabled={pending} onClick={() => act("cancel")}>Cancel run</button>}
                  </div>
                  {run.published && run.target === run.published && <Followup key={run.id} disabled={busy || remoteAdvanced} onSubmit={(instruction) => act("followup", instruction)} />}
                  <details className="run-metadata">
                    <summary>Git and usage details</summary>
                    <dl>
                      {Object.entries({
                        Branch: run.branch,
                        "Published commit": run.published || "Pending",
                        "Prepared commit": run.target || "Pending",
                        Checkpoint: run.checkpoint || "Pending",
                        Tokens: tokenUsage(run),
                        "Estimated cost": estimatedCost(run),
                      }).map(([key, value]) => (
                        <div key={key}><dt>{key}</dt><dd><code>{value}</code></dd></div>
                      ))}
                    </dl>
                  </details>
                </div>
                <div className="run-output">
                  <div className="terminal">
                    <h3><span aria-hidden="true">›_</span> Live log</h3>
                    <pre tabIndex={0} aria-label="Live log">{logs.join("\n") || (activeRun || run.state === "queued" ? "Waiting for worker…" : "No log entries yet.")}</pre>
                  </div>
                  <div className="run-notes">
                    {run.reviewSha && (
                      <div className="findings">
                        <h3>Review findings {stale && <span className="status status--attention">Stale</span>}</h3>
                        <p className="review-sha">Reviewed <code title={run.reviewSha}>{run.reviewSha.slice(0, 12)}</code></p>
                        {run.findings.length ? (
                          <ul>
                            {run.findings.map((finding, i) => (
                              <li key={i}>
                                {finding.file && <code>{finding.file}{finding.line !== undefined ? ":" + finding.line : ""}</code>}
                                {finding.message}
                              </li>
                            ))}
                          </ul>
                        ) : <p>No findings.</p>}
                      </div>
                    )}
                    <h3>Attempts <span>{runAttempts.length}</span></h3>
                    {runAttempts.length ? (
                      <ul className="attempts">
                        {runAttempts.map((attempt) => (
                          <li key={attempt.id}>
                            <strong>{attempt.kind}</strong>
                            {attempt.sha && <code title={attempt.sha}>{attempt.sha.slice(0, 12)}</code>}
                            <p>{attempt.result || "Running"}</p>
                          </li>
                        ))}
                      </ul>
                    ) : <p>No attempts recorded.</p>}
                  </div>
                </div>
              </>
            ) : <p className="empty-run">Launch a Trail to see its progress, review results, and live log here.</p>}
          </section>
          </div>
        </div>
      </main>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
