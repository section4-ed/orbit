# Orbit agent guide

Orbit is Chad's MIT-licensed macOS Electron app for Claude Code, Codex, Gemini (Antigravity) and GitHub Copilot CLI.
These instructions apply to every coding agent working here.

## Ground rules

- Read `$(git rev-parse --path-format=absolute --git-common-dir)/orbit-local.md` when present.
  Keep private tracker details, real session captures and organization names out of tracked files.
  Use invented examples for tests and demos. Never commit the private publication policy.
- Local `main` integrates changes and retains the full history. The first entry in `git worktree list` is
  the main checkout. Never edit in the main checkout. Other sessions share it. Never stash, reset, commit
  or overwrite their edits. If those edits block the merge, tell Chad.
- `origin/main` is the public, squashed mirror on GitHub. Never run `git push origin main`.
  Use the guarded publication workflow below. Never delete `refs/orbit/published` or `.git/orbit-main-mutex`.
  Protected mirrors require one matching fetch and push URL. The official mirror requires Gitleaks and the
  private `orbit-public.json` policy in the common Git directory. Forks can opt in. For private mirror
  checkouts, install the local pre-push guard only after the public branch exists. Follow the
  [publication guide](docs/publication.md) for setup. On protected mirrors, check the candidate tree before
  merging and every outgoing snapshot and message before pushing, including retries. Keep secrets out of
  public build logs.
- Only ship requested changes after verification and review. Respect narrower task instructions and provider
  decisions. Review new plugin authority with Chad before extending the shared API. Never grant a publisher
  a shortcut around review.
- Keep checks off Chad's data. Use a temporary Orbit home and temporary browser profiles. Run real Codex
  checks only in temporary folders. Never launch Orbit through LaunchServices in a check, even with
  `ORBIT_HOME` set. To test LaunchServices, first copy the app and change the copy's bundle ID.

## Lifecycle of a change

Changes merge locally without PRs or a CI gate. A change is done when it is merged into `main` and its
worktree and branch are gone. Report publication separately.

1. **Start clean.** Run `node scripts/worktree.mjs clean` at session start. It removes merged worktrees and
   branches, keeps unmerged, fresh, dirty or busy worktrees and stops detectable orphan processes from
   previously removed worktrees. Mention what it kept and what it stopped.
