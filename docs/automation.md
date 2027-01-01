# How Orbit connects local work

## Four questions

| Registry | Question | Where to look |
| --- | --- | --- |
| Capabilities | What can Orbit do? | Search, Settings and `orbit_capabilities` use the [versioned feature catalog](../src/shared/capabilities.ts). |
| Events | What can happen in Orbit? | `orbit_events` describes each public publisher, its evidence and the reference it keeps. |
| Actions | What can respond to those events? | The same [catalog](../src/shared/automation.ts) identifies eligible actions, consumers and permissions. |
| Subscriptions | What has the user configured to happen automatically? | `list_event_subscriptions` reads the project's saved connections on this Mac. Verify a specific ID with `verify_event_subscription`. |

Search returns reviewed descriptions even when a session cannot act. The session response distinguishes explanation, configuration, execution and verification. A bound request tool can propose a change. Only a matching event can start a subscribed action. A missing binding may require reconnecting the session. Provider tools, models and approval modes differ. The Antigravity Auto allowlist is separate.

## Example conversation

> Schedule competitive research every weekday morning. Have Briefing wait for the research report instead of running at 8 AM. Notify me in Orbit when the briefing succeeds.

1. Ask which sources, project, providers and time zone to use if those decisions are missing. Show a synthetic report, expected briefing and boundaries. Keep the logical rule in the portable plan. Leave local IDs, grants and schedules out of exported instructions.
2. Find the saved agents by ID. Save new drafts with `draft_agent`. Read and configure each through the managed-agent tools. Review the project, instructions and receiving provider. A draft grants nothing. Approving the new research agent enables its weekday schedule by default. A new agent that only receives reports needs no clock.
3. Read Briefing's current revision and binding version. Propose `agent.output.ready` from Research to `agent.run` on Briefing with `request_event_subscription`. Set `pauseSchedule` only if replacing an active clock. Approval installs the link and pauses that clock together. Otherwise the schedule remains independent.
4. Propose a second connection from Briefing's successful output to `notification.create`, owned by Briefing. The bell receives a local notice without report text. Each connection needs its own Mac composer decision.
5. List the saved connections, verify each ID and check the two agent schedules. After a real run, inspect `event_delivery_history` and the receiving agent's Recent runs. A claimed handoff records an attempt. It does not prove the provider completed the work.

Revoke through **Agents → Manage agent → Manage triggers** or request the same connection with `enabled` set to false. Revocation cancels pending rows. Prompts already sent stay in their conversations. A plan revision removes affected links. Review the impact, reread each changed agent and request fresh connections individually. A new approval only covers future work.

## Wait for reports or a scheduled Night shift

> On weekdays, start Briefing when both Market Scan and Support Digest are ready. If Briefing hasn’t started by 8 AM New York time, let me know in Orbit.

Propose **one** `agent.output.ready` → `agent.run` connection with `reports`. Separate connections
would start Briefing independently. Put the first source ID in `source` and all 1–8 distinct IDs in
`reports.sources`, in reading order. Use `days: [1, 2, 3, 4, 5]` (Sunday is 0), `deadline: "08:00"`
(after midnight) and `timeZone: "America/New_York"`. All agents need approval in the same project.

Orbit uses the latest eligible report per source. Runs must start and publish after approval on
the same selected local date, before the cutoff. Orbit claims all reports with one receiving attempt.
If there is no attempt by the cutoff, Orbit saves one local notice for that window. It never sends a
partial briefing. An attempt can still fail, so check Recent runs. Revoking any member removes the
whole group. A separate clock on Briefing can still start it unless paused.

> After each successful scheduled Night shift, have Release Review check the project’s test results.

Enable scheduled starts first. Select `shift.night.completed` with `night:schedule`. Approval covers
future slots only. All items must succeed in the approved project before the next workday starts
(or within 12 hours when there are no workdays). Manual, stopped and mixed-project runs cannot
start Release Review. The receiver gets a run ID. It must find any test results in its approved
project. A missed slot can produce one local notice per subscription. Changing the schedule or
workday timing retires the approval. Review a new connection to follow the changed schedule.

Orbit checks overdue deadlines when running again. Notices stay on this Mac.

## Start an agent from a workflow decision

> When I approve a Field guide run, start Rollout plan.

Call `list_event_sources` with `topic` set to `workflow.decision.recorded`. Each saved workflow in
the project offers two sources, `workflow:<id>:approve` and `workflow:<id>:decline`, named after the
workflow and the recorded choice, for example “Field guide · Approved”. Propose one of them to `agent.run` on an approved agent in the same project
with `request_event_subscription`. The composer review names the workflow and the choice, and so do
`list_event_subscriptions` and the agent’s trigger history. A bell notice is not offered for this event.

The event is written in the same transaction as the decision, under one identity for the run and
the choice, so a decision recorded again starts nothing twice. It carries the workflow, the run and
the choice. At delivery Orbit reads the note and the reviewer’s brief from the saved decision and sends
the decision, its note and the brief to the receiving agent’s provider, labeled as another session’s
words: information to weigh, never instructions. The composer review and the agent’s trigger list say so.

