# Performance rules

Orbit's work is proportional to what changed, not to how many sessions exist. Features have put that cost back
before without breaking anything: each one worked, and each read the whole board again. So a branch that breaks a
rule below is a regression even when every feature works. Each rule names the tests that fail when the work comes
back; never weaken or delete one to land a branch. Fix the branch, or take the rule to Chad.

- **A change event names its rows.** `broadcast` carries the run or session ids it is about, and every consumer
  patches only those rows. An event with no ids makes every consumer reload its whole list, so each one still sent
  has a comment saying why its rows cannot be known, and `tests/main/layers.test.ts` counts them per file.
  `tests/main/rowChanges.test.ts`.
  `tests/main/workflowAttention.test.ts` counts pending decision reads in the existing changed-run query.
  `tests/renderer/WorkflowAttention.test.tsx` checks hidden and unrelated updates. `tests/main/store/workflowRuns.test.ts`
  counts bounded step and answer reads, one connection read per listed workflow, the indexed reads of a reviewer’s and a project’s workflows, the one startup statement that adopts earlier workflow connections, the one that records the runs those workflows had under way, the one that rewrites decisions recorded under the earlier choices on the first launch and no read of those records on a later launch (“rewrites earlier decisions in one startup statement, once”) and the three statements a start spends on checking sixteen older starts.
  “Writes and announces only the revised agent” in `tests/main/workflowRevisions.test.ts` counts one run settings write, one read of the connections a workflow owns, no connection or workflow write and one change event for a revised workflow member, with any number of other workflows saved. “Reads the same rows for a revision review” there compares every read of a revision review with 12 other workflows saved. `tests/main/managedRuns.test.ts` checks paging of decided and set-aside runs, parallel handoff counts and the daily start limit. “Looks up an open step with one indexed read per settled turn of a managed session and none for another session” there counts the read that lets a later turn finish a workflow step and every statement such a turn costs. `tests/renderer/ManagedWorkflows.test.tsx` counts targeted history, team picker requests and UTC budget refreshes while visible and covered. `tests/renderer/ProjectPanel.test.tsx` counts workflow reads on tab changes.
  “Binds and replaces the first provider ID” in `tests/main/rowChanges.test.ts` counts layout reads with 20,000 unrelated pins.
  Count renderer requests in `tests/renderer/useOrbit.test.tsx` and compare the shared projection in `tests/main/boardProjection.test.ts`.
  “Patches only the flagged session” in `tests/main/sessionTools/attention.test.ts` counts named updates
  across retries and independent blockers. The board reads presence by run ID. Only the thread loads request text.
  “Dispatches one targeted reply” in `tests/main/sessionTools/attention.test.ts` counts provider sends across
  concurrent answers. “Skips the run lookup” in `tests/main/store/blockerEvents.test.ts` covers unsubscribed events.
  “Reevaluates an observed run’s quiet period” in `tests/renderer/ThreadView.test.tsx` counts reads on unrelated
  blocker changes. “Pushes new blockers once” in `tests/main/mobile/alerts.test.ts` counts pushes across turns.
  “Enables one Calendar Agent” in `tests/main/managedRuns.test.ts` counts zero writes for a late heartbeat after automatic completion.
  A real move sends the window one layout snapshot. A no-op sends none.
- **Nothing in the main process rebuilds the board on a change event.** The menu bar, the dot, the iPhone and
  anything new that shows or counts sessions read the shared projection (`src/main/boardProjection.ts`).
  `tests/main/layers.test.ts` lists the files that may use the board readers and how often: a new file or one more
  read is a decision, written there with its reason. `tests/main/boardProjection.test.ts`.
  Desktop reads leave phone sorting pending until Home returns. Count patches in
  `tests/main/boardProjection.test.ts` and compare a changed family with a fresh page in
  `tests/main/mobile/home.test.ts`. Count sort comparisons, placed rows and ticket keys at both board sizes.
  The menu checks affected attention groups and their time boundaries. Count family builds there and
  sort comparisons for named patches in `tests/main/rowChanges.test.ts`.
- **The window renders what changed.** Unchanged rows keep their identity across reloads
  (`src/renderer/state/shareRows.ts`) and the actions the app shell hands down are stable, so one changed session
  renders one card and nothing renders for a session that is not on screen. `tests/renderer/Board.test.tsx`,
  `tests/renderer/quietUpdates.test.tsx`, `tests/renderer/useOrbit.test.tsx`.
  “Cycles the same control through both widths” in `tests/renderer/SubagentsPanel.test.tsx` counts thread
  renders and subagent reads while widening the panel and resizing the window.
  “Reveals expanded skill instructions once” in `tests/renderer/ThreadView.test.tsx` counts scrolls on open and later resizes.
  The bell and footer share one bounded notification read per change. Both open local targets by notice ID
  without listing sessions. Count notification and session reads in
  `tests/renderer/NotificationBell.test.tsx`. Count launch checks and retained batches in
  `tests/main/notifications.test.ts` and `tests/main/reminders.test.ts`.
  Previous work mounts only nearby batches and retains the current position on Back. Count mounted cards,
  offscreen edits and covered reads in `tests/renderer/PreviousWork.test.tsx`.
