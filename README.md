# Trail Runner

A single-operator dashboard for implementing Entire Trails with Codex. The Node service publishes Git changes using your Entire login. A disposable Docker container implements or reviews a dedicated checkout. The operator merges in Entire.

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

**Run Codex** authorizes the worker to capture its transcript, commit its edits, publish a dedicated branch and checkpoint to the selected remote, and link the branch to the Trail. Checkpoint readers can see the recorded session. Review uses a new container with a read-only checkout of the published SHA. Fix and re-review uses the same branch and stops after three rounds, repeated findings, a failure, no changes, or a clean review. The dashboard's findings are local. Entire shows CI, Gates, and approvals on the linked Change.

## Operation

SQLite, local logs, transcripts, and dedicated workspaces live in the ignored .runtime directory. Set RUNNER_DATA to choose a private data directory, and PORT to change the listener. Run one service per data directory. SSE resumes from the last event ID on reconnect. Retry publication after fixing the reported error. A stale head requires inspection in Entire. Start a fresh run after an interrupted implementation. A failed test prevents publication. Usage reflects what Codex reports. Subscription and API costs are displayed as unknown.

Run `npm test` for local regression tests with a disposable bare Git remote. Run `npm run build` for type checking and the production UI.
