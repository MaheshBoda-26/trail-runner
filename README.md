# Trail Runner

A self-hosted workspace for planning and implementing Entire Trails with Codex. The Node service publishes Git changes using your Entire login. Disposable Docker containers implement or review isolated checkouts. The operator makes the merge decision in Entire.

## Run locally

Requires Node 24+, Git with a configured author, Docker, Entire CLI (developed with 0.13.5 and git-remote-entire), and an Entire login with native repository write access.

Use your existing Codex sign-in or set `OPENAI_API_KEY` in a `.env` file at the project root. `npm start` loads the file when present. Restart the server after changing it. Git ignores `.env`.

```sh
npm ci
docker build -t entire-runner:local .
npm run build
npm start
```

Open http://127.0.0.1:4173. Select a repository and open Trail, inspect its intent and base, and choose the model. The default comes from RUNNER_MODEL or the top-level model in your Codex config. Supply a test command appropriate to the repository. It runs in the worker image with networking disabled. Customize the image for other toolchains and dependencies.

## Workflows

- **Runs.** Launch one model or compare up to four against the same base commit. Each model publishes its own branch, checkpoint, and Entire Change. The dashboard groups the variants so you can compare test results, usage, and links. Waiting jobs are stored in SQLite and continue after a service restart.
- **Planner.** Give Codex a brief and a repository. It drafts up to six review-sized tasks with acceptance criteria from a read-only checkout. Edit the drafts, then file the selected work as branchless Entire Trails. Keep the same draft when reconciling an uncertain filing so the service can find the original Trail safely.
- **Epics.** Choose two to ten Trails in execution order. Each step starts from the then-current repository base. The next step waits for Entire to report the exact previous Change merged. Use the run’s publication retry when the branch or checkpoint was partially published, then retry the Epic. Stopping an Epic stops future steps. Cancel an already queued or running step from its run record.
- **Review and repair.** Review starts a new container with a read-only checkout of the published commit. **Review and fix** can run automatically after publication or on demand. The repair loop stops after three rounds, repeated findings, a failure, no changes, or a clean review. A written follow-up updates the same open Change and starts a new repair budget when it produces a commit. The dashboard’s findings are local. Entire shows CI, Gates, and approvals.

Launching an implementation authorizes the worker to record the Codex transcript and publish its edits with an Entire checkpoint. Checkpoint readers can see the recorded session.

## MCP

Start Trail Runner, then register its stdio server with your client. For example, with Codex on Node 24 or newer:

```sh
codex mcp add trail-runner -- node /absolute/path/to/Entire/mcp.ts
```

The MCP tools use the running local service for Trail planning, filing, run control, and Epics. Set `PORT` in the MCP client’s environment when the dashboard uses a different port. Merge in Entire.

## Operation

SQLite, local logs, transcripts, and dedicated workspaces live in the ignored `.runtime` directory. Set `RUNNER_DATA` to choose a private data directory and `PORT` to change the listener. Run one service per data directory. `RUNNER_CONCURRENCY` sets the number of concurrent Codex run workers from 1 to 4 and defaults to 2. Logs resume from the last server-sent event on reconnect.

Retry publication after fixing the reported error. A stale head requires inspection in Entire. Start a fresh run after an interrupted implementation. A failed test prevents publication. Token counts reflect usage reported by Codex. To show estimated USD for recorded usage, set `RUNNER_MODEL_PRICES` to a JSON object keyed by model ID with `input`, `cachedInput`, and `output` rates per million tokens. `cachedInput` defaults to the input rate. Cost is displayed as unknown without a configured rate or sufficient token data.

The ProPR planner and worker queue informed the workflow. Entire provides Trail intent, session checkpoints, and Change review. [ProPR architecture](https://docs.propr.dev/docs/architecture/overview) · [Entire Trail CLI](https://docs.entire.com/cli-reference/trail)

Run `npm test` for local regression tests with a disposable bare Git remote. Run `npm run build` for type checking and the production UI.
