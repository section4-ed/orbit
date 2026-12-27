# Development and testing

## Running the suite

- `pnpm typecheck` and `node --run test` (vitest) are the verification floor for every change. Run the suite with
  `node --run test`, not `pnpm test`: on Chad's Mac an endpoint-security agent adds most of a second to every process
  started under a `#!` script and everything below it, and pnpm is one, so `pnpm test` makes every real-process test
  (git, shells, stand-in CLIs) tens of times slower. `node --run` starts the same script with no `#!` in the chain.
  Pass files after `--` (`node --run test -- tests/main/shell.test.ts`).
- The suite runs on the repo's Electron binary as Node (`ELECTRON_RUN_AS_NODE=1`), the Node the app ships on, not on
  the `node` in your PATH: the same agent takes about twice as long to start nvm's 127 MB `node` as the Electron
  binary (measured 2026-12-04 beside a full run: median 0.7 s against 0.4 s, worst 8.5 s against 3.8 s), and every
  test worker, stand-in CLI and keeper is one such start. On `node` the real-process stage failed 9 tests on time
  limits; on Electron, minutes apart, none. It runs `Electron Helper.app`'s binary, not `Electron.app`'s: vitest
  sets `process.title`, which checks the process in with LaunchServices, and under the main bundle every worker
  became a Foreground app with its own Dock tile; the helper bundle is `LSUIElement`, so it stays out of the Dock
  (probed 2026-12-07 with `lsappinfo list`: `process.title` set under each binary as Node registered `Foreground` and
  `UIElement`; without it, neither registered). Stand-ins reach it by `node_modules/.orbit-test-node`, a link with no
  spaces for their `#!` line (tests/fixtures/nodeLauncher.ts).

## Test failures and process starts

- A flaky test, or one that is not testing the right thing, is fixed at its root in the branch that meets it, whatever
  the branch's change is: no rerunning until green, no longer timeouts, no skipping, no handing it back as "unrelated".
  Find why it fails (a dependency on the machine, its load, the user's shell or data, timing) and remove that cause.
- Process starts wait on the process, not a clock (Chad, 2026-12-04). On Chad's Mac every start of a program that is not
  Apple's queues on the endpoint-security agent (measured up to 17.6 s), so no bound sized to that queue is right: in
  Orbit, a start waits while the process runs, fails at once with its output when it exits, and is ended by Stop; in
  tests, wait with `waitUntil` (tests/processes.ts), passing the process's exit when there is one, and set no per-test
  limit under the processes stage's 30 s (vitest.config.ts).

## Isolated checks

- `pnpm build`, `pnpm dev` build and run the app.
- On macOS the Codex shell sandbox can block LaunchServices and abort a new Electron or Chrome process at startup.
  This includes Playwright, even headless Chrome. When a check needs a GUI launch, request the required permission
  for that command before the first attempt if allowed. Respect a denial. Keep the temporary profiles described below.
- `pnpm test:live`, `pnpm acceptance`, `pnpm bakeoff` hit real CLIs and are slow; run them when the change
  touches what they cover, not as a dev-loop gate.
- A worktree `pnpm dev` on the real data root takes Orbit's single-instance lock, so while Chad's Orbit runs, check
  worktree builds with `ORBIT_HOME=$(mktemp -d) pnpm dev` (or `pnpm smoke`, or the fixture preview), never against
  the real root.
- `ORBIT_USAGE=0` turns off Orbit's usage reads (each provider's usage CLI, run every few minutes) and its model reads
  (each provider's model list, read daily); smoke reads neither. The model lists saved in `models.json` still load.
- `pnpm codex:tidy` archives the Codex threads Orbit's checks left in Chad's Codex app (Orbit-made threads in temp
  folders). `ship` runs it. Any check you run against real Codex must run in a temp folder, so it is tidied, never in
  a real project.
- `pnpm package:local` builds `dist/mac-arm64/Orbit.app`, ad hoc signed, to check packaging without a certificate.
  Check it with `ORBIT_SMOKE=1 dist/mac-arm64/Orbit.app/Contents/MacOS/Orbit` (a temp data folder, never Chad's).
- Never launch Orbit through LaunchServices in a check (`open -a`, `open -b com.jinkxed.orbit`, `open orbit://...`):
  `open` ignores `ORBIT_HOME`, can pick any registered Orbit.app, and that copy then starts on Chad's real data root,
  rewrites his Claude and Codex approval hooks and takes the `orbit://` scheme (it happened on 2026-12-03). A check
  that must exercise LaunchServices copies the app and gives the copy its own bundle id first.

## Local data

Orbit's data lives in `~/Library/Application Support/Orbit/Data` (dev and packaged alike). Orbit never reads
`~/Documents` at launch: an old `~/Documents/orbit` moves there once with `pnpm move-data-root`, run with Orbit quit
(it refuses while either database is open, or when the new root already exists; `pnpm move-data-root --replace`
sets that folder aside as `replaced-data-<time>` beside it, never deleting it). Orbit asks for no folder
access up front: macOS asks when a session first touches a protected folder, using the usage strings in
`electron-builder.yml`.

## Reusing UI

Before adding a view of existing work, find the component, state, actions and regression tests that already
serve it. Reuse those pieces. Extend a shared component with a small optional prop for a genuine contextual
difference. If the existing behavior cannot be shared, explain the constraint and cover the difference in tests.

Home and Plan render session cards with `src/renderer/board/SessionCard.tsx`. Use `useOrderedCards` with the
shell's `BoardOrder` and `useCardActions` from `src/renderer/board/useSessionCards.ts`. Use `familyCardProps`
for a parent and its side sessions. Filter the ordered cards for the view, keeping each family together except
for explicit pin shortcuts. Sorting again by activity makes live cards jump. Exercise the same updates across views, including
navigation, new arrivals, pins and side sessions, in `tests/renderer/Attention.test.tsx` and `Board.test.tsx`.
