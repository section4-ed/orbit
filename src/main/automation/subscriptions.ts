import type { DatabaseSync } from 'node:sqlite'
import type { Subscription } from '../../../packages/events'
import { publicTopic, PUBLIC_EVENTS, type EventIntent, type PublicTopic } from '../../shared/automation'
import { isDays, isTime, isTimeZone } from '../../shared/schedule'
import { isRecord, isUuid } from '../../shared/guards'
import { sessionSource, sourceFolder, sourceId } from './sources'

export const owner = (target: string) => target.replace(/^bell:/, '')
export const destination = (id: string, intent: EventIntent) => intent.action === 'agent.run' ? id : 'bell:' + id
export const agentSource = (topic: PublicTopic) => PUBLIC_EVENTS[topic].sourceKind === 'agent'

export function intentOf({ topic, source, target }: Pick<Subscription, 'topic' | 'source' | 'target'>): EventIntent {
  if (!publicTopic(topic)) throw new Error('Unavailable event.')
  return { topic, source, action: target.startsWith('bell:') ? 'notification.create' : 'agent.run' }
}

export function localSource(db: DatabaseSync, topic: PublicTopic, source: string) {
  if (PUBLIC_EVENTS[topic].sourceKind === 'run') {
    const id = sourceId(topic, source)
    if (isUuid(id)) return sessionSource(db, id)?.folder
    return
  }
  return sourceFolder(db, topic, source)
}

export function parseIntent({ topic, source, action, reports }: Record<string, unknown>): EventIntent {
  if (typeof topic !== 'string' || !publicTopic(topic) ||
      (action !== 'agent.run' && action !== 'notification.create') ||
      !PUBLIC_EVENTS[topic].actions.some(a => a === action) ||
      typeof source !== 'string' || !source || source.length > 180 ||
      (agentSource(topic) && !isUuid(source))) throw new Error('Choose a listed event, source and action.')
  if (reports === undefined) return { topic, source, action }
  if (topic !== 'agent.output.ready' || action !== 'agent.run' || !isRecord(reports) ||
      Object.keys(reports).some(k => !['sources', 'deadline', 'days', 'timeZone'].includes(k)))
    throw new Error('Report windows require a successful report and a receiving agent.')
  const { sources, deadline, days, timeZone } = reports
  if (!Array.isArray(sources) || sources[0] !== source || sources.length > 8 ||
      !sources.every(isUuid) || new Set(sources).size !== sources.length ||
      !isDays(days) || !days.length || new Set(days).size !== days.length ||
      !isTime(deadline) || deadline === '00:00' || !isTimeZone(timeZone) || timeZone.length > 100)
    throw new Error('Choose up to eight unique agents with source first, days, a deadline after midnight and a time zone.')
  return { topic, source, action, reports: { sources: [...sources], deadline, days: [...days], timeZone } }
}
