/** Public contracts. A topic describes evidence, never permission to emit or consume it. */
export const EVENT_ACTIONS = {
  'agent.run': { consumer: 'Managed agents', permission: 'Approved revision and provider in the same project', durability: 'Claim with attempt before sending' },
  'notification.create': { consumer: 'Orbit bell', permission: 'Local notification only', durability: 'Claim with saved notice' },
} as const
export type EventAction = keyof typeof EVENT_ACTIONS
const both = ['agent.run', 'notification.create'] as const
const bell = ['notification.create'] as const

export const PUBLIC_EVENTS = {
  'agent.output.ready': { publisher: 'Managed agents', evidence: 'Successful final report', reference: 'Attempt, message boundary and digest', actions: both },
  'agent.run.failed': { publisher: 'Managed agents', evidence: 'Confirmed failed turn', reference: 'Attempt ID', actions: both },
  'task.completed': { publisher: 'Tasks', evidence: 'Task completed', reference: 'Task ID', actions: both },
  'shift.completed': { publisher: 'Shifts', evidence: 'Shift completed', reference: 'Shift ID', actions: both },
  'shift.item.completed': { publisher: 'Shifts', evidence: 'Shift item completed', reference: 'Shift item ID', actions: both },
  'session.attention.required': { publisher: 'Orbit sessions', evidence: 'Open question or approval', reference: 'Run ID', actions: bell },
  'project.changed': { publisher: 'Orbit sessions', evidence: 'Project session folders changed', reference: 'Run ID', actions: bell },
} as const
export type PublicTopic = keyof typeof PUBLIC_EVENTS
export function publicTopic(topic: string): topic is PublicTopic {
  return Object.hasOwn(PUBLIC_EVENTS, topic)
}
export const automationCatalog = {
  version: 1, visibility: 'local', scope: 'verified project', review: 'Mac composer or Agents',
  events: PUBLIC_EVENTS, actions: EVENT_ACTIONS,
  examples: ['After Research publishes a successful report, send it to Briefing.', 'Notify me in Orbit when Briefing finishes.'],
}

export interface EventIntent {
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