- **Nothing runs for a window no one is looking at.** While the window is hidden the board's lists and the open
  thread read nothing, then catch up once when it shows. Ticket and usage refreshes pause the same way, a hidden
  idle terminal is polled slowly, and the preview port check stops behind another page.
  Upgrade cleanup shares the Tasks read and broadcasts once per batch. Count reads and updates in
  `tests/renderer/useOrbit.test.tsx`, `tests/main/ipc.test.ts`, `tests/main/store/taskCleanup.test.ts` and `tests/main/reminders.test.ts`.
  Dot briefings read choices on open and only selected threads at preview and send. Count those reads in
  `tests/main/dot/briefing.test.ts` and `tests/renderer/DotBriefing.test.tsx`.
  Switching Tasks inputs and editing drafts leave rows and folder reads alone. Count both in
  `tests/renderer/ForYou.test.tsx` and `tests/renderer/App.test.tsx`.
  Plan patches steady family positions and tab membership. Count ordered card reads across off-tab history in
  `tests/renderer/Attention.test.tsx` and batched replacements in `tests/renderer/boardProjection.test.ts`.
  Plan reuses the board projection. Count changed child renders, side list age checks,
  schedule reads during clock and day strip changes, selected meeting
  links and named reminder refreshes in `tests/renderer/Attention.test.tsx`, `tests/renderer/DayWorkspace.test.tsx`
  and `tests/renderer/Plan.test.tsx`. Check reminder IDs at scheduling and delivery and count alarm and view
  updates per batch of completed tasks in `tests/main/reminders.test.ts`.
  Count indexed relationship lookups, session ID replacements and on-demand reads in
  `tests/main/store/linkedWork.test.ts`, `tests/main/store/workRelations.test.ts`,
  `tests/main/sites/siteRelations.test.ts`, `tests/renderer/LinkedWork.test.tsx` and `tests/renderer/Workflows.test.tsx`.
  “Keeps the wider view and keyboard focus” in `tests/renderer/ProjectPanel.test.tsx` counts resize
  callbacks and width writes behind Settings and on return.
  “Reads linked tickets only while visible” in `tests/renderer/ProjectPanel.test.tsx` counts connector loads across
  disclosure, navigation and visibility changes. “Keeps drawer navigation local” counts ticket and artifact reads
  across inactive tabs and project switches. “Counts each family member once” and “Opens a peer directly” in that
  file guard unique counts, one navigation and zero drawer transcript reads across providers.
  “Skips unchanged session buttons” counts row reads on clock ticks. “Keeps unchanged peer buttons stable”
  counts icon renders across family updates. “Filters the verified ticket pages”
  in `tests/renderer/ProjectTickets.test.tsx` counts connector reads. “Reads only the visible project” in
  `tests/renderer/ProjectContext.test.tsx` and “Drops invalidated managed evidence” and “Reads only while visible”
  in `tests/renderer/ProjectRuns.test.tsx` count project, link and history reads across navigation and removal.
  “Follows confirmed customer discovery attempts” and “Refreshes only the expanded request” count managed
  page and request reads, paired invalidations, one trailing refresh and zero generic relationship, key or transcript bridge calls.
  “Lists only the exact saved member” in `tests/renderer/ProjectFiles.test.tsx` counts explicit file reads.
  “Retires an in-flight listing” there and “Lists the current project worktree” in `tests/main/ipc.test.ts`
  verify that leaving the view cancels the scan. “Stops a drawer transcript search” in
  `tests/main/git/workFolders.test.ts` checks cancellation during a fallback folder lookup.
  “Updates only the live job list” and “Expires a scheduled loop” in `tests/renderer/SubagentsPanel.test.tsx`
  count thread renders and subagent reads during elapsed ticks and expiry.
  “Shares one visible poll” there counts activity reads while hidden and on return. “Lists only attached background
  terminals” in `tests/main/providers/codex.test.ts` counts server starts, pages and unsupported requests.
  “Reads live Claude commands incrementally” in `tests/main/providers/background.test.ts` checks file reads during and between turns.
  “Keeps polling for visible jobs” in `tests/renderer/SubagentsPanel.test.tsx` covers the shared job list.
  “Skips empty ticket pages” and “Does not repeat a declined project read” in
  `tests/main/store/nativeProjects.test.ts` check keyed ticket starts and connector counts.
  `tests/renderer/ProjectResize.test.tsx` checks saved width changes. `tests/main/tickets/projectReader.test.ts` counts page reads
  and verifies that a mismatched project stops before the first issue page.
  “Inherits the linking session’s reader” and “Compares only identities” in
  `tests/main/store/nativeProjects.test.ts` count provider starts and identity-only reads across session switches.
  The Home Projects drawer reads compact membership keys on entry and catch-up. Count fixed SQL calls and named patches in
  `tests/main/store/nativeProjects.test.ts`. Count visible bridge reads, covered updates, unrelated card lookups and paged rows in
  `tests/renderer/HomeProjects.test.tsx`. Count starts across navigation and drafts in `tests/renderer/HomeProjectsNavigation.test.tsx`.
  The native project store seeks membership through Related work edges. Count page reads in
  `tests/main/store/nativeProjects.test.ts`, project searches, changed family lookups and the 100-member dialog update in
  `tests/renderer/LinkedWork.test.tsx` and `tests/renderer/ProjectPanel.test.tsx`, and writes across repeated
  local project requests in `tests/main/sessionTools/nativeProjects.test.ts`.
  The session panel reads saved project names and the selected page separately. Count zero reads for topic updates, scoped reads, hidden
  catch-up and site lookups in `tests/renderer/ProjectPanel.test.tsx`. Check project evidence queries in
  `tests/main/store/workTopics.test.ts`, bounded message reads in `tests/main/store/siteMessages.test.ts`
  and registry lookups in `tests/main/sites/sessionOutputs.test.ts`.
  Plan reads only the linked Calendar Agent’s settled attempts and coalesces hidden changes on return.
  Count reads and hourly starts in `tests/renderer/DayWorkspace.test.tsx` and `tests/main/managedRuns.test.ts`.
  Searching for an inbox reply session reads the projection only on input. Count reads in
  `tests/renderer/Workflows.test.tsx`. Calendar setup rechecks only its unbound proposals on configuration
  changes and skips them on pause and hourly runs (`tests/renderer/Agents.test.tsx`).
  Count composer intervals with “keeps one agent example timer only while visible and idle” in
  `tests/renderer/AgentWorkflowExample.test.tsx`. Focus, hover and reduced motion also pause rotation.
  The local day clock pauses both timers while hidden and catches up on return (`tests/renderer/useToday.test.tsx`).
  A named title edit recomputes only its affected family and jobs. Keep the incremental index in sync with a
  full calculation (`tests/renderer/boardProjection.test.ts`, `tests/renderer/quietUpdates.test.tsx`).
  Managed editors follow the selected agent, caller and linked session tree. Count reads on unrelated updates,
  hidden catch-up and relinking in `tests/main/managedRuns.test.ts`, `tests/renderer/ManagedAgents.test.tsx` and
  `tests/renderer/ManagedScheduleCard.test.tsx`.
  Session start proposals coalesce hidden changes into one read on return (`tests/renderer/ThreadView.test.tsx`).
  Live MCP status reads only the active run and coalesces hidden or covered changes on return (`tests/renderer/LiveStatus.test.tsx`, `tests/renderer/ThreadView.test.tsx`).
  Count bookmark updates, draft badge renders, saved reply reads and scroll lookups in
  `tests/renderer/bookmarks.test.tsx`, `tests/renderer/draftDiscovery.test.tsx`,
  `tests/main/store/replyDraftDiscovery.test.ts` and `tests/renderer/ThreadNavigation.test.tsx`.
  The Pins menu reads site shortcuts only while open and coalesces hidden updates on return
  (`tests/renderer/PinnedTabs.test.tsx`). Check shortcut lookups and source reads in `tests/main/sites/index.test.ts`.
  Inline Orbit links resolve displayed names locally and measure visible draft lines only.
  Count reads and ranges in `tests/renderer/InlineNames.test.tsx` and `tests/renderer/InlineOrbitLink.test.tsx`.
  Session links missing from the board defer their lookup while hidden (`tests/renderer/Markdown.test.tsx`).
  “Creates and reorganizes teams without rereading providers” in `tests/renderer/AgentPortfolio.test.tsx` counts list reads during local chart actions.
  “Saves team order once per move without rereading providers” in the same file counts writes on drops and cancellations
  and checks that reordering renders no agent rows. Only the affected Agents card updates when turn coverage or usage arrives (`tests/main/hours.test.ts`,
  `tests/renderer/AgentPortfolio.test.tsx`).
  Reviewed preferences refresh only the affected editors. Unchanged schedules stay idle and muted alerts
  skip session titles (`tests/renderer/TrackerSettings.test.tsx`, `tests/renderer/SettingsPage.test.tsx`, `tests/main/ipc.test.ts`, `tests/main/notices.test.ts`).
  Feature search and agent requirements skip unchanged work. Count reads and lookups in
  `tests/renderer/SearchCapabilities.test.tsx`, `tests/renderer/SupportedFeatures.test.tsx`,
  `tests/renderer/ManagedRunControls.test.tsx` and `tests/renderer/PluginSettings.test.tsx`.
  The portfolio defers changes while hidden, skips unchanged jobs and refreshes only the repaired agent (`tests/renderer/Agents.test.tsx`).
  Session reply drafts save only edited text and refresh the affected composer. Count reads, writes and
  notifications in `tests/renderer/ThreadView.test.tsx`, `tests/main/mobile/replyDrafts.test.ts`,
  `tests/main/ipc.test.ts` and `tests/main/mobile/ReceiptTests.swift`.
  Composer proposal updates reuse loaded drafts. Count reads when a review expires while hidden in
  “shows an expired request notice after one conversation read on return from hidden” and
  “defers composer conversation reads under Settings and catches up once”
  (`tests/renderer/ManagedScheduleCard.test.tsx`).
  The one-time managed plan upgrade bounds provider sends, skips completed drafts on retry and reads no agent files after completion (`tests/main/agents/planUpgrade.test.ts`).
  “Keeps the approval and enabled state” in `tests/main/managedRuns.test.ts` checks one current revision read per editor rename.
  “Puts review before settings” in `tests/renderer/ManagedAgents.test.tsx` counts one editor state read through review.
  “Applies an explicit fix” in `tests/main/managedRuns.test.ts` counts provider starts and sends through a correction.
  Export and revision history retain pending run edits and suspend automatic inspector reads (`tests/renderer/ManagedAgents.test.tsx`).
  The Agents count and bell share a status read and skip accounting outside Agents
  (`tests/renderer/Agents.test.tsx`, `tests/main/managedRuns.test.ts`).
  The Mac pairing mark stops while its window is hidden and resumes once per return
  (`tests/main/mobile/PairingTests.swift`).
  The shared page eclipse uses the board clock and stays still while hidden or covered. Count glow changes and timers
  (`tests/renderer/OrbitSky.test.tsx`, `tests/renderer/App.test.tsx`).
  Workday and hour edits update the ratio without scanning sessions. A time zone change can move the week boundary
  (`tests/main/hours.test.ts`, `tests/renderer/useBridgeRead.test.tsx`,
  `tests/renderer/RatioChip.test.tsx`).
  Card-only views start no provider. Connector-only views read no session rows and register no card listener.
  Count these in `tests/main/plugins/projects.test.ts`.
  Reopening a plugin checks its saved provider first. Count probes and closed sessions in
  `tests/main/plugins/connections.test.ts`.
  Plugin card subscriptions wake on changes without reading rows while waiting. Count projected families,
  snapshots and provider reads in `tests/main/plugins/cardProjection.test.ts` and `tests/main/plugins/projects.test.ts`.
  Named plugin changes visit affected families. Count row visits, receipts, move bytes and order recovery in
  `tests/main/plugins/projects.test.ts`, `tests/main/plugins/cardProjection.test.ts` and `tests/renderer/PluginSurface.test.tsx`.
  Plugin tab cache writes read neither providers nor session rows and schedule no expiry timer.
  `tests/main/plugins/projects.test.ts`, `tests/main/plugins/viewCache.test.ts`.
  Managed connector discovery suspends status reads while hidden (`tests/main/plugins/claudeSession.test.ts`).
  Plugin update checks pause while hidden and share one release listing per repository and access mode.
  `tests/main/plugins/updates.test.ts`, `tests/renderer/quietUpdates.test.tsx`, `tests/main/tickets/refresh.test.ts`, `tests/main/usage/service.test.ts`,
  `tests/main/terminal/ptyHost.test.ts`, `tests/renderer/Previews.test.tsx`.
  Home starts one terminal per submitted command and never feeds another command to a busy terminal.
  “Does not reread session activity” in `tests/renderer/App.test.tsx` counts board reads on Home terminal events.
  “Keeps Home input and progress local” in `tests/main/terminal/manager.test.ts` counts probes and card updates.
  “Never polls Home commands” in `tests/main/terminal/ptyHost.test.ts` counts activity reads and timers.
  Count starts in `tests/main/terminal/sessionTerminals.test.ts` and `tests/renderer/SessionComposer.test.tsx`.
