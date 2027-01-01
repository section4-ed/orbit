import {
  ATTENTION_TOOL, CAPABILITIES_TOOL, COST_TOOL, DRAFT_TOOL, FIND_RELATED_WORK_TOOL, LAUNCHES_TOOL, LIST_TOOL, MANAGED_TOOLS,
  NATIVE_PROJECT_TOOL, NOTIFY_TOOL, PARENT_TOOL, PLAN_TOOL, PREFERENCES_TOOL, PROJECT_APPROVAL_TOOL, READ_TOOL, REMINDER_TOOL, SEND_TOOL, START_TOOL, TRACKER_POLICY_TOOL,
  UPDATE_CHECK_TOOL, UPDATE_RESTART_TOOL, UPDATE_STATUS_TOOL, WAIT_TOOL,
} from './sessionToolNames'
import { TICKET_COST_GUIDANCE } from './trackerPermissions'
import { isHookProvider } from './approvalHook'
import { EVENT_ACTIONS, publicTopic, EVENT_TOOLS } from './automation'
import { isChromeProvider } from './chrome'
import { PROVIDER_TRAITS } from './providerTraits'
import type { Provider } from './types'
import { feature, type Approval, type Capability } from './capabilityDefinition'
import { linearCapabilities } from './linearCapabilities'
import { desktopCapabilities } from './desktopCapabilities'

export type { Capability, CapabilityDestination } from './capabilityDefinition'

const tool = 'Orbit tool'
const running = 'An active Orbit session with the tool listed.'
const agent = 'Choose a local project folder and a model in Agents.'
const tracker = 'Check ticket permissions and the current destination first.'
const refusal = 'A provider refusal stops the operation. Never change accounts or retry elsewhere.'

export { EVENT_TOOLS } from './automation'

export const MANAGED_TRIGGER_EXAMPLES = [
  'Have the briefing wait for the research report',
  'When my research finishes start my morning briefing',
  'Replace the 8 AM schedule with a dependency on research',
] as const

