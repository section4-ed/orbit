import type { EventName, PublicTopic } from '../../shared/automation'

type PrivateName = Exclude<EventName<'session.turn' | 'calendar.snapshot' | 'plugin.cards'>, PublicTopic>

// Host-only. A live view retains its existing connection, projection and cancellation rules.
export const privateEvents = {
  'session.turn.completed': {
    publisher: 'Supervisor and outside observer', reference: 'Provider-qualified turn receipt',
    consumer: 'tasks', permission: 'Tasks intake mode', durability: 'sqlite',
  },
  'calendar.snapshot.ready': {
    publisher: 'Calendar Agent', reference: 'Attempt, binding and snapshot digest',
    consumer: 'plan', permission: 'Current calendar approval and account', durability: 'sqlite',
  },
  'plugin.cards.changed': {
    publisher: 'Board projection', reference: 'Named rows', consumer: 'sessions.changes',
    permission: 'Verified active Projects connection', durability: 'live', kinds: ['sessions', 'outside'],
  },
} as const satisfies Partial<Record<PrivateName, unknown>>
export type PrivateTopic = { [K in keyof typeof privateEvents]:
  typeof privateEvents[K]['durability'] extends 'sqlite' ? K : never }[keyof typeof privateEvents]

export function durablePrivateTopic(topic: string): topic is PrivateTopic {
  return Object.hasOwn(privateEvents, topic) && privateEvents[topic as keyof typeof privateEvents].durability === 'sqlite'
}
