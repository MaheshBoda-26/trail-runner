# Trail Runner agent guidance

Trail Runner is a local, single-operator dashboard for implementing Entire Trails with Codex. The Node service manages runs and publication, and disposable Docker containers implement and review changes.

## Project structure

- `app.tsx` and `style.css` implement the React dashboard.
- `server.ts` serves the UI and API and coordinates runs and events.
- `core.ts` contains persistence, command execution, and shared run logic.
- `worker.ts` runs implementation, review, testing, and publication workflows.
- `test/` contains regression tests and an opt-in live repair exercise.

## Development and verification

- Use Node 24 or newer. Install dependencies with `npm ci`.
- Run `npm run build` for TypeScript checking and the production UI build.
- Run `npm test` for regression tests. Some tests use disposable Git repositories and a local listening port.
- For local operation, build the worker with `docker build -t entire-runner:local .` and run `npm start`. See `README.md` for authentication and Entire CLI requirements.
- The live repair exercise invokes real Docker and Codex resources. Run it only when an actual integration exercise is appropriate.

## Implementation guidance

- Preserve the existing single-operator workflow and keep changes focused.
- Keep credentials out of source files, logs, and commits. `.runtime/` contains private local state, logs, transcripts, and workspaces.
- Preserve publication retry and remote-head checks, failed-test behavior, and the isolation of review checkouts when changing worker workflows.
- Account for existing persisted run records when changing the `Run` shape or state transitions.
- Verify changes with the relevant tests and build, and report any environment-dependent checks that could not run.