/** Only reviewed public metadata. Never interpolate provider, plugin, account or session text here. */
export const CAPABILITIES = [
  feature('managed-history', 'Orbit', 'Compare previous reports', 'last check prior reports history continuity baseline briefing recurring results', 'agents',
    'Compare with the last completed check in this managed conversation.', 'Use the same managed conversation and comparable evidence.',
    'A first or detached run may have no baseline. Check again after changing folder or model. Say when evidence is missing.', 'scope', ['managed-schedule', READ_TOOL, 'managed-triggers'], 2),
  feature('managed-triggers', 'Orbit', 'Run after another agent',
    'agent trigger|agent dependency|dependent agent|schedule dependency|agent output ready|report group|wait for both reports|scheduled Night shift follow-up|after a workflow decision|when I approve a workflow|when I decline a workflow|after I approve a workflow|after I decline a workflow|workflow is approved|workflow is declined', 'agents',
    'Start an agent after a successful report, a group of same-day reports, a scheduled Night shift or an Approve or Decline recorded on a workflow run.',
    `In Agents, open Manage triggers on the receiving agent. In a session, use ${EVENT_TOOLS.request} if listed and review the proposal in the composer. Agents need approved plans in the same project. For several reports, propose one group with a deadline and a local missed notice.`,
    'A report’s final answer, or a workflow decision with its note and the reviewer’s brief, goes to the receiving provider. Existing schedules run independently unless you review and pause them.',
    'review', [EVENT_TOOLS.catalog, EVENT_TOOLS.request, EVENT_TOOLS.verify, 'managed-schedule', 'managed-history', EVENT_TOOLS.list, EVENT_TOOLS.history, EVENT_TOOLS.sources, EVENT_TOOLS.explain], 5),
  feature('managed-schedule', 'Orbit', 'Schedule recurring checks', 'weekly checks daily routine weekday morning briefing repeat scheduled reports automation', 'agents',
    'Use a local Orbit Managed schedule and its conversation for recurring work.', agent,
    'Review the schedule before enabling it. Orbit must be running on this Mac.', 'review', ['managed-triggers', PLAN_TOOL, 'managed-history', REMINDER_TOOL], 2),
  feature(REMINDER_TOOL, tool, 'Set a one-time reminder', 'remind me later tomorrow reschedule task alert follow up reminders', 'tasks',
    'List pending reminders and reuse a related task before setting a local reminder.', running,
    'Confirm the saved local time and zone. For recurring work use an agent.', 'scope', ['managed-schedule', NOTIFY_TOOL]),
  feature(ATTENTION_TOOL, tool, 'Flag a blocker in Needs you', 'escalate blocked session request attention needs you human action decision unblock', 'general',
    'Keep a blocker and required action visible in Needs you while other work continues.', 'Use this session or a direct side session by exact Orbit link.',
    'Only the user can reply, resolve or dismiss on Mac. No automatic approval or ticket changes.', 'scope', ['blocker-response', READ_TOOL, NOTIFY_TOOL, LIST_TOOL], 2),
  feature(NOTIFY_TOOL, tool, 'Send a notification', 'notify ping alert desktop tell me when done notifications', 'general',
    'Notify the user when requested or when background work finishes or needs attention.', 'Allow notifications for Orbit on this Mac.',
    'Delivery depends on system settings. This does not send an external message.', 'scope', [REMINDER_TOOL]),
  feature(READ_TOOL, tool, 'Read a previous session', 'conversation transcript latest answer past sessions chat history', 'export',
    'Read a reply, transcript range or recent blocker outcomes by session link or title.', 'Use a session on this card or in scope, or one the user explicitly names this turn.',
    'A title match alone cannot expand access.', 'scope', ['managed-history', LIST_TOOL, ATTENTION_TOOL], 3),
  feature(FIND_RELATED_WORK_TOOL, tool, 'Find related work', 'find past work|reuse prior work|search linked outcomes|find related contributions', 'plan',
    'Find linked contributions by outcome and return local session links with brief reasons.', 'Use an active Orbit session with a verified launch folder.',
    'Only eligible sessions on the same provider in the exact launch folder can appear. Delegated workers cannot use this lookup.', 'scope', ['linked-work', READ_TOOL]),
  feature(START_TOOL, tool, 'Delegate a task', 'delegate parallel start worker side session independent review', 'delegation',
    'Start a worker with its own instructions and an optional assignment identifier.', 'Use an eligible provider, model and folder. Declare required commands and exact capability IDs. Assign one writer per change.',
    'Delegation limits and project permissions apply. Browser sign-in must be verified separately.', 'scope', [LAUNCHES_TOOL, LIST_TOOL, 'browser'], 3),
  feature(PARENT_TOOL, tool, 'Send work to a new independent parent session', 'start top level standalone lead card handoff separate conversation transfer', 'delegation',
    'Hand one task or a batch of tasks to separate cards, even from a child or delegated worker.',
    'Ask directly or retry the preceding request on Mac or a paired iPhone with Home access, outside a Shift.',
    'Each task needs direct user authorization. Only its handoff prompt transfers. Retry confirmed failed items by receipt ID.', 'scope', [LAUNCHES_TOOL, START_TOOL, SEND_TOOL], 6),
  feature(LAUNCHES_TOOL, tool, 'Check session launch receipts', 'launch status|launch receipt|launch progress|uncertain launch|failed start|verify delivery', 'delegation',
    'Read launch and delivery outcomes for this session.', 'Check the receipt before retrying an uncertain launch or send.',
    'Access is limited to this session’s receipts. A receipt records the launch or delivery outcome, not task completion.', 'scope', [PARENT_TOOL, START_TOOL, SEND_TOOL]),
  feature(LIST_TOOL, tool, 'List side sessions', 'children workers progress delegation', 'delegation',
    `See child status and reply previews. Use ${WAIT_TOOL} for the current turn.`, running, 'Only related sessions are listed.', 'scope', [WAIT_TOOL, READ_TOOL], 2),
  feature(SEND_TOOL, tool, 'Continue a session', 'handoff follow up message worker steer', 'delegation',
    'Send a follow-up to a permitted session.', 'Use a related session or a target the user explicitly named.',
    'Check receipts for uncertain delivery before retrying.', 'scope', [LAUNCHES_TOOL, WAIT_TOOL, READ_TOOL], 2),
  feature(WAIT_TOOL, tool, 'Wait for a session', 'wait worker reply finish result', 'delegation',
    'Collect the reply when an assigned turn ends.', running, 'A long wait may return while the worker is still running.', 'scope', [LIST_TOOL]),
  feature(COST_TOOL, tool, 'Check session usage', 'cost spending tokens estimate Copilot credits', 'general',
    'Inspect session cost estimates or reported Copilot tokens and credits.', running, `Usage may be partial. ${TICKET_COST_GUIDANCE}`, 'scope', [TRACKER_POLICY_TOOL], 3),
  feature(PLAN_TOOL, tool, 'Draft a managed agent', 'create assistant migrate interview template agent builder structured plan examples success criteria', 'agents',
    'Save a structured plan for review with sources, steps, rules, examples, output, boundaries and success criteria, or start one from a built-in template key.', running,
    'A draft does not grant access, schedule work or run the job.', 'scope', ['managed-schedule', 'managed-history', 'agent-templates'], 3),
  feature(DRAFT_TOOL, tool, 'Draft a pull request reviewer', 'github pull request pr review', 'agents',
    'Prepare a private read-only reviewer for newly opened pull requests.', 'Review repository scope and access.',
    'No subscription starts from the draft.', 'review', [PLAN_TOOL]),
  feature(MANAGED_TOOLS.list, tool, 'Find managed agents', 'list agents drafts existing automation', 'agents',
    'Find agents before editing or configuring them. Matching names include a plan preview.', 'Choose the intended project.', 'Results depend on project scope.', 'scope', [MANAGED_TOOLS.read], 2),
  feature(MANAGED_TOOLS.read, tool, 'Inspect agent instructions', 'read existing draft agent settings structured plan sections', 'agents',
    'Read the selected managed agent’s structured sections, additional instructions, setup and recent attempts, with the saved error of each failed attempt.', 'Use its current ID and revision in the intended project.',
    'A saved definition does not establish that it can run. Saved errors are masked and shortened.', 'scope', [MANAGED_TOOLS.verify, 'managed-failure'], 3),
  feature(MANAGED_TOOLS.verify, tool, 'Verify agent setup', 'verify active enabled local schedule status', 'agents',
    'Check saved state, automatic completion and local setup after a change, with the saved error of each recent failed attempt.', 'Use the current draft revision.', 'A configured schedule cannot prove delivery.', 'scope', ['managed-history', 'managed-failure'], 2),
  feature(MANAGED_TOOLS.request, tool, 'Change a managed agent', 'edit revise plan sections migrate configure run enable pause move schedule cancelled expired request again', 'agents',
    'Propose or apply the requested change to the selected agent. Revise just the selected plan sections. Turn automatic completion of successful runs on or off.', 'Read the current revision and confirm project scope. A new agent’s schedule defaults to on when approved. For a cancelled or expired request, choose Request again in the original conversation.',
    'An explicit fix in the approved agent’s current session can revise its plan directly. Other revisions, interviews and investigations require composer review. Investigations preserve timing by default. Retries and connection changes require the review button. Otherwise a direct request can authorize the change. Wait for the outcome and verify the result.', 'review', [MANAGED_TOOLS.verify, 'managed-schedule', 'managed-auto-done'], 7),
  feature(MANAGED_TOOLS.repair, tool, 'Repair an agent’s project folder', 'restore missing changed folder reapprove investigation', 'agents',
    'Propose a trusted folder and optionally resume the saved schedule.', 'Start Investigate on a failure with an unverified project.',
    'Only the affected agent is eligible. Requires composer approval and never retries the failed run.', 'review', ['managed-failure', MANAGED_TOOLS.verify]),
  feature(EVENT_TOOLS.catalog, tool, 'Discover local events and actions', 'event|event namespace|event namespaces|event topics|event actions|action registry|automation catalog|event catalog|local events|local actions', 'agents',
    'Read the approved local events and their supported actions, including starting a managed agent and creating an Orbit notification.', running,
    'Catalog entries describe supported automation. Subscription setup, eligibility and delivery require separate checks. Sources are local to Orbit.',
    'none', ['managed-triggers', EVENT_TOOLS.list, EVENT_TOOLS.request, EVENT_TOOLS.verify], 2),
  feature(EVENT_TOOLS.sources, tool, 'Find local event sources', 'event sources|eligible sources|trigger sources|what can trigger', 'agents',
    'Find available sources for a public topic in this session’s project.', running,
    'Check each page. A candidate still needs review before activation.',
    'scope', ['managed-triggers', EVENT_TOOLS.catalog, EVENT_TOOLS.request]),
  feature(EVENT_TOOLS.explain, tool, 'Explain an automation outcome', 'why did my automation fail|explain subscription|diagnose trigger|overlapping schedules|redundant schedules|duplicate schedules|missed handoff', 'agents',
    'Compare source, delivery and receiving evidence for a saved link in this project.', running,
    'An earlier delivery may belong to a different attempt. Missing evidence remains unknown.',
    'scope', ['managed-triggers', EVENT_TOOLS.list, EVENT_TOOLS.history]),
  feature(EVENT_TOOLS.list, tool, 'List event subscriptions', 'event subscriptions|list subscriptions|show subscriptions|existing triggers|configured triggers|active subscriptions|find subscriptions', 'agents',
    'List existing event subscriptions within the caller’s managed-agent scope.', running,
    'A saved subscription provides configuration evidence. Check its current setup and delivery separately.',
    'scope', ['managed-triggers', EVENT_TOOLS.catalog, EVENT_TOOLS.verify, EVENT_TOOLS.history]),
  feature(EVENT_TOOLS.request, tool, 'Request an event subscription', 'subscribe|subscribe to events|new event subscription|set up a trigger|create subscription|configure trigger|change subscription|remove subscription|replace schedule|wait for all reports|report deadline|recurring night shift|missed run notice', 'agents',
    'Propose a local subscription for review in the requesting conversation’s composer. A report group or recurring Night shift can include a missed deadline notice.',
    'Use the listed request tool with an eligible source and action in the same verified project. Review the exact change, including any requested schedule pause, in the composer.',
    'The request only proposes the change. The user applies it in Orbit.',
    'review', ['managed-triggers', EVENT_TOOLS.catalog, EVENT_TOOLS.list, EVENT_TOOLS.verify], 2),
  feature(EVENT_TOOLS.verify, tool, 'Verify an event subscription', 'verify subscription|check subscription|confirm trigger|check trigger|verify dependency|trigger status', 'agents',
    'Check saved local setup and current eligibility for a subscription in the caller’s managed-agent scope.', running,
    'Use recorded delivery history for evidence of an actual delivery.',
    'scope', ['managed-triggers', EVENT_TOOLS.list, EVENT_TOOLS.history, EVENT_TOOLS.request]),
  feature(EVENT_TOOLS.history, tool, 'Read event delivery history', 'delivery history|trigger history|handoff history|event delivery status|recent deliveries|did the trigger fire', 'agents',
    'Read recorded outcomes for eligible local event deliveries.', running,
    'History covers recorded local attempts. Verify the subscription separately to check current setup.',
    'scope', ['managed-triggers', EVENT_TOOLS.verify, EVENT_TOOLS.list, 'managed-failure']),
  feature(PREFERENCES_TOOL, tool, 'How Orbit works', 'configure change settings preferences onboarding defaults behavior automatically close tickets delegation notifications schedule', 'behavior',
    'Describe your preferences in a session and review the changes on this Mac.', 'Ask in the Mac composer in a top-level session or open Settings → How Orbit works.',
    'Requires confirmation on this Mac. Automatic ticket management allows all six actions, including sharing conversation content and deleting tickets, and covers assigned Linear projects.', 'review', ['delegation-settings', 'task-preferences', 'shift-schedule', TRACKER_POLICY_TOOL], 3),
  feature(TRACKER_POLICY_TOOL, tool, 'Check tracker permissions', 'tracker restrictions destination policy ticket Linear project matching', 'behavior',
    'Read ticket handling and completion preferences and restrictions before working with a tracker, including guidance on managing assigned Linear projects, separately authorized creation, matching existing projects, ticket costs and optional Linear issue estimates. Check specific Linear issues after a scoped refusal and verify earlier Codex bulk decisions.',
    running, refusal, 'none', [PROJECT_APPROVAL_TOOL, PREFERENCES_TOOL, 'connector.linear.create_project'], 14),
  feature(PROJECT_APPROVAL_TOOL, tool, 'Review project tracker access', 'routine issues permissions approval', 'behavior',
    'Confirm the project destination in automatic mode or request routine project permissions when needed.', tracker, refusal, 'review', [TRACKER_POLICY_TOOL], 2),
  feature(NATIVE_PROJECT_TOOL, tool, 'Manage an Orbit project', 'create join group conversation session sessions native local project membership organize bind associate', 'thread',
    'Create or join an Orbit project. Browse tickets through the project’s verified Linear connection and start sessions with any local provider.',
    'From a live top-level Mac composer turn, automatically associate the Linear project chosen for this work. First verify the existing project, account and workspace with this session’s provider connector.',
    'Changes apply to the calling session’s project membership or local project link. A Linear URL grants no tracker access or permissions.',
    'none', ['linked-work', 'connectors'], 4),
  feature(UPDATE_STATUS_TOOL, tool, 'Check the installed version', 'running release version update status', 'general',
    'Read the current Orbit update status.', running, 'A staged update needs a restart.', 'none', [UPDATE_CHECK_TOOL]),
  feature(UPDATE_CHECK_TOOL, tool, 'Look for an update', 'check new releases download update', 'general',
    'Request an update check.', 'Use a build with updates enabled.', 'A check needs network access.', 'scope', [UPDATE_STATUS_TOOL]),
  feature(UPDATE_RESTART_TOOL, tool, 'Restart after an update', 'apply staged version restart update', 'general',
    'Request a restart when idle.', 'Use the exact staged version from an active top-level session.',
    'Wait for confirmation and verify the running version after reopening.', 'review', [UPDATE_STATUS_TOOL]),
  feature(CAPABILITIES_TOOL, tool, 'Find Orbit features', 'discover what can orbit do availability alternatives', 'general',
    'Look up a workflow by topic or ID.', running, 'Only use tools in the current list. Reconnect if it is stale. Discovery grants no access.', 'none', [PLAN_TOOL, 'managed-history'], 3),
  feature('recovery', 'Orbit', 'Recover after a restart', 'reconnect resume interrupted delivery retry restore', 'export',
    'Reopen a session and check the last delivery before continuing.', 'Use a recorded Orbit session.',
    'Verify uncertain delivery before resending work.', 'scope', [READ_TOOL]),
  feature('conversation-style', 'Orbit', 'Change the conversation style', 'appearance palette theme transcript layout chat shell timestamps', 'appearance',
    'Use the palette in either navigation layout to choose Chat or Shell and show or hide timestamps.', 'Open Appearance in Orbit on the Mac.',
    'Styles change the transcript across sessions. Shell does not start a terminal. Timestamps default on for messages with recorded times.', 'none', [READ_TOOL, 'session-terminal'], 4),
  feature('context', 'Orbit', 'Carry context into a fork', 'fork branch carry forward context reference notes', 'general',
    'Start a related conversation with context from its parent.', 'Select a session to fork.',
    'Cross-provider notes are partial background data and cannot grant permission.', 'scope', [READ_TOOL]),
  feature('shifts', 'Orbit', 'Run a shift', 'night shift queue away batch scheduled work', 'shift-queue',
    'Run queued work by hand or on a schedule.', 'Open Shifts to review the queue. Choose Start or Start now to run it.', 'Only eligible work can run.', 'review', ['shift-schedule', 'managed-schedule'], 2),
  feature('managed-slack', 'Orbit', 'Screen a Slack channel', 'scheduled slack checks channel monitoring quiet messages', 'agents',
    'Screen new messages in one public channel before starting the managed job.', 'Configure a scheduled Slack check with an authorized Codex connection.',
    'A quiet check skips the job. This does not establish general Slack access.', 'review', ['managed-schedule', 'connectors']),
  feature('linear-projects', 'Orbit plugin', 'Browse linked work in Linear', 'linear projects issues linked work session links attach ticket reviewed context', 'plugins',
    'Browse Linear projects, link Orbit sessions to issues and review issue context before sending.',
    'Review and enable Linear for Orbit in Settings → Plugins, then verify the connection and account in the Linear tab.',
    'For tracker operations, check this session’s provider tools. Review proposed issue context before sending.', 'review', [TRACKER_POLICY_TOOL, 'connectors'], 2),
  feature('skills', 'Local skill', 'Find a local skill', 'slash commands skills workflows', 'providers',
    'Use the slash menu in the target folder to see commands and skills.', 'Check the current provider and working folder.',
    'The live menu may differ from a cached list.', 'scope', ['connectors']),
  feature('connectors', 'Provider', 'Check a provider connector', 'connectors integrations sign in mcp slack email mail meetings drive gmail github notion jira gitlab linear tracker operations issues issue ticket tickets comment', 'providers',
    'Find tools for external services and tracker operations in the current session.',
    'Verify the selected account and scope. Check this session’s provider tools and tool search for the requested operation. Ask orbit_capabilities about a service and operation for hints.',
    'Unverified discovery grants no permission and records no refusal. Use permitted read-only checks. Respect refusals and revocation.', 'review', ['managed-slack', 'linear-projects'], 4),
  feature('sites', 'Orbit', 'Find published sites', 'sites website list collections hosted pages artifacts session sidebar message', 'sites',
    'Open Sites for collections or use Sites & artifacts in the session sidebar to open a page or its source.', 'Verify the source and current account in Sites.',
    'Cached listings can be stale. Changes require live verification.', 'scope', ['connectors'], 2),
  feature('chrome', 'Provider', 'Use Orbit-managed Chrome', 'chrome extension browser control', 'providers',
    'Check the Chrome option for the selected provider.', 'Enable Chrome in Providers and verify browser access.',
    'An enabled setting cannot verify the extension or sign-in.', 'review', ['browser']),
  feature('browser', 'Provider', 'Check browser access', 'browser web login sign in', 'providers',
    'Check browser availability with the chosen provider.', 'Verify browser tools, account and site access before use.',
    'Orbit cannot verify general browser access.', 'review', ['chrome']),
  ...linearCapabilities,
  ...desktopCapabilities,
] as const