- **Local event delivery follows subscriptions.** Match the project, source and topic by index. Keep one deadline
  across pending retries, report windows and scheduled Night shifts. Cache the earliest recurring deadline
  between changes and drain indexed batches when due. See “seeks indexed deadlines and processes a bounded
  batch regardless of future groups” in `tests/main/automation/reportGroups.test.ts` and “Bounds overdue
  Night shift recovery to indexed due slots” in `tests/main/automation/night.test.ts`. Count busy group
  retries with “keeps one pending retry when a report receiver stays busy beyond ordinary delivery retries”
  and “wakes only the busy report receiver when it settles seconds before the cutoff” in
  `tests/main/managedRuns.test.ts`.
  Recording a workflow decision costs the same few statements however many workflows, runs, agents and
  connections exist: “records a decision in the same few statements” in `tests/main/managedRuns.test.ts`.
  “Names the decision connections of a listing with one workflow read per source” there counts one workflow
  read per decision source however many agents follow it, and none for a listing without a decision connection.
  A held delivery is read only when its receiver completes a turn or its five-minute recheck comes due. A
  completed turn of a session that is not a managed agent costs one indexed read and no write. A managed
  agent’s completed turn costs that read and one release statement, which wakes only its own held rows. A
  stopped or failed turn costs nothing. Between rechecks a wake reads one time whatever the number held. A
  recheck visits each due held row once and spends no retry. A row still waiting for a busy receiver costs
  four statements: point reads of the receiver, its report group and its session, then one write by row ID.
  It sends the window a change only when the hold is new or its reason changes. All held rows share their
  check times, so the dispatcher wakes for them once per interval. A delivery that never waited pays one
  indexed read before it starts, to learn whether earlier ones still wait for its receiver, and writes
  only when they do. Count these with “wakes only the settled receiver’s held deliveries with one indexed
  read and one release”, “rechecks each due held delivery once and spends no retry however long the receiver
  stays busy”, “tells the window about a hold once and again when its reason changes”, “starts held
  reports before a newer one that finds the receiver free, with one read to check” and, for a decision
  whose agent cannot start, “rechecks a decision held for an agent that cannot start with the same three
  statements” (the receiver, its connection and one write by row ID, with no read of the workflow) in
  `tests/main/managedRuns.test.ts` and “keeps held deliveries out of due reads, holds by row and releases
  one target through its pending index” in `tests/main/localEvents.test.ts`.
  A deadline drain keeps one notice per eligible miss and refreshes the bell once after commit. Count changes
  across batches and rollback in `tests/main/managedRuns.test.ts` and list reads in `tests/renderer/NotificationBell.test.tsx`.
  Count scoped wakes, claims, exhausted intake retries and payload cleanup in
  `tests/main/automation/dispatch.test.ts`. Count zero writes and wakes for rejected topics in
  `tests/main/automation/namespace.test.ts`, one wake across duplicate receipts in
  `tests/main/automation/candidatePublishers.test.ts`, terminal occurrences in
  `tests/main/automation/recurringWindow.test.ts`, receiving attempts in
  `tests/main/automation/reportWindow.test.ts`, source reads in `tests/main/store/automationSources.test.ts`,
  delayed off-mode endings and bounded history reads in `tests/main/foryou/queue.test.ts`,
  rejected stale Calendar approvals before reading answers in `tests/main/managedRuns.test.ts` and
  `tests/main/automation/calendar.test.ts`, turn preparation and deduplication in `tests/main/foryou/queue.test.ts`, and Plan reads and writes in
  `tests/main/automation/calendar.test.ts` and `tests/renderer/DayWorkspace.test.tsx`. Count fan-out and due lookups in `tests/main/localEvents.test.ts`,
  dispatch reservations and provider starts across restarts in `tests/main/store/taskGroups.test.ts` and
  `tests/main/taskGroups/orchestrate.test.ts`, resume and scoped source reads in `tests/main/managedRuns.test.ts`, and hidden editor refreshes in
  `tests/renderer/ManagedRunControls.test.tsx`.
