import type { DatabaseSync } from 'node:sqlite'
import type { Delivery, Subscription } from '../../../packages/events'
import { PUBLIC_EVENTS, type PublicTopic } from '../../shared/automation'
import type { ManagedAttempt, ManagedProject } from '../../shared/managedRuns'
import { attemptOutcome } from '../store/managedAttempts'
import { stmt } from '../store/sqlite'
import { nightSource } from './night'
import { agentSource, intentOf, localSource, owner } from './subscriptions'

// Bound candidates before resolving folder identity or reading an approved draft.
// The cursor advances even across a page of excluded candidates.
const PAGE = 24
const queries = {
  agent: "SELECT rowid AS cursor, agent_id AS source FROM managed_runs WHERE json_extract(binding, '$.folderId') = ?",
  task: "SELECT rowid AS cursor, 'task:' || id AS source FROM active_event_sources WHERE kind = 'task' AND folder = ?",
  shift: "SELECT rowid AS cursor, 'shift:' || id AS source FROM active_event_sources WHERE kind = 'shift' AND folder = ?",
  'shift-item': `SELECT rowid AS cursor, 'shift-item:' || id AS source FROM shift_items
    WHERE folder = ? AND removed_at IS NULL AND (phase IS NULL OR phase IN ('waiting','working','needs_you','checking'))`,
  run: "SELECT rowid AS cursor, 'run:' || run_id AS source FROM tracker_run_folders WHERE directory = ?",
}
type Entry = { source: string; name?: string }

/** Agents and workflows belong to their owners: one names an approved agent, the other pages a project's decision sources. */
export function eventSources(db: DatabaseSync, project: ManagedProject, topic: PublicTopic, cursor: number,
  approvedName: (id: string) => string | undefined,
  decisionSources: (project: ManagedProject, before: number, limit: number) => { cursor: number; entries: Entry[] }[]) {
  const kind = PUBLIC_EVENTS[topic].sourceKind
  const page = (entries: Entry[], rows: { cursor: number }[]) =>
    ({ topic, actions: PUBLIC_EVENTS[topic].actions, entries, nextCursor: rows.length > PAGE ? rows[PAGE - 1].cursor : null })
  if (kind === 'workflow') {
    const rows = decisionSources(project, cursor, PAGE + 1)
    return page(rows.slice(0, PAGE).flatMap(row => row.entries), rows)
  }
  if (kind === 'night') {
    const entries = []
    if (cursor > 1) {
      try { entries.push({ source: 'night:schedule', name: nightSource(db).sourceLabel }) }
      catch { /* No active Night shift schedule. */ }
    }
    return { topic, actions: PUBLIC_EVENTS[topic].actions, entries, nextCursor: null }
  }
  const scope = kind === 'agent' || kind === 'run' ? project.folderId : project.folder
  const rows = stmt(db, queries[kind] + ' AND cursor < ? ORDER BY cursor DESC LIMIT ?')
    .all(scope, cursor, PAGE + 1) as { source: string; cursor: number }[]
  const entries: Entry[] = []
  for (const { source } of rows.slice(0, PAGE)) {
    if (kind === 'agent') {
      const name = approvedName(source)
      if (name) entries.push({ source, name })
    } else if (localSource(db, topic, source) === project.folder) entries.push({ source })
  }
  return page(entries, rows)
}

export function explainDelivery(db: DatabaseSync, project: ManagedProject, link: Subscription, rows: Delivery[],
  preparing: ReadonlyMap<string, string>) {
  const { topic, action } = intentOf(link)
  const { folder, folderId } = project
  // A newer source attempt can have produced no event. Never attribute an older delivery to it.
  const latest = agentSource(topic) ? stmt(db, `SELECT id, at, outcome, report_gate AS reportGate,
      EXISTS (SELECT 1 FROM json_each(audience) WHERE json_extract(value, '$.id') = ?) AS subscribed
    FROM managed_attempts WHERE agent_id = ? AND folder = ? AND folder_id = ? ORDER BY rowid DESC LIMIT 1`)
    .get(link.id, link.source, folder, folderId) : undefined
  const delivery = rows[0]
  const latestSource = latest && {
    at: latest.at, subscribedAtStart: !!latest.subscribed,
    outcome: attemptOutcome(String(latest.id), latest.outcome as ManagedAttempt['outcome'], preparing.get(link.source)),
    reportGate: topic === 'agent.output.ready' && latest.subscribed ? latest.reportGate : null,
    matchesDelivery: !!delivery && delivery.event === (topic === 'agent.run.failed' ? 'failure:' : '') + latest.id,
  }
  if (!delivery) return { topic, action, latestSource, delivery: 'no_retained_delivery' }
  const { state, attempt, reason, due, retries, finishedAt, heldUntil } = delivery
  const receiving = state === 'claimed' && action === 'agent.run' && attempt
    ? stmt(db, `SELECT at, outcome FROM managed_attempts
        WHERE id = ? AND agent_id = ? AND folder = ? AND folder_id = ? AND trigger = 'event'`)
      .get(attempt, owner(link.target), folder, folderId)
    : undefined
  const receiver = receiving && attempt ? {
    at: receiving.at,
    outcome: attemptOutcome(attempt, receiving.outcome as ManagedAttempt['outcome'], preparing.get(owner(link.target))),
  } : state === 'claimed' && action === 'agent.run' ? 'unknown' : undefined
  return {
    topic, action, latestSource, delivery: state, reason, retries, finishedAt,
    // For a held delivery dueAt is its next check and heldUntil the time it fails.
    dueAt: state === 'pending' ? due : undefined, heldUntil: state === 'pending' ? heldUntil ?? undefined : undefined, receiver,
    noticeSaved: action === 'notification.create' ? state === 'claimed' : undefined,
  }
}