export type CapabilityId = typeof CAPABILITIES[number]['id']

/** Computed once per build. This short change detector is never an authorization or identity check. */
export function capabilityVersion(entries: readonly Pick<Capability, 'id' | 'revision'>[]): string {
  let version = 0
  for (const { id, revision } of entries) {
    for (const char of id + ':' + revision + '\n') version = (Math.imul(version, 31) + char.charCodeAt(0)) >>> 0
  }
  return '1.' + version.toString(36)
}
export const CAPABILITY_VERSION = capabilityVersion(CAPABILITIES)

const byId = new Map<string, Capability>(CAPABILITIES.map(entry => [entry.id, entry]))
export const capabilityById = (id: string) => byId.get(id)

const automationCapabilities = new Set<string>(['managed-triggers', ...Object.values(EVENT_TOOLS)])
export const isAutomationCapability = (id: string) => automationCapabilities.has(id)

const words = (text: string) => text.toLowerCase().match(/[a-z0-9]+/g) ?? []
/** One key for a word’s singular and plural. Short words and endings like “access” or “status” stay whole. */
function singular(word: string) {
  if (word.length < 4 || !word.endsWith('s') || /[isu]s$/.test(word)) return word
  if (word.length > 4 && word.endsWith('ies')) return word.slice(0, -3) + 'y'
  return word.slice(0, /(?:ch|sh|ss|x)es$/.test(word) ? -2 : -1)
}
const stopWords = new Set(['the', 'for', 'and', 'can', 'how', 'with', 'from', 'what', 'this'])
const phraseStopWords = new Set([...stopWords, 'have', 'please', 'then'])
const variants = new Map(Object.entries({
  agents: 'agent', events: 'event', actions: 'action', dependencies: 'dependency', schedules: 'schedule',
  subscriptions: 'subscription', triggers: 'trigger', reports: 'report', briefings: 'briefing',
  results: 'result', outputs: 'output', answers: 'answer', tasks: 'task', shifts: 'shift',
  chaining: 'chain', sequencing: 'sequence',
  waits: 'wait', waiting: 'wait', starts: 'start', started: 'start', starting: 'start',
  runs: 'run', running: 'run', fails: 'fail', failed: 'fail', ends: 'end', ended: 'end',
  finishes: 'finish', finished: 'finish', finishing: 'finish',
  complete: 'finish', completes: 'finish', completed: 'finish', completion: 'finish', succeeds: 'finish', succeeded: 'finish',
  subscribes: 'subscribe', subscribing: 'subscribe',
}))
const phraseWords = (tokens: string[]) => tokens.filter(word => word.length >= 3 && !phraseStopWords.has(word))
  .map(word => variants.get(word) ?? word)

