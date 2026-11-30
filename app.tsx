import React, { useState, useEffect } from "react";
import { createRoot } from "react-dom/client";
import type { Run } from "./core.ts";
import "./style.css";
async function api(url: string, body?: unknown) {
  const r = await fetch(
    "/api/" + url,
    body
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
      : {},
  );
  const v = await r.json();
  if (!r.ok) throw Error(v.error || r.statusText);
  return v;
}
type Trail = {
  id: string;
  number: number;
  title: string;
  body: string;
  changes?: { id: string; branch: string; url: string }[];
};
type Attempt = { id: number; kind: string; result?: string; sha?: string };
type Model = { slug: string; display_name: string };

const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

function Status({ state, running = false }: { state: string; running?: boolean }) {
  const tone = running ? "running" : state === "ready" ? "ready" :
    ["failed", "partial", "attach failed", "interrupted"].includes(state) ? "attention" : "neutral";
  return <span className={`status status--${tone}`}>{state}</span>;
}

function App() {
  const [repos, setRepos] = useState<string[]>([]),
    [repo, setRepo] = useState(""),
    [trails, setTrails] = useState<Trail[]>([]),
    [trail, setTrail] = useState(""),
    [detail, setDetail] = useState<{ repo: string; trail: string; base: string; t: Trail } | null>(null),
    [detailError, setDetailError] = useState(false);
  const [rows, setRows] = useState<Run[]>([]),
    [historyOpen, setHistoryOpen] = useState(false),
    [id, setRunId] = useState(""),
    [active, setActive] = useState(""),
    [logs, setLogs] = useState<string[]>([]),
    [err, setError] = useState(""),
    [model, setModel] = useState(""),
    [models, setModels] = useState<Model[]>([]),
    [customModel, setCustomModel] = useState(false),
    [apiKey, setApiKey] = useState(""),
    [hasApiKey, setHasApiKey] = useState(false),
    [test, setTest] = useState(""),
    [pending, setPending] = useState(false),
    [savingKey, setSavingKey] = useState(false),
    [catalogLoading, setCatalogLoading] = useState(true),
    [trailsLoading, setTrailsLoading] = useState(false),
    [catalogError, setCatalogError] = useState(false),
    [trailsError, setTrailsError] = useState(false);
  const [attempts, setAttempts] = useState<{ id: string; items: Attempt[] } | null>(null),
    [remote, setRemoteHead] = useState<string | null>(null);
  const run = rows.find((x) => x.id === id) || rows[0],
    rid = run?.id;
  const latestChange = rows.find(
    (row) => row.trail === trail && row.repo === repo && row.published,
  )?.published;
  useEffect(() => {
    api("catalog")
      .then((v) => {
        setRepos(v.repos);
        setRepo(v.repos[0] || "");
        setModel(v.model);
        setModels(v.models || []);
        setCustomModel(!!v.model && !(v.models || []).some((item: Model) => item.slug === v.model));
        setHasApiKey(v.hasApiKey);
      })
      .catch((e) => {
        setCatalogError(true);
        setError(e.message);
      })
      .finally(() => setCatalogLoading(false));
  }, []);
  useEffect(() => {
    let alive = true;
    setTrails([]);
    setTrail("");
    setTrailsError(false);
    setTrailsLoading(!!repo);
    if (repo)
      api("trails?repo=" + encodeURIComponent(repo))
        .then((v) => {
          if (alive) {
            setTrails(v);
            setTrail(v[0]?.id || "");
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
  }, [repo]);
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
    const d = await api("runs");
    setRows(d.runs);
    setActive(d.active || "");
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
      api("head?id=" + rid)
        .then((x) => alive && setRemoteHead(x.sha))
        .catch(() => alive && setRemoteHead(null));
    update();
    const interval = setInterval(update, 20000);
    return () => {
      alive = false;
      clearInterval(interval);
    };
  }, [rid, run?.published]);
  async function act(action: string) {
    setPending(true);
    setError("");
    try {
      if (action === "start") {
        const v = await api("runs", { repo, trail, model, test });
        setRunId(v.id);
      } else await api("action", { id: rid, action });
      await refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      setPending(false);
    }
  }
  async function saveKey() {
    setSavingKey(true);
    setError("");
    try {
      await api("credentials", { apiKey });
      setApiKey("");
      setHasApiKey(true);
    } catch (e) {
      setError(String(e));
    } finally {
      setSavingKey(false);
    }
  }

  const busy = !!active || pending || savingKey,
    stale =
      !!run?.reviewSha &&
      ((remote !== null && remote !== run.reviewSha) ||
        run.reviewSha !== run.published);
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
                  aria-pressed={row.id === rid}
                  key={row.id}
                  onClick={() => setRunId(row.id)}
                >
                  <strong>{row.title}</strong>
                  <span className="history-meta">
                    <Status state={row.state} running={row.id === active} />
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
          <span className={`worker ${active ? "worker--active" : ""}`} role="status">
            {active ? "Worker running" : "Worker idle"}
          </span>
        </div>
        <div className="content">
          <div className="page-heading">
            <div>
              <h1>Run workspace</h1>
              <p>Turn an Entire Trail into a reviewed change with Codex.</p>
            </div>
            <ol className="route" aria-label="Run workflow">
              <li><i aria-hidden="true" />Trail</li>
              <li><i aria-hidden="true" />Codex</li>
              <li><i aria-hidden="true" />Review</li>
            </ol>
          </div>
          {err && (
            <div className="alert" role="alert">
              <span>{err}</span>
              <button type="button" onClick={() => window.location.reload()}>Reload workspace</button>
            </div>
          )}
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
                    <select value={repo} disabled={catalogLoading || !repos.length} onChange={(e) => {
                      setRepo(e.target.value);
                      setTrail("");
                      setDetail(null);
                      setTrails([]);
                      setTrailsLoading(true);
                    }}>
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
                <details className="credentials">
                  <summary>OpenAI API key <span>{hasApiKey ? "Set for this session" : "Optional with Codex sign-in"}</span></summary>
                  <form className="credential-form" onSubmit={(e) => { e.preventDefault(); void saveKey(); }}>
                    <label className="visually-hidden" htmlFor="api-key">API key</label>
                    <input id="api-key" type="password" autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="Enter an API key" />
                    <button type="submit" disabled={!apiKey.trim() || busy}>{savingKey ? "Saving…" : "Use API key"}</button>
                  </form>
                </details>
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
              <p>{active ? "Wait for the current run to finish." : "Codex can publish a branch and checkpoint to Entire."}</p>
              <button className="primary" disabled={busy || !selectedTrail || !model.trim()} onClick={() => act("start")}>
                <span className="play-icon" aria-hidden="true" /> Run Codex
              </button>
            </div>
          </section>

          <section className="panel run-panel" aria-labelledby="run-title">
            <div className="panel-heading run-heading">
              <div>
                <h2 id="run-title">{run ? run.title : "Run details"}</h2>
                {run && <p>{run.repo}</p>}
              </div>
              {run && <Status state={run.state} running={active === rid} />}
            </div>
            {run ? (
              <>
                {run.error && <p className="alert run-error" role="alert">{run.error}</p>}
                <div className="run-overview">
                  <dl className="run-stats">
                    <div><dt>Phase</dt><dd>{run.phase || "Pending"}</dd></div>
                    <div><dt>Model</dt><dd>{run.model}</dd></div>
                    <div><dt>Tests</dt><dd>{run.testResult || "Pending"}</dd></div>
                    <div><dt>Elapsed</dt><dd>{Math.round(((active === rid ? Date.now() : run.updated) - run.created) / 1000)} s</dd></div>
                  </dl>
                  <div className="actions">
                    {run.url && <a className="button" href={run.url}>Gates and merge ↗</a>}
                    <button disabled={busy || !run.published || run.target !== run.published} onClick={() => act("review")}>Review</button>
                    <button disabled={busy || !run.findings.length || stale || run.round >= 3 || run.target !== run.published} onClick={() => act("fix")}>Fix and re-review</button>
                    {["partial", "attach failed"].includes(run.state) && <button disabled={busy} onClick={() => act("retry")}>Retry publication</button>}
                    {active === rid && <button className="cancel" disabled={pending} onClick={() => act("cancel")}>Cancel run</button>}
                  </div>
                  <details className="run-metadata">
                    <summary>Git and usage details</summary>
                    <dl>
                      {Object.entries({
                        Branch: run.branch,
                        "Published commit": run.published || "Pending",
                        "Prepared commit": run.target || "Pending",
                        Checkpoint: run.checkpoint || "Pending",
                        Tokens: run.usage ? Object.entries(run.usage).map(([key, value]) => value + " " + key).join(" · ") : "Unknown",
                        Cost: "Unknown",
                      }).map(([key, value]) => (
                        <div key={key}><dt>{key}</dt><dd><code>{value}</code></dd></div>
                      ))}
                    </dl>
                  </details>
                </div>
                <div className="run-output">
                  <div className="terminal">
                    <h3><span aria-hidden="true">›_</span> Live log</h3>
                    <pre tabIndex={0} aria-label="Live log">{logs.join("\n") || (active === rid ? "Waiting for worker…" : "No log entries yet.")}</pre>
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
      </main>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
