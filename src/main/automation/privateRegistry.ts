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
} as const
export type PrivateTopic = { [K in keyof typeof privateEvents]:
  typeof privateEvents[K]['durability'] extends 'sqlite' ? K : never }[keyof typeof privateEvents]