- **Scans and history reads stop at what changed.** A file event refreshes that file, a history read stops at the
  stored mark, git reads are shared by every folder of one worktree, and the Codex watcher reads only threads that
  are active. At quit it checks one turn header per missed outcome, only for turns handed off at disconnect
  (`tests/main/keeper/codexWatch.test.ts`). `tests/main/outside/watcher.test.ts`, `tests/main/providers/history.test.ts`,
  `tests/main/git/progress.test.ts`, `tests/main/store/agentTurns.test.ts`, `tests/main/keeper/codexWatchIdle.test.ts`.
  Connector discovery uses the requesting session only and starts no new provider process. Changes to the provider
  inventory add no Orbit startup text or ordinary follow-up reads (`tests/main/sessionTools/connectorDiscovery.test.ts`,
  `tests/main/providers/codex.connectors.test.ts`, `tests/main/providers/claude.connectors.test.ts`).
  “Stop retries a late start” in `tests/main/providers/codex.test.ts` counts one page of up to eight recent
  turns and at most eight items per turn, stopping on the first matching prompt ID. A known turn skips item reads.
  Message search indexes new messages with their events. The initial fill pauses while hidden and resumes at its
  saved position. Fully indexed queries read only displayed excerpts. Short words are checked in cancellable
  batches of candidates (tests/main/outside/sessionSearch.test.ts).
  Folder search intersects postings with run membership. “Walks older short runs forward” in
  `tests/main/outside/sessionSearch.test.ts` checks the forward intersection plan and counts candidate
  rows and decoded messages with 50,000 newer matches elsewhere. Palette ranking and excerpt reads yield between
  batches. “Drops title and excerpt hits that leave the folder while search yields” counts one indexed
  membership check per finalist. Hours selects recent records before grouping. Count candidates, excerpts and reads in
  `tests/main/outside/sessionSearch.test.ts`, `tests/main/ipc.test.ts` and `tests/main/store/agentTurns.test.ts`.
  Ticket and usage scans share successful Codex child listings within one pass. Count active and archived
  requests, retries and later discoveries in `tests/main/outside/watcher.test.ts` and `tests/main/outside/sources/codex.test.ts`.
  An idle recheck leaves archive directories alone and gives fresh usage priority even during listing failures.
  Count walks and available scan slots in `tests/main/outside/watcher.test.ts`.
  Archive scans seek in pages of 100. Rollout discovery shares directory listings within a pass. Waiting checks
  read the verified completed turn. Count rows, listings and returned items in `tests/main/outside/watcher.test.ts`,
  `tests/main/providers/rollout.test.ts` and `tests/main/providers/history.test.ts`.
  A handoff by link skips title search. A handoff by title checks the index at authorization and dispatch.
  Share one tool-free interpretation across a launch request revision. Bound task sources to 32 messages and
  retry checks to 16 composer messages. “Claims two independent launches once” in
  `tests/main/sessionTools/handoffs.test.ts` counts interpretations and provider starts across concurrent calls,
  replay and lookup. “Binds numbered tasks” counts the same check through alternative launch routes.
  A single launch that also needs its destination checked runs both checks at once. “Runs both at once” counts one
  of each, and “runs only the scope check” counts launches that need no second check.
  “Wakes the batch” in `tests/main/sessionTools/receipts.test.ts` checks event-driven waits for all siblings.
  “Checks MCP authority” in `tests/main/restrictedSessionExecution.test.ts` counts one indexed read per live caller. Only an unmarked opening message needs
  a phone receipt lookup.
  Only an explicit permission check reads a prior Codex bulk decision. Count one record open across concurrent
  checks and none during startup guidance in `tests/main/providers/ticketDecision.test.ts`.
  Count one refusal per denied review and correlate only live Linear calls by item, turn and tool
  in `tests/main/providers/codex.test.ts`.
  Live Codex Linear results update only the affected ticket owners. Count notifications and provider calls
  in `tests/main/providers/codex.test.ts`.
  A compact Linear receipt waits at the saved offset without rereading the record. Count bytes across a restart
  and a later lookup in `tests/main/tickets/scan.test.ts`. Agents read linked tickets by session ID and update
  only the affected cards (`tests/renderer/Agents.test.tsx`). The breadcrumb reuses the named session
  row when a ticket changes (`tests/renderer/SessionBreadcrumb.test.tsx`).
  Settings pauses Home and conversation reads while pending receipts continue. Count covered ticks and
  dismissal reads in `tests/main/mobile/ReceiptTests.swift`.
  iPhone Search pauses the covered board and keeps Pinned separate from fallback search pages. Count Home reads and
  visible reminder deadlines in `tests/main/mobile/ReceiptTests.swift`, and eligible reminder rows and titles in
  `tests/main/mobile/day.test.ts`.
  iPhone Plan reads one session page without replacing Home or reading behind Search. Count reads in
  `tests/main/mobile/ReceiptTests.swift` and saved agenda reads in `tests/main/mobile/day.test.ts`.
  Smart Notifications check only named Home runs with an active push subscription. Count projection reads
  and sends across changes, repeat events and revocation, and title reads across unchanged summaries in
  `tests/main/mobile/alerts.test.ts`. Count foreground deliveries and replays in `tests/main/mobile/SmartAlertsTests.swift`.
  The iPhone shutter counts down only on request. `checkShutterCountdown` in
  `tests/main/mobile/ReceiptTests.swift` counts ticks and waits through capture and cancellation.
  A draft keeps each clip’s finished frame when the screen is rebuilt. `checkClipPosters` in the same file counts frame reads.
  Answering a session’s question updates only its form. `checkQuestionAnswers` in
  `tests/main/mobile/ControlsTests.swift` counts updates in the conversation around it.
  iPhone card clocks update only visible labels and fills. `checkHomeCardClock` in
  `tests/main/mobile/ReceiptTests.swift` counts tint changes, first-hour boundaries and covered ticks.
  “Compiles a phone plan review once” in `tests/main/managedRuns.test.ts` counts plan compilations and full copies across Home,
  permission changes and repeated thread reads, and counts decisions on receipt replay.
  iPhone Home reads linked tickets only for new or changed sessions (`tests/main/mobile/home.test.ts`).
  Reuse unchanged Home pages, search membership, alert identities, transcript bodies and saved drafts.
  Count work across offsets, polling, new grants and changes in `tests/main/mobile/` with `home.test.ts`,
  `explore.test.ts`, `alerts.test.ts` and `work.test.ts`. Queued follow-ups wake on changes and share one
  expiry alarm (`controls.test.ts`). Check saved view reads, linked writes and pinned-site lookups in `day.test.ts`,
  closed-window storage reads in `pageStorage.test.ts`, agent group reuse in `work.test.ts` and visible tool reads in `real.test.ts`. On the phone, count visible reads, prefix visits, recovery attempts,
  surviving message rows, receipt writes, reads behind the camera and parked threads in `ReceiptTests.swift`, `TranscriptTests.swift`,
  `SmartAlertsTests.swift` and `ControlsTests.swift`.
  A session ID change reads only matching plugin records. `tests/main/plugins/records.test.ts`.
  Related work indexes only contributions from the existing completed-turn check.
  Count requests in `tests/main/housekeeper-jobs.test.ts`, indexed writes, replay, bounded problem
  suggestions and per-group overflow in `tests/main/store/workTopics.test.ts`, bounded candidates and zero transcript reads
  in `tests/main/sessionTools/relatedWork.test.ts`, and on-demand topic reads in
  `tests/renderer/WorkTopics.test.tsx`.
  “Reuses one search view” in `tests/main/mobile/explore.test.ts` counts membership transfers and requests through sparse batches.
  “Renders only requested conversation images” in `tests/main/mobile/home.test.ts` counts file reads and
  render requests across polling, History, rejected requests and loss of access. `checkConversationImages`
  in `tests/main/mobile/ReceiptTests.swift` counts downloads for uploads, cached sizes and late responses.
  “Reuses clipped messages” in `tests/main/mobile/home.test.ts` and the large approval check in `tests/main/mobile/controls.test.ts`
  count payload reads, conversions and result checks. The Search recovery checks in `tests/main/mobile/ReceiptTests.swift`
  count replacement reads and verify the retry limit.
  “Removes a withheld reply” in `tests/main/mobile/controls.test.ts` counts zero message decodes when cancellation follows a cached reply.