const agentWord = /\bagent\b/i
const outputWord = '(?:output|report|result|answer|findings)'
const output = new RegExp(`\\b${outputWord}\\b`, 'i')
const outcome = /\b(?:(?:is|has|are|was|have) )?(done|finish|ready|end|fail)\b/i
const negated = /\b(?:not|never|isnt|arent|wasnt|hasnt|havent|wont|doesnt|didnt)(?: yet)?$/i
const receiver = /\b(?:agent|briefing|digest|newsletter|summary|writer|reviewer)$/i
const label = /^(?:(?:the|my|our) )?(?:[a-z0-9]|[A-Z][\w-]*(?: [A-Z][\w-]*)*)$/
const condition = /\b(?:as soon as|after|when|once|if)\b/i
const start = /\b(?:start|launch|run|prepare|kick off|trigger) (.+)$/i
const notify = /\b(?:notify|alert|ping|tell me|let me know|give me a heads up|send me a notification)\b/i
const reuse = new RegExp(`\\b(?:use|reuse|consume) .*(?:\\bagent (?:final )?${outputWord}\\b|\\b${outputWord} (?:from|of|by) .*\\bagent\\b)`, 'i')

function eventOutcome(clause: string) {
  const state = outcome.exec(clause)
  if (!state) return
  const subject = clause.slice(0, state.index).trim()
  if (subject && !negated.test(subject)) return { subject, failed: state[1].toLowerCase() === 'fail' }
}

