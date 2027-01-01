import type { DatabaseSync } from 'node:sqlite'
import { createEventBus, type Delivery } from '../../../packages/events/index'
import { publicTopic, PUBLIC_EVENTS, type PublicTopic, type TopicFor } from '../../shared/automation'
import { SESSION_ID } from '../../shared/orbitLinks'
import { owner } from './subscriptions'
import { folderIdentity, sessionSource, sourceId } from './sources'
import { afterCommit, onRollback, transaction } from '../store/sqlite'

import { durablePrivateTopic, privateEvents, type PrivateTopic } from './privateRegistry'

type Bus = ReturnType<typeof createEventBus>
const buses = new WeakMap<DatabaseSync, Bus>()
const listeners = new WeakMap<DatabaseSync, () => void>()

export function eventBus(db: DatabaseSync, now = Date.now) {
  const current = buses.get(db)
  if (current) return current
  const storage = createEventBus({ db, transaction, afterCommit, now, wake: () => listeners.get(db)?.() })
  // Keep Orbit's namespace policy at the host boundary, including writes without subscribers.
  const bus: Bus = {
    ...storage,
    subscribe(edge) {
      route({ ...edge, sub: edge.id })
      storage.subscribe(edge)
    },
    publish(event, audience) {
      checkPublisher(event)
      return storage.publish(event, audience)
    },
  }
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

/**
 * Publishes for a source only when something is connected to it, under one identity for the topic, source and id.
 * The scope is resolved after that check, so a source nobody follows costs one read.
 */
export function publishSource(db: DatabaseSync, topic: PublicTopic, source: string, id: string,
  scope: () => string | null | undefined, resultRef = source) {
  const bus = eventBus(db)
  if (!bus.hasSource(source, topic)) return
  const at = scope()
  if (at) bus.publish({ id: JSON.stringify([topic, source, id]), topic, scope: at, source, resultRef })
}

export function publishSession(db: DatabaseSync, topic: TopicFor<'run'>, runId: string, id: string) {
  publishSource(db, topic, 'run:' + runId, id, () => sessionSource(db, runId)?.scope)
}

export function publishLocal(db: DatabaseSync, topic: TopicFor<'task' | 'shift' | 'shift-item'>,
  folder: string, source: string, id: string) {
  publishSource(db, topic, source, id, () => folderIdentity(folder))
}

type Publisher = Pick<Delivery, 'topic' | 'scope' | 'source'>

function checkPublisher({ topic, scope, source }: Publisher) {
  if (scope === 'internal') {
    if (durablePrivateTopic(topic) && source === topic) return topic
  } else if (scope && publicTopic(topic) && sourceId(topic, source)) return topic
  throw new Error('Unrecognized event publisher.')
}

export function route(delivery: Publisher & Pick<Delivery, 'target' | 'sub'>) {
  const topic = checkPublisher(delivery)
  const { target, sub } = delivery
  if (publicTopic(topic)) {
    const action = target.startsWith('bell:') ? 'notification.create' : 'agent.run'
    if (!sub.startsWith('internal:') && SESSION_ID.test(owner(target)) &&
        PUBLIC_EVENTS[topic].actions.some(id => id === action)) return action
  } else {
    const { consumer } = privateEvents[topic]
    if (sub === 'internal:' + topic && target === consumer) return consumer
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