2. **Work in isolation.** Run `node scripts/worktree.mjs new <slug>` even for a small change. This creates
   `.claude/worktrees/<slug>` on `claude/<slug>` from local `main` and installs dependencies. Work there.
   Read the applicable guides in the [task index](#task-index) before changing the feature.
3. **Build and verify.** Run `pnpm typecheck && node --run test` in the worktree for every change.
   Exercise the real behavior. For UI changes, run the app and look at it. Pick up newer `main` with
   `git merge main`, never rebase. Verify the combined tree.
4. **Review the final diff** with `git diff main...HEAD` in this order.
   - **Simplify pass.** Check reuse, simplification, efficiency and altitude. Apply fixes and verify the
     target behavior again.
   - **Correctness review.** Check the [performance rules](docs/performance-rules.md) and fix every
     confirmed finding. Bring product or architecture decisions to Chad.
   - Repeat both passes after any fix, scope change or merge that needs conflict resolution.
5. **Ship** as soon as the gate is clear, without asking, unless the branch would ship a product decision
   Chad has not made. For requested changes to this checkout, Chad's standing approval covers the local merge,
   publication of the privacy-checked snapshot to the public `section4-ed/orbit` mirror, and removal of the
   merged worktree and its branch by `ship`. Respect narrower task instructions and provider decisions.

   ```sh
   node scripts/worktree.mjs ship <slug> "<what it does>"
   node scripts/worktree.mjs ship <slug> --internal "<what it does>"
   ```

   The summary becomes the public commit message and release note in the app and on GitHub. Write one or
   two short sentences about what people can see or use, at most 200 characters. Omit tool names, paths,
   commands, ticket IDs and em dashes. Use `--internal` for tests, refactors, tooling, CI and other invisible
   changes. Docs-only changes are automatically omitted from release notes.

   Commit your work and stop processes in the worktree before shipping. If `main` has moved, merge and
   re-verify. The script checks the summary and worktree, locks `main` through publication and merges
   the exact verified tree with `--no-ff`. No second test run on `main` is needed. It attempts publication,
   removes the merged worktree and branch, stops detectable orphans, prints `git worktree list` and runs
   `pnpm codex:tidy`. Publication and tidy are best effort. Check their results.

   Report the merge commit and the `git worktree list` output. The Mac release tick runs separately and
   handles patch releases automatically. Minor and major bumps require Chad's direction. The iPhone app
   releases separately through App Store Connect. If an eligible change is still unreleased after half an
   hour, inspect the tick and Release runs using the [release guide](docs/releases.md).

## Keeping the tree clean

- End every process you start in the turn that started it, including background probes, servers and watchers.
  Verify with `ps` before reporting. Cleanup can find orphan processes only when their command lines name
  paths inside removed worktrees. Never start CPU-burning loops to put tests under load on this shared Mac.
- Subagent worktrees follow the same lifecycle. Merge the result into the parent branch and remove the
  worktree and branch when the task ends.
- For abandoned work, confirm with Chad once that nothing is wanted before using `git worktree remove`
  and `git branch -D`. Do not park abandoned work.

## Commands

| Task | Command |
| --- | --- |
| Required checks | `pnpm typecheck && node --run test` |
| Focused test | `node --run test -- tests/main/shell.test.ts` |
| Build and run in isolation | `pnpm build` then `ORBIT_HOME=$(mktemp -d) pnpm dev` |
| Smoke check or local package | `pnpm smoke` or `pnpm package:local` |
| Real CLI coverage | `pnpm test:live`, `pnpm acceptance` or `pnpm bakeoff` when the change touches what they cover |

Use `node --run test` instead of `pnpm test` to avoid costly process starts. Fix flaky or incorrect tests at
the root in the branch that encounters them. Never rerun until green, extend timeouts, skip a test or
dismiss a failure as unrelated. Wait on process exit or readiness with `waitUntil` from `tests/processes.ts`.
Pass the exit when available. Keep per-test limits at least as long as the processes stage's 30 seconds.

On macOS the sandbox can abort Electron or Chrome at startup, including headless Playwright. When allowed,
request the required GUI permission before the first launch attempt. Respect a denial. See the
[development guide](docs/development.md) for isolation, packaging and troubleshooting.

## Task index

Read the relevant guides before implementing or reviewing work. Follow every matching row.

| When working on | Read |
| --- | --- |
| Product behavior or provider support | [User guide](docs/using-orbit.md) and [provider table](docs/provider-support.md) |
| Feature ownership, navigation, native workflows or tools | [Contributor map](docs/architecture.md) and [capability discovery](docs/architecture.md#capability-discovery) |
| Views, session cards or shared UI | [UI reuse](docs/development.md#reusing-ui) |
| Feature implementation or review | [Performance rules and counting tests](docs/performance-rules.md) |
| Service integrations and plugin contracts | [Plugin guide](docs/plugins.md) and [host boundaries and checks](docs/plugin-architecture.md) |
| Tests, process starts, previews, packaging or local data | [Development and testing](docs/development.md) |
| Mirror setup, guard changes or failed publication | [Publication and recovery](docs/publication.md) |
| Mac signing, release notes, versioning or a delayed release | [Release workflow](docs/releases.md) |
| iPhone app, widget or release | [Mobile checks](tests/main/mobile/README.md#checks), [release scope](docs/releases.md#iphone) and [archive guide](tests/main/mobile/README.md#stage-for-an-archive) |

## Shared implementation rules

Reuse existing components, state, actions and regression tests before adding a new view. Explain and test
any behavior that cannot be shared. Keep session families together and preserve board order except for
explicit pin shortcuts.

Prefer a plugin for service-specific work. Keep Orbit usable with zero plugins. Keep provider details in
connector adapters, and require reviewed mappings for plugin reads. A plugin never chooses a connection.

Add native workflows to the capability catalog. Keep tool IDs, schemas and bindings in sync. Discovery
returns reviewed metadata from the caller's actual bindings. Leave missing evidence unverified. Never scan
history, start providers, refresh catalogs, request approvals or run workflows during discovery. Check live
scope and authorization in the action itself.

## Performance rules

Work must scale with what changed. Never weaken or delete a guard to land a change. For features that
listen to changes, list sessions or run on a timer, add a counting test and name it under its rule in
[Performance rules](docs/performance-rules.md).

- Name affected rows in change events and patch only those rows. Document and count unavoidable full reloads.
- Use the shared board projection in the main process. Render only changed, visible rows and keep actions stable.
- Pause hidden work and catch up once on return. Bound scans and history reads to the changes.
- Keep discovery local. Limit composer work to the edit and destination. Share or skip process starts.
- Test by counting operations, never by measuring elapsed time.

## Maintaining this guide

Keep mandatory safety rules, standing approval and the complete lifecycle here. Put task-specific procedures
and examples in the relevant guide and link it from the task index. Keep one source for each procedure.
Use relative Markdown links with stable headings. Keep Claude-specific notes in `CLAUDE.md`.

Aim for 10–12 KiB. The 16 KiB ceiling leaves half of Codex's default project instruction budget free.
Run the [guide checks](tests/docs/agentGuide.test.ts) after edits. Check the full prompt in a temporary
repository with `codex debug prompt-input` when changing how instructions are loaded.