function followsCompletion(target: string, source: string) {
  const managedReceiver = receiver.test(target)
  if (!managedReceiver && !label.test(target)) return false
  if (managedReceiver && /^(?:(?:the|my|our) )?(?:research|(?:[\w-]+ ){0,3}report)$/i.test(source)) return true
  const event = eventOutcome(source)
  if (!event || event.failed) return false
  const { subject } = event
  return managedReceiver || agentWord.test(subject) || output.test(subject) || label.test(subject)
}

/** Match a source and action together. Names in the query are never resolved by discovery. */
function automationIntent(query: string): string | undefined {
  const text = (query.replace(/['’]/g, '').match(/[a-z0-9-]+/gi) ?? [])
    .map(word => variants.get(word.toLowerCase()) ?? word).join(' ')
  if (/\b(?:why|what happened)\b/i.test(text) && /\b(?:agent|automation|briefing|trigger|subscription|scheduled run)\b/i.test(text) &&
      /\b(?:(?:not|never|fail to|didnt(?: \w+){0,5}) (?:run|start|fire)|missed (?:a |the |its )?run)\b/i.test(text))
    return EVENT_TOOLS.explain

  if (/\b(?:dont|do not|never) (?:notify|alert|tell|wait|start|launch|run|chain|use|send)\b/i.test(text)) return

  if (/\bwait for (?:(?:both|all|multiple) (?:the )?report\b|(?:[\w-]+ ){1,5}and (?:[\w-]+ ){1,5}(?:until|by)\b)/i.test(text) ||
      /\b(?:after|when) (?:each |every |the )?(?:scheduled|recurring) night shift\b/i.test(text)) return 'managed-triggers'

  const [before, after] = text.split(condition, 2).map(clause => clause.trim())
  if (after) {
    const laterNotice = notify.exec(after)
    const source = notify.test(before) ? after : laterNotice ? after.slice(0, laterNotice.index) : ''
    const event = eventOutcome(source)
    if (event && (agentWord.test(event.subject) || (!event.failed &&
        (receiver.test(event.subject) || /\b(?:report|shift|task)$/i.test(event.subject))))) return EVENT_TOOLS.request

    const firstStart = start.exec(before)
    const laterStart = start.exec(after)
    if ((firstStart && followsCompletion(firstStart[1], after)) ||
        (laterStart && followsCompletion(laterStart[1], after.slice(0, laterStart.index)))) return 'managed-triggers'
  }

  const handoff = /\b(?:feed|pass|pipe|route|send|forward|hand off) (.+?) (?:into|to|as input for) (.+)$/i.exec(text)
  if (handoff && output.test(handoff[1]) && receiver.test(handoff[2])) return 'managed-triggers'
  if (reuse.test(text) || /\b(?:chain|sequence) (?!of\b)(?:\w+ ){0,4}agent\b/i.test(text) ||
      /\b(?:connect|link) (?:the )?(?:two|2|a pair of) (?:managed )?agent\b/i.test(text)) return 'managed-triggers'

  const wait = /\bwait (for|until|till) (.+)$/i.exec(text)
  if (wait) {
    const [, relation, source] = wait
    const event = eventOutcome(source)
    if (relation.toLowerCase() === 'for' && receiver.test(text.slice(0, wait.index).trim()) &&
        /^(?:(?:the|my|our) )?research$/i.test(source)) return 'managed-triggers'
    if ((event && !event.failed && /\breport$/i.test(event.subject)) ||
        (relation.toLowerCase() === 'for' && /\breport(?: from .+)?$/i.test(source))) return 'managed-triggers'
  }

  if (/\brun after (?:an?|another|the) agent\b/i.test(text)) return 'managed-triggers'
}

const index = CAPABILITIES.map(entry => {
  const title = words(entry.title)
  // Automation phrases carry intent. Individual words like “run” and “wait” do not.
  const phrases = isAutomationCapability(entry.id) ? entry.synonyms.split('|').map(phrase => {
    const tokens = phraseWords(words(phrase))
    return { text: ` ${tokens.join(' ')} `, score: 4 * tokens.length + 2, standalone: tokens.length === 1 }
  }) : []
  // A provider name or a noun alone should not fill search results with writes.
  const verb = 'effect' in entry ? title[0] : undefined
  const terms = words(entry.id + ' ' + entry.synonyms)
  return {
    entry, verb, title: new Set(title), titleText: title.join(' '), terms: new Set(terms), phrases,
    // Built once with the catalog. A query only reduces its own words.
    titleForms: new Set(title.map(singular)), termForms: new Set(terms.map(singular)),
  }
})

/** Keep local ranking independent of tool presence. A missing prerequisite is itself useful information. */
export function findCapabilities(topic: string): Capability[] {
  const input = topic.slice(0, 512).trim()
  const query = input.toLowerCase()
  const tokens = words(query)
  const terms = new Set(tokens.filter(word => word.length >= 3 && !stopWords.has(word)))
  if (!terms.size) return []
  const forms = Array.from(terms, word => [word, singular(word)] as const)
  const queryText = tokens.join(' ')
  const phraseText = ` ${phraseWords(tokens).join(' ')} `
  const automation = automationIntent(input)
  const eventCatalogQuery = publicTopic(query) || Object.hasOwn(EVENT_ACTIONS, query)
  // A provider project write is separate from browsing linked work or granting project access.
  const project = terms.has('linear') && (terms.has('project') || terms.has('projects'))
  const tracker = (project || ['issue', 'issues', 'ticket', 'tickets'].some(word => terms.has(word))) &&
    ['create', 'file', 'update', 'close', 'comment', 'complete'].some(word => terms.has(word))
  return index.map(({ entry, verb, title, titleText, terms: aliases, phrases, titleForms, termForms }) => {
    if (entry.id === query || titleText === queryText || (eventCatalogQuery && entry.id === EVENT_TOOLS.catalog))
      return { entry, score: Infinity }
    if (entry.id === automation) return { entry, score: Number.MAX_SAFE_INTEGER }
    if (phrases.length) {
      let score = 0
      for (const { text, standalone, score: weight } of phrases) {
        if (standalone ? phraseText === text : phraseText.includes(text)) score = Math.max(score, weight)
      }
      return { entry, score }
    }
    if (verb && (!terms.has('linear') || !terms.has(verb))) return { entry, score: 0 }
    let score = tracker && entry.id === 'connectors' ? 4 : 0
    for (const [word, form] of forms) {
      if (verb && word === 'linear') continue
      // The typed form ranks first. The other form of a title word still outranks a search term.
      score += title.has(word) ? 3 : titleForms.has(form) ? 2.5 : aliases.has(word) ? 2 : termForms.has(form) ? 1.5 : 0
    }
    return { entry, score }
  }).filter(hit => hit.score > 0).sort((a, b) => b.score - a.score).map(hit => hit.entry)
}

export type Access = 'available' | 'setup' | 'denied' | 'unverified'
export interface Evidence {
  access: Access
  guidance?: string
}
export interface CapabilityScope {
  provider: Provider
  /** Omitted when the caller cannot inspect the current binding, e.g. Settings. */
  exposed?: readonly string[]
  evidence?(id: string): Evidence | undefined
}

/** Session operations only. Bindings establish which checks can be requested, not an agent's eligibility. */
export function automationAvailability({ provider, exposed }: CapabilityScope) {
  const bound = (name: string) => !PROVIDER_TRAITS[provider].local ? false
    : exposed ? exposed.includes(name) : 'unverified' as const
  return {
    explainable: true,
    configurable: bound(EVENT_TOOLS.request),
    executable: false, // An approved local event starts the action. There is no session tool to execute it.
    verifiable: bound(EVENT_TOOLS.verify),
  }
}

export function resolveCapability(entry: Capability, scope: CapabilityScope) {
  const traits = PROVIDER_TRAITS[scope.provider]
  const supported = traits.local && (entry.id !== 'chrome' || isChromeProvider(scope.provider))
    && (entry.id !== 'session-approvals' || isHookProvider(scope.provider))
    && (entry.id !== 'live-mcp-progress' || scope.provider === 'claude' || scope.provider === 'codex')
    && (entry.id !== 'skills' || traits.commands)
  const exposure = entry.owner !== tool ? 'built-in' : !scope.exposed ? 'unknown'
    : scope.exposed.includes(entry.id) ? 'listed' : 'absent'
  const evidence = supported && exposure !== 'absent' ? scope.evidence?.(entry.id) : undefined
  const access: Access = evidence?.access ?? (exposure === 'absent' ? 'setup' : exposure === 'listed' ? 'available' : 'unverified')
  const guidance = !supported ? 'This provider does not support this Orbit feature.'
    : evidence?.guidance ?? (exposure === 'absent' ? 'Check the current tool list. Reconnect the session if the list is stale.'
      : entry.requirements)
  return { supported, exposure, access, approval: entry.approval, guidance }
}