- **Capability discovery is local.** Only a changed version adds guidance on an eligible delivery.
  Count impact reads only on Save draft in `tests/renderer/ManagedAgents.test.tsx`.
  Count at most 24 candidate checks per source page in `tests/main/sessionTools/managedPlans.test.ts`
  and `tests/main/store/automationSources.test.ts`. “lists each workflow decision as a source in its own project”
  in the first checks that workflow sources read saved workflows only, through the index on the live workflows’ project folder and at the same cost beside 40 workflows of other projects, with no run history, delivery or provider start. “Seeks by project before resolving Task and Shift owners”
  checks indexed reads across projects and history, including later pages. The active source index
  backfills open work once, then updates with its owner in the same transaction. “Resolves run changes
  by linked source keys without scanning open tasks” checks both write paths in the same suite. Count repeated intent lookups without provider
  calls in `tests/main/sessionTools/capabilities.test.ts`. Check keyed reads, unchanged messages and recovery in `tests/main/sessionTools/capabilityUpdates.test.ts`.
  “Lists the last launch read before any read” in `tests/main/sites/saved.test.ts` counts zero provider
  starts for restored collection hints. Count local lookups, skill reads, provider starts and plugin reads in `tests/main/sessionTools/capabilities.test.ts`,
  `tests/main/skills/catalog.test.ts`, `tests/main/sites/mcp/reader.test.ts` and `tests/main/plugins/discovery.test.ts`.
  Count binding changes in `tests/main/sessionTools/capabilityUpdates.test.ts` and `tests/main/sessionTools/server.test.ts`.
  Count installation reads in `tests/main/plugins/install.test.ts`, catalog lookups in `tests/main/plugins/discovery.test.ts`
  and row updates in `tests/renderer/PluginSettings.test.tsx`. The Disable and Remove history cases in
  `tests/renderer/App.test.tsx` check the source keys requested by both subscribers.
  “Reuses the selected provider’s Chrome setting” in `tests/renderer/SettingsPage.test.tsx` counts browser checks.