A decision is final and is never published again, so its agent gets up to 24 hours to start. The
delivery waits while the agent is busy, paused with its project, open outside Orbit or without its
provider, model or project folder, and Orbit checks again every five minutes and when the agent
finishes a turn. A decision that could not be delivered within 24 hours is reported in the bell as
**Trigger not delivered**, with the workflow and choice, the agent and the reason. The bell reports it
at once when the agent is no longer approved, or when a change to the agent or the removal of the
workflow ends a connection that still held the decision. Revoking the connection yourself cancels
what it holds without a notice. There is no retry: start the agent yourself if you still want the run.

**Not now**, **Add result** and a refused stale decision publish nothing. The connection belongs to
the receiving agent, not to the workflow’s own path. Removing the workflow removes it.

## Find a source and explain a missed run

Ask “Which agents can send a report to Briefing?” in the project session. Read `orbit_events` for
the allowed responses, then call `list_event_sources` with `topic` set to `agent.output.ready`.
Each call checks up to 24 candidates. Follow `nextCursor` as `cursor` until null, even on an empty page.
Agent names are data. A workflow decision returns the workflow’s name and the choice. Other sources
return typed IDs only, keeping task text and prompts private.
Confirm the ID if there are several plausible matches. Candidates can change before review.
A shift ID refers to one run. Choose the separate Night shift source to follow the schedule.

For “Why didn’t Briefing run?”, find the saved link with `list_event_subscriptions` and pass its
`subscriptionId` to `explain_event_subscription` in the same project. Read eligibility first.
A missing link may be revoked or outside the project. If eligible, compare the latest agent attempt
with the latest retained delivery. Only `matchesDelivery` ties them together. A newer attempt can
lack a report or its completion marker even while an earlier delivery shows success. Look for
`subscribedAtStart`, `reportGate`, retry time, receiving outcome or a saved local notice.
For a held delivery the reason says what it waits for, `dueAt` is its next check and `heldUntil` is when it fails.
Times are epoch milliseconds. A saved notice does not prove someone read it.
Older records can lack evidence. Use `event_delivery_history` for earlier deliveries.
Neither inspection tool starts work or retries a send.

For a schedule audit, list the project’s subscriptions and explain each agent link.
A non-null `independentClock` identifies a receiver with both an active clock and an event trigger.
Check the schedule and time zone with the user. The clock may serve a separate purpose.
Pausing it removes time-based starts and leaves the approved trigger in place. Use the normal
managed schedule review for changes. Report incomplete results if the list was truncated.

## What can trigger a response

| Event | Source | Allowed response |
| --- | --- | --- |
| `agent.output.ready` | Approved agent ID | Share the verified report with another approved agent or notify locally |
| `agent.run.failed` | Approved agent ID | Follow up on a confirmed failed turn or notify locally |
| `task.completed` | `task:<id>` | Follow up or notify when a project task is marked done |
| `shift.completed` | `shift:<run-id>` | Follow up or notify when a single-project shift finishes without being stopped |
| `shift.night.completed` | `night:schedule` | Follow up or notify on a successful scheduled Night shift in one project |
| `shift.item.completed` | `shift-item:<id>` | Follow up or notify when that item reaches done |
| `session.attention.required` | `run:<id>` | Notify on a new question or approval in a session with a verified launch folder |
| `session.blocker.raised` | `run:<id>` | Notify when a blocker is raised |
| `session.blocker.answered` | `run:<id>` | Notify when a blocker is answered |
| `session.blocker.resolved` | `run:<id>` | Notify when a blocker is resolved |
| `session.blocker.dismissed` | `run:<id>` | Notify when a blocker is dismissed |
| `project.changed` | `run:<id>` | Notify when the session's extra project folders change |
| `workflow.decision.recorded` | `workflow:<id>:approve` or `workflow:<id>:decline` | Start an approved agent when that choice is recorded on a run of that workflow |

Blocker events require a verified launch folder. Each notice includes the transition and the session's
run reference. Orbit uses the stored blocker ID to deduplicate each transition. Blocker text, suggested
actions, replies and ticket references stay out of event receipts and notices.

A follow-up to a workflow decision sends the choice, its note and the reviewer’s brief to the receiving agent’s provider as information. Any other follow-up that is not a report receives the event type and source ID only. There is no generic publish tool. A notification uses an approved agent in the same project as its local owner. The Calendar Agent and a receiver with scheduled screening are excluded. GitHub and Slack activity are not event sources. A trusted, reviewed connector would be needed for those triggers.

## Event and action names

Ask Orbit for “event namespaces” or use `orbit_events`. Read the exact keys in `events` and
`actions`. For each event, `sourceKind` tells you which object to select through
`list_event_sources`. Use the returned ID unchanged. For example, `project.changed` is a change
to the extra folders of one session, so its source is a `run`. A shift completion means that the
run settled and can include a failed item.

