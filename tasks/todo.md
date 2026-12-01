# Trail Runner dashboard redesign

Software workspace for a single Entire operator. Use Taste Skill and Anthropic's frontend-design skill.

- [x] Inspect the current UI, API behavior, and desktop and mobile layout.
- [x] Review both requested replacement skills and define the design direction.
- [x] Implement the design in React and CSS while preserving launch, run history, review, retry, and live logs.
- [x] Build, run regression tests, and verify desktop and mobile interactions.

## Design brief

Use a navy run-history rail, a cool canvas, white work surfaces, and a single blue-violet action color. Pair a compact sans-serif hierarchy with monospace for commands and refs. Align the launch form with the Trail brief, followed by the selected run and terminal. On narrow screens keep run history reachable through a compact disclosure in the header area. Keep UI motion limited to entry and interaction feedback. The operator's main action is Run Codex.

## Review

- The production build and all four regression tests passed on Node 24.
- Headless Chrome passed workflow checks against a fixture API. The checks covered six viewport widths from 320 to 1440 pixels, keyboard navigation, Trail selection, session credentials, run actions, log streaming, and empty and error states.
- Taste Skill reported `GATE: ERROR`. The sandbox blocked its local listening ports and its copy check read the unrendered Vite shell. The separate Chrome check exercised the rendered dashboard.

## API key configuration

- [x] Keep model selection in the launch form and remove API key entry and its endpoint.
- [x] Load the optional local `.env` at startup and document `OPENAI_API_KEY`.
- [x] Verify the build, regression suite, and startup with a fixture `.env`.

The build and all four regression tests passed. A startup smoke test verified `.env` loading and the credentials endpoint's 404 response. A Chrome check confirmed model selection and launch still work and the API key controls are gone.

## Project progress review

- [x] Read the project chat and original build discussion for the agreed scope.
- [x] Map the requirements to the current checkout and run the build and regression tests.
- [x] Record the remaining implementation, verification, and release work.

The six operator actions in the agreed first release are implemented. The Node 24 production build and all four regression tests passed with localhost listening enabled. Local run history contains two linked Changes. The original build chat records a live Entire checkpoint round trip and a separate real Codex repair using a local Git fixture.

Live acceptance remains for the latest checkout, including a seeded repair that updates the same Change in Entire. Docker was offline during this review. A disposable fixture also reproduced a startup failure when Docker is unavailable and an interrupted run still has a recorded container.

## GitHub release preparation

- [x] Review the working tree for project files and verify the GitHub branch.
- [x] Prepare commits for the design skill, dashboard redesign, environment configuration, and progress notes in that order.
- [x] Build the dashboard at the redesign and environment configuration milestones.

Both production builds passed. The credential file and runtime data are ignored by Git.

## Entire-native orchestration

- [x] Compare ProPR’s planning and execution workflow with Entire’s native Trail and Change operations.
- [x] Persist queued actions and support bounded parallel Codex runs from the same base commit.
- [x] Add editable planning drafts and explicit filing as Entire Trails.
- [x] Add ordered Epics that wait for Entire to report the preceding Change merged.
- [x] Connect dashboard navigation, model comparisons, queue controls, automatic review and repair, and MCP control.
- [x] Verify persistence, cancellation, restart recovery, and new dashboard workflows.

The build passed and all 18 regression tests passed with localhost listening enabled. A live planner smoke test was not run because the approval review blocked sending the private repository contents to the configured Codex service. Docker image inspection and the read-only fixture tests passed.