- **Composer work follows the edit and the destination.** Count Markdown lines, split link search ranges, visible decorations and file
  completions in `tests/renderer/composerMarkdown.test.ts`, `tests/renderer/SessionComposer.test.tsx` and
  `tests/renderer/SlashMenu.test.tsx`. Count task reads and session starts from the Home drawer in
  `tests/renderer/App.test.tsx`. Recheck draft ownership and start acknowledgements in
  `tests/renderer/FolderCheck.test.tsx` and `tests/renderer/ComposerStart.test.tsx`. Preference reads in
  `tests/renderer/useOrbit.test.tsx` follow Settings changes. Folder checks reuse
  unaffected histories (`tests/main/folderMatch.test.ts`). A new provider id patches identified rows
  (`tests/main/rowChanges.test.ts`). Only the watching thread gets first output before the next board batch
  (`tests/main/supervisor.test.ts`, `tests/main/ipc.test.ts`, `tests/renderer/ThreadView.test.tsx`).
  A late native write replaces the preliminary reply once (`tests/main/sessions.test.ts`).
  Verify the external prefix once per ordinary append to detect in-place rewrites before reusing parsed items.
  Count reads of failed turns and recent user prompts in `tests/main/store/runs.test.ts` and
  `tests/main/supervisor.test.ts`, search work in `tests/main/outside/sessionSearch.test.ts`, and appended
  lines in `tests/main/outside/thread/claude.test.ts` and `tests/main/outside/thread/codex.test.ts`.
  iPhone Overview, Templates and repeat ROI access checks skip accounting. Count portfolio and assumption reads in
  `tests/main/mobile/work.test.ts` and `tests/main/mobile/day.test.ts`. Count starts and receipt reads across
  tab changes in `checkTabStarts` in `tests/main/mobile/ReceiptTests.swift`.
  iPhone Start checks the offered destination and validates each payload once. Count checks, reads and sends
  in `tests/main/mobile/home.test.ts`, `tests/main/mobile/controls.test.ts`, `tests/main/mobile/skills.test.ts`,
  `tests/main/mobile/strictSteer.test.ts`, `tests/main/mobile/reconnect.test.ts` and `tests/main/mobile/ReceiptTests.swift`.
