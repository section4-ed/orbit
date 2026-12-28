import type { DatabaseSync } from 'node:sqlite'
import type { Subscription } from '../../../packages/events'
import { publicTopic, PUBLIC_EVENTS, type EventIntent, type PublicTopic } from '../../shared/automation'
import { isUuid } from '../../shared/guards'
import { sessionSource, sourceFolder } from './sources'

export const owner = (target: string) => target.replace(/^bell:/, '')
export const destination = (id: string, intent: EventIntent) => intent.action === 'agent.run' ? id : 'bell:' + id
export const agentSource = (topic: PublicTopic) => topic === 'agent.output.ready' || topic === 'agent.run.failed'

export function intentOf({ topic, source, target }: Pick<Subscription, 'topic' | 'source' | 'target'>): EventIntent {
  if (!publicTopic(topic)) throw new Error('Unavailable event.')
  return { topic, source, action: target.startsWith('bell:') ? 'notification.create' : 'agent.run' }
}

export function localSource(db: DatabaseSync, topic: PublicTopic, source: string) {
  if (topic === 'session.attention.required' || topic === 'project.changed') {
    if (!source.startsWith('run:') || !isUuid(source.slice(4))) return
    return sessionSource(db, source.slice(4))?.folder
  }
  return sourceFolder(db, topic, source)
}

export function parseIntent({ topic, source, action }: Record<string, unknown>): EventIntent {
  if (typeof topic !== 'string' || !publicTopic(topic) ||
      (action !== 'agent.run' && action !== 'notification.create') ||
      !PUBLIC_EVENTS[topic].actions.some(a => a === action) ||
      typeof source !== 'string' || !source || source.length > 180 ||
      (agentSource(topic) && !isUuid(source))) throw new Error('Choose a listed event, source and action.')
  return { topic, source, action }
}
