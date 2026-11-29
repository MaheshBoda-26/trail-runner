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
function App() {
  const [repos, setRepos] = useState<string[]>([]),
    [repo, setRepo] = useState(""),
    [trails, setTrails] = useState<Trail[]>([]),
    [trail, setTrail] = useState(""),
    [detail, setDetail] = useState<{ base: string; t: Trail } | null>(null);
  const [rows, setRows] = useState<Run[]>([]),
    [id, setRunId] = useState(""),
    [active, setActive] = useState(""),
    [logs, setLogs] = useState<string[]>([]),
    [err, setError] = useState(""),
    [model, setModel] = useState(""),
    [models, setModels] = useState<{slug:string; display_name:string}[]>([]),
    [customModel, setCustomModel] = useState(false),
    [apiKey, setApiKey] = useState(""),
    [hasApiKey, setHasApiKey] = useState(false),
    [test, setTest] = useState(""),
    [pending, setPending] = useState(false);
  const [attempts, setAttempts] = useState<any[]>([]),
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
        setCustomModel(!!v.model && !(v.models || []).some((item: {slug:string}) => item.slug === v.model));
        setHasApiKey(v.hasApiKey);
      })
      .catch((e) => setError(e.message));
  }, []);
  useEffect(() => {
    let alive = true;
    setTrails([]);
    setTrail("");
    if (repo)
      api("trails?repo=" + encodeURIComponent(repo))
        .then((v) => {
          if (alive) {
            setTrails(v);
            setTrail(v[0]?.id || "");
          }
        })
        .catch((e) => alive && setError(e.message));
    return () => {
      alive = false;
    };
  }, [repo]);
  useEffect(() => {
    let alive = true;
    setDetail(null);
    if (repo && trail)
      api("trail?" + new URLSearchParams({ repo, trail }))
        .then((v) => alive && setDetail(v))
        .catch((e) => alive && setError(e.message));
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
    if (rid)
      api("attempts?id=" + rid)
        .then(setAttempts)
        .catch((e) => setError(e.message));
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
  const busy = !!active || pending,
    stale =
      !!run?.reviewSha &&
      ((remote !== null && remote !== run.reviewSha) ||
        run.reviewSha !== run.published);
  return (
    <>
      <header>
        <b>
          <i />
          Trail Runner
        </b>
        <span>Entire workspace</span>
        <small>{active ? "Worker running" : "Worker idle"}</small>
      </header>
      <main>
        <aside>
          <h2>Run history</h2>
          {!rows.length && <p>Your runs will appear here.</p>}
          {rows.map((x) => (
            <button
              className={"history " + (x.id === rid ? "selected" : "")}
              key={x.id}
              onClick={() => setRunId(x.id)}
            >
              <strong>{x.title}</strong>
              <small>
                {x.state} · {new Date(x.created).toLocaleDateString()}
              </small>
            </button>
          ))}
        </aside>
        <article>
          <h1>Run workspace</h1>
          {err && (
            <p role="alert">
              {err}{" "}
              <button onClick={() => window.location.reload()}>
                Reload workspace
              </button>
            </p>
          )}
          <section>
            <h2>Launch from a Trail</h2>
            <div className="grid">
              <label>
                Repository
                <select value={repo} onChange={(e) => setRepo(e.target.value)}>
                  {repos.map((x) => (
                    <option key={x}>{x}</option>
                  ))}
                </select>
              </label>
              <label>
                Open Trail
                <select
                  value={trail}
                  onChange={(e) => setTrail(e.target.value)}
                >
                  {trails.map((x) => (
                    <option key={x.id} value={x.id}>
                      #{x.number} · {x.title}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {detail && (
              <div className="intent">
                <small>Target branch · {detail.base}</small>
                <p>{detail.t.body || detail.t.title}</p>
                {detail.t.changes?.map((x) => (
                  <a key={x.id} href={x.url}>
                    {x.branch} ↗{" "}
                  </a>
                ))}
              </div>
            )}
            <div className="grid">
              <label>
                Codex model
                <select value={customModel ? '__custom' : model} onChange={(e) => {
                  if (e.target.value === '__custom') { setCustomModel(true); setModel(''); }
                  else { setCustomModel(false); setModel(e.target.value); }
                }}>
                  <option value="">Select a model</option>
                  {models.map((item) => <option key={item.slug} value={item.slug}>{item.display_name}</option>)}
                  <option value="__custom">Other model…</option>
                </select>
                {customModel && <input aria-label="Custom model name" value={model} onChange={(e) => setModel(e.target.value)} placeholder="Model ID" />}
              </label>
              <label>
                Test command
                <input
                  value={test}
                  onChange={(e) => setTest(e.target.value)}
                  placeholder="Optional, e.g. npm test"
                />
              </label>
            </div>
            <label>OpenAI API key <small>{hasApiKey ? 'Saved for this server session' : 'Optional when signed in with Codex'}</small>
              <input type="password" autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="Enter an API key" />
            </label>
            <button disabled={!apiKey.trim() || busy} onClick={async () => { try { await api('credentials', {apiKey}); setApiKey(''); setHasApiKey(true); setError(''); } catch (e) { setError(String(e)); } }}>Use API key</button>
            <button
              className="primary"
              disabled={busy || !detail || !model}
              onClick={() => act("start")}
            >
              Run Codex →
            </button>
          </section>
          {run && (
            <section>
              <small>{run.repo}</small>
              <h2>{run.title}</h2>
              <p>
                <b>{run.state}</b> · {run.phase}
              </p>
              {run.error && <p role="alert">{run.error}</p>}
              <dl>
                {Object.entries({
                  Model: run.model,
                  Elapsed:
                    Math.round(
                      ((active === rid ? Date.now() : run.updated) -
                        run.created) /
                        1000,
                    ) + " s",
                  Tests: run.testResult || "Pending",
                  Tokens: run.usage
                    ? Object.entries(run.usage)
                        .map(([k, v]) => v + " " + k)
                        .join(" · ")
                    : "Unknown",
                  Cost: "Unknown",
                  Branch: run.branch,
                  "Published commit": run.published || "Pending",
                  "Prepared commit": run.target || "Pending",
                  Checkpoint: run.checkpoint || "Pending",
                }).map(([k, v]) => (
                  <React.Fragment key={k}>
                    <dt>{k}</dt>
                    <dd>{v}</dd>
                  </React.Fragment>
                ))}
              </dl>
              <div className="actions">
                {run.url && <a href={run.url}>Gates and merge ↗</a>}
                <button
                  disabled={
                    busy || !run.published || run.target !== run.published
                  }
                  onClick={() => act("review")}
                >
                  Review
                </button>
                <button
                  disabled={
                    busy ||
                    !run.findings.length ||
                    stale ||
                    run.round >= 3 ||
                    run.target !== run.published
                  }
                  onClick={() => act("fix")}
                >
                  Fix and re-review
                </button>
                {["partial", "attach failed"].includes(run.state) && (
                  <button disabled={busy} onClick={() => act("retry")}>
                    Retry publication
                  </button>
                )}
                {active === rid && (
                  <button onClick={() => act("cancel")}>Cancel</button>
                )}
              </div>
              {run.reviewSha && (
                <div>
                  <h3>Dashboard findings {stale ? "· stale" : ""}</h3>
                  <small>Reviewed {run.reviewSha}</small>
                  {run.findings.length ? (
                    run.findings.map((f, i) => (
                      <p key={i}>
                        <code>
                          {f.file}:{f.line}
                        </code>{" "}
                        {f.message}
                      </p>
                    ))
                  ) : (
                    <p>No findings.</p>
                  )}
                </div>
              )}
              <h3>Attempts</h3>
              {attempts.map((x) => (
                <p key={x.id}>
                  {x.kind} · {x.result || "running"} ·{" "}
                  <code>{x.sha?.slice(0, 12)}</code>
                </p>
              ))}
              <h3>Live log</h3>
              <pre tabIndex={0}>{logs.join("\n") || "Waiting for worker…"}</pre>
            </section>
          )}
        </article>
      </main>
    </>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