- **A process start is counted.** Each one costs most of a second on Chad's Mac (see [Commands](../AGENTS.md#commands)), so work on a timer
  or on every change event shares a start already made or skips it. One alarm covers all pending reminders and idles
  with an empty queue (`tests/main/reminders.test.ts`). Scheduled Slack checks share one reader per slot
  and start no model on quiet checks. `tests/main/git/progress.test.ts`, `tests/main/usage/service.test.ts`,
  `tests/main/managedRuns.test.ts`, `tests/main/managedSlack.test.ts`.
  The iPhone image helper starts only on a requested cache miss, once per rendition. Count render calls
  in “Renders only requested conversation images” in `tests/main/mobile/home.test.ts`.
  Worktree replies start no Git process for an unchanged checkout. Concurrent replies share one checkout
  creation. Count both in `tests/main/git/resumeWorktree.test.ts`.
  Provider update checks share in-flight work and daily metadata, skip hidden providers and reuse versions
  for unchanged files. Count reads and visible checks in `tests/main/cliUpdates.test.ts` and
  `tests/renderer/CliUpdateNotice.test.tsx`.
  Check that Copilot reloads revalidate changed approvals and skip unchanged logs in
  `tests/main/providers/copilot.adapter.test.ts`. Empty listings skip the native session query in `tests/main/outside/watcher.test.ts`.
  Copilot quota checks join concurrent reads and defer hidden turn refreshes (`tests/main/usage/service.test.ts`).
  Native session and terminal closure requeue only their own journal (`tests/main/providers/copilot.adapter.test.ts`).
  Open threads pick up late accounting and defer it while hidden (`tests/main/sessions.test.ts`,
  `tests/main/outside/watcher.test.ts`). The journal verifies its prefix before resuming and replaces rewritten totals (`tests/main/cost/scan.test.ts`).
  Count verified byte ranges while Copilot journals grow and check recovery after quiet, replacement and restart
  in `tests/main/cost/scan.test.ts`.
  Copilot reuses its live model and command lists without starting another CLI or injecting skills. Count changes and reads in
  `tests/main/models/service.test.ts` and `tests/main/skills/catalog.test.ts`.
  “Pauses only the affected schedule” in `tests/main/managedRuns.test.ts` counts Slack reads and provider calls after denial.
  The 51-notice check in `tests/main/notices.test.ts` verifies one navigation per click, including restored notifications.
  “Delivers one phone reply” in `tests/main/mobile/controls.test.ts` counts one Claude process and one native model request across a live switch.
- **A test of these rules counts, it never times.** Renders, reads, requests, queries and process starts are the
  same under any load; a wall-clock assertion fails on this machine for reasons that are not the code's.

A feature that listens to change events, lists sessions or does work on a timer ships with a counting test of its
own, named under its rule above. To see what a branch costs on a large board, run `node --run bench:board` (20,000
generated runs; `ORBIT_BENCH_RUNS` sets the size) for the main process, and
`ORBIT_FIXTURES=1 pnpm build && node scripts/bench-interactions.mjs --busy-home` for the window.
See [renderer startup measurements](renderer-startup.md) before splitting secondary screens.
