// Review the subject and outcome vocabulary before adding a topic. Only exact catalog keys are routable.
type EventOutcome = 'ready' | 'failed' | 'completed' | 'required' | 'changed' | 'raised' | 'answered' | 'resolved' | 'dismissed' | 'recorded'
export type EventName<Subject extends string> = `${Subject}.${EventOutcome}`
type PublicSubject = 'agent.output' | 'agent.run' | 'task' | 'shift' | 'shift.item' | 'shift.night' |
  'session.attention' | 'session.blocker' | 'project' | 'workflow.decision'
type SourceKind = 'agent' | 'task' | 'shift' | 'shift-item' | 'night' | 'run' | 'workflow'

/** Public contracts. A topic describes evidence, never permission to emit or consume it. */
export const EVENT_ACTIONS = {
  'agent.run': { consumer: 'Managed agents', permission: 'Approved revision and provider in the same project', durability: 'Claim with attempt before sending' },
  'notification.create': { consumer: 'Orbit bell', permission: 'Local notification only', durability: 'Claim with saved notice' },
} as const satisfies Record<'agent.run' | 'notification.create', unknown>
export type EventAction = keyof typeof EVENT_ACTIONS
const both = ['agent.run', 'notification.create'] as const
const bell = ['notification.create'] as const
const run = ['agent.run'] as const

export const PUBLIC_EVENTS = {
  'agent.output.ready': { sourceKind: 'agent', publisher: 'Managed agents', evidence: 'Successful final report', reference: 'Attempt, message boundary and digest', actions: both },
  'agent.run.failed': { sourceKind: 'agent', publisher: 'Managed agents', evidence: 'Confirmed failed turn', reference: 'Attempt ID', actions: both },
  'task.completed': { sourceKind: 'task', publisher: 'Tasks', evidence: 'Task completed', reference: 'Task ID', actions: both },
  'shift.completed': { sourceKind: 'shift', publisher: 'Shifts', evidence: 'Shift completed', reference: 'Shift ID', actions: both },
  'shift.item.completed': { sourceKind: 'shift-item', publisher: 'Shifts', evidence: 'Shift item completed', reference: 'Shift item ID', actions: both },
  'shift.night.completed': { sourceKind: 'night', publisher: 'Night shift', evidence: 'Scheduled Night shift succeeded', reference: 'Reviewed schedule and single-project run', actions: both },
  'session.attention.required': { sourceKind: 'run', publisher: 'Orbit sessions', evidence: 'Open question or approval', reference: 'Run ID', actions: bell },
  'session.blocker.raised': { sourceKind: 'run', publisher: 'Orbit sessions', evidence: 'Blocker raised', reference: 'Run ID', actions: bell },
  'session.blocker.answered': { sourceKind: 'run', publisher: 'Orbit sessions', evidence: 'Blocker answered', reference: 'Run ID', actions: bell },
  'session.blocker.resolved': { sourceKind: 'run', publisher: 'Orbit sessions', evidence: 'Blocker resolved', reference: 'Run ID', actions: bell },
  'session.blocker.dismissed': { sourceKind: 'run', publisher: 'Orbit sessions', evidence: 'Blocker dismissed', reference: 'Run ID', actions: bell },
  'project.changed': { sourceKind: 'run', publisher: 'Orbit sessions', evidence: 'Project session folders changed', reference: 'Run ID', actions: bell },
  'workflow.decision.recorded': { sourceKind: 'workflow', publisher: 'Managed workflows', evidence: 'Workflow decision recorded', reference: 'Workflow, run and choice', actions: run },
} as const satisfies Partial<Record<EventName<PublicSubject>, {
  sourceKind: SourceKind
  publisher: string
  evidence: string
  reference: string
  actions: readonly EventAction[]
}>>
export type PublicTopic = keyof typeof PUBLIC_EVENTS
export type TopicFor<Kind extends SourceKind> = {
  [K in PublicTopic]: typeof PUBLIC_EVENTS[K]['sourceKind'] extends Kind ? K : never
}[PublicTopic]
export function publicTopic(topic: string): topic is PublicTopic {
  return Object.hasOwn(PUBLIC_EVENTS, topic)
}
export const automationCatalog = {
  version: 1, visibility: 'local', scope: 'verified project', review: 'Mac composer or Agents',
  naming: {
    topic: 'domain[.subject].outcome', action: 'domain.verb',
    matching: 'Use an exact listed name and a source from list_event_sources. No wildcards.',
  },
  events: PUBLIC_EVENTS, actions: EVENT_ACTIONS,
  workflows: {
    reports: 'For agent.output.ready to agent.run, set reports with 1–8 ordered source IDs including source first, days (0 Sunday), deadline HH:MM and timeZone. Wait for all on the same local date. One local notice if no attempt by the deadline. Revoke any member to cancel the whole group.',
    night: 'Use shift.night.completed with night:schedule for future scheduled runs and a local missed notice. shift.completed covers a single run.',
    decision: 'Use workflow.decision.recorded with workflow:<id>:approve or workflow:<id>:decline from list_event_sources to run an agent once when a person records that choice on a run of that workflow. The decision, its note and the reviewer’s brief go to the receiving agent’s provider as information. Not now and a later result start nothing.',
  },
  examples: ['After Research publishes a successful report, send it to Briefing.', 'Notify me in Orbit when Briefing finishes.'],
}

export interface ReportWindow {
  sources: string[]
  deadline: string
  days: number[]
  timeZone: string
}

export interface EventIntent {
  reports?: ReportWindow
  topic: PublicTopic
  source: string
  action: EventAction
}
export interface EventReview extends EventIntent {
  enabled: boolean
  pauseSchedule: boolean
  sourceLabel: string
  existingId: string | null
  sourceVersion?: string
}

export const EVENT_TOOLS = {
  catalog: 'orbit_events',
  sources: 'list_event_sources',
  explain: 'explain_event_subscription',
  list: 'list_event_subscriptions',
  request: 'request_event_subscription',
  verify: 'verify_event_subscription',
  history: 'event_delivery_history',
} as const

export type EventTool = typeof EVENT_TOOLS[keyof typeof EVENT_TOOLS]
