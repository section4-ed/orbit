import type { DatabaseSync } from 'node:sqlite'
import { createEventBus, type Delivery } from '../../../packages/events/index'
import { publicTopic, PUBLIC_EVENTS, type PublicTopic } from '../../shared/automation'
import { folderIdentity, sessionSource } from './sources'
import { afterCommit, onRollback, transaction } from '../store/sqlite'

import { privateEvents, type PrivateTopic } from './privateRegistry'

type Bus = ReturnType<typeof createEventBus>
const buses = new WeakMap<DatabaseSync, Bus>()
const listeners = new WeakMap<DatabaseSync, () => void>()

export function eventBus(db: DatabaseSync, now = Date.now) {
  const current = buses.get(db)
  if (current) return current
  const bus = createEventBus({ db, transaction, afterCommit, now, wake: () => listeners.get(db)?.() })
  // A terminally failed intake keeps its private receipt only until the event expires.
  db.exec(`CREATE TRIGGER IF NOT EXISTS prune_task_turn_result AFTER DELETE ON local_events
    WHEN OLD.scope = 'internal' AND OLD.topic = 'session.turn.completed'
    BEGIN DELETE FROM task_turn_results WHERE id = OLD.resultRef; END`)
  buses.set(db, bus)
  onRollback(db, () => buses.delete(db))
  return bus
}

export function listen(db: DatabaseSync, wake: () => void) {
  listeners.set(db, wake)
  return () => { if (listeners.get(db) === wake) listeners.delete(db) }
}

export function publishPrivate(db: DatabaseSync, topic: PrivateTopic, id: string, resultRef: string) {
  transaction(db, () => {
    const bus = eventBus(db)
    const sub = 'internal:' + topic
    const edge = { scope: 'internal', source: topic, topic, target: privateEvents[topic].consumer }
    if (!bus.subscribed(sub)) bus.subscribe({ ...edge, id: sub })
    bus.publish({ ...edge, id: topic + ':' + id, resultRef }, [{ id: sub, target: edge.target }])
  })
}

type SessionTopic = 'session.attention.required' | 'project.changed'
export function publishSession(db: DatabaseSync, topic: SessionTopic, runId: string, id: string) {
  const bus = eventBus(db)
  const source = 'run:' + runId
  if (!bus.hasSource(source, topic)) return
  const session = sessionSource(db, runId)
  if (session) bus.publish({ id: JSON.stringify([topic, source, id]), topic, scope: session.scope, source, resultRef: source })
}

export function publishLocal(db: DatabaseSync, topic: Exclude<PublicTopic, 'agent.output.ready' | 'agent.run.failed' | SessionTopic>,
  folder: string, source: string, id: string) {
  const bus = eventBus(db)
  if (!bus.hasSource(source, topic)) return
  const scope = folderIdentity(folder)
  if (scope) bus.publish({ id: JSON.stringify([topic, source, id]), topic, scope, source, resultRef: source })
}

export function route(delivery: Delivery) {
  const { topic, target, source, scope, sub } = delivery
  if (Object.hasOwn(privateEvents, topic) && topic !== 'plugin.cards.changed') {
    const consumer = privateEvents[topic as PrivateTopic].consumer
    if (scope === 'internal' && source === topic && sub === 'internal:' + topic && target === consumer) return consumer
  } else if (publicTopic(topic) && scope !== 'internal') {
    const action = target.startsWith('bell:') ? 'notification.create' : 'agent.run'
    if (PUBLIC_EVENTS[topic].actions.some(id => id === action)) return action
  }
  throw new Error('Unrecognized event route.')
}

/** The claim and the durable destination change roll back together. Only pre-claim failures may retry. */
export function consume(db: DatabaseSync, delivery: Delivery, consumer: 'tasks' | 'plan' | 'notification.create',
  write: (db: DatabaseSync, resultRef: string) => void) {
  if (route(delivery) !== consumer) throw new Error('Wrong event consumer.')
  const bus = eventBus(db)
  transaction(db, () => {
    if (bus.claim(delivery, consumer + ':' + delivery.rowId)) write(db, delivery.resultRef)
  })
}