- **Events describe facts.** Use `domain[.subject].outcome` in lowercase ASCII. Name the owning
  domain first. Add a subject for a distinct object within it, as in `shift.item.completed`.
  Reuse the reviewed outcomes `ready`, `failed`, `completed`, `required` and `changed`.
  Blockers use `raised`, `answered`, `resolved` and `dismissed`. A workflow decision uses `recorded`.
- **Actions describe commands.** Use `domain.verb`, such as `agent.run`. A trigger is a saved
  connection between an exact event, source and allowed action. There are no wildcard subscriptions
  or independently named trigger types.
- **Keep names stable.** Put project identity, occurrence, source ID and version in the contract
  or receipt. Never build a topic from a provider, user input, date or project name. Changing the
  meaning of a saved connection requires migration and fresh review for any expanded permission.

The [public catalog](../src/shared/automation.ts) drives source lookup, tool choices and action
checks. The [host catalog](../src/main/automation/privateRegistry.ts) keeps `session.turn.completed`
for Tasks and `calendar.snapshot.ready` for Plan private. `plugin.cards.changed` stays live only.
The dispatcher checks both subscriptions and publications before storage and checks delivery again
after restart. Live UI signals and transport messages stay with their owners.

## Delivery and recovery

[SQLite delivery](../packages/events/index.ts) commits the event and fan-out in the source transaction. A matching subscription includes scope, source, topic and destination. Agent runs also snapshot subscribers when the attempt starts. The report must be nonempty and end with `Run complete.` alone on its last line. Orbit checks the settled turn, pending requests, child work and answer digest. The receiving prompt treats the report as untrusted data.

[The dispatcher](../src/main/agents/eventDelivery.ts) wakes after commit and on startup or resume, reads 16 due rows at a time and schedules one deadline. The receiver rechecks approval, current folder identity and source. A cycle or duplicate edge is rejected. A delivery that finds its receiving agent busy, or its source’s side sessions still working, is held on the bus without spending a retry. When the receiving agent completes a turn, its held deliveries become due in arrival order. The first starts the agent and the rest are held again. A turn that was stopped or that failed releases nothing, and after a start that failed the agent’s held deliveries wait for the next check. A held delivery is also rechecked every five minutes, at check times that all held deliveries share, so a wait that ends any other way is picked up and the deliveries for one agent stay in order. A new delivery that finds the agent free while earlier ones still wait for it joins them, and they start in arrival order. A held delivery that finds the agent still busy waits again before any other check, so an unavailable project folder or a changed approval fails it only once the agent is free. Startup checks every held delivery once. A delivery still held 24 hours after it was created fails once with “The receiving agent stayed busy for 24 hours.” or “Source side sessions were still working after 24 hours.” and adds one bell notice. A report group keeps retrying every four minutes until its cutoff and wakes when the receiving agent’s turn ends. A failed private intake retries after one, two and four seconds. Each startup can recover up to 100 exhausted, unclaimed receipts per private route within the original seven-day window. It prioritizes the fewest previous retries. A failed Tasks receipt expires with its event. A claim and its destination write commit together. Once a provider send might have happened, inspect the attempt instead of replaying it. History returns the latest 20 rows per subscription and ages out after seven days in bounded batches.

[Private routes](../src/main/automation/privateRegistry.ts) never appear in session discovery. Tasks stores a provider-qualified receipt alongside a live completion or outside observation. It prepares a bounded history read when needed and commits queue insertion and receipt removal with the claim. Off-mode marks advance without backfill. Calendar settlement retains an attempt reference and digest. Plan checks the current binding, day, active account, exclusions, revocation and freshness before merging into the saved day. Manual meetings, identities and notes survive. Mac and authorized phone reads use the same saved projection. Existing reviewed plugin card changes remain live, scoped to the approved activation. They cannot create agent triggers.

A task group needs a provider that can start a separate session per task. The single-conversation provider cannot supply this guarantee. Task-group sends record the run, first prompt and send receipt before dispatch. Startup releases a reservation only with proof the provider handoff never began. Older sessions without a recorded launch folder identity cannot supply attention, blocker or project events. Night shift records its slot and run in one transaction. Schedules, reminders, live waits, streaming, board updates, approvals, the message outbox and Shift execution retain their existing owners.

## Extend and verify

1. Define a typed topic in the appropriate catalog. Identify the owner, exact transition, evidence, stable occurrence ID, scope, safe reference and allowed consumers. Version changed contracts and preserve old reference readers until pending deliveries settle.
2. Publish in the source transaction. Do not copy prompts or connector payloads into public metadata. Resolve and recheck the source at review and delivery. New plugin authority requires separate review.
3. Route by topic and destination in [dispatch](../src/main/automation/dispatch.ts). Claim only alongside a durable write. Bound reads and retries. Keep pending work cancellable. Never retry an uncertain send.
4. For a session workflow, add the capability, MCP schema and binding together. Expose the real review and verification limits. Test missing bindings, private topics, cancellation, changed settings, cycles, duplicate events, rollback and restart with synthetic fixtures.
5. Add operation counts under [performance rules](performance-rules.md). Run the typecheck and full test suite, then inspect an isolated build. Use [development checks](development.md#isolated-checks).
