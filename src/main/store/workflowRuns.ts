import type { DatabaseSync } from 'node:sqlite'
import type { WorkflowAgent, WorkflowRun } from '../../shared/managedWorkflows'
import type { ManagedAttempt } from '../../shared/managedRuns'
import { runLink } from '../../shared/orbitLinks'
import { liveBackgroundJobs } from '../../shared/status'
import type { Provider, RunStatus } from '../../shared/types'
import { attemptOutcome } from './managedAttempts'
import { hasManagedReview } from '../managedRequests'
import { liveJobs, RUN_SESSION_JOIN } from './external'
import { USER_EVENTS, USER_MESSAGE } from './runs'
import { groupBy, iso, stmt } from './sqlite'

export const WORKFLOW_WAITING = `(r.waits_on_you_at IS NOT NULL
        OR EXISTS (SELECT 1 FROM pending_requests p WHERE p.run_id = r.id AND p.state = 'open')
        OR EXISTS (SELECT 1 FROM outbox o WHERE o.kind = 'run' AND o.key = r.id)
        OR EXISTS (SELECT 1 FROM session_blockers b WHERE b.run_id = r.id))`

type WorkflowInput = { agents: WorkflowAgent[]; folderId: string; createdAt: number; subscriptions: string[] }

type Step = Omit<ManagedAttempt, 'sessionLink'> & {
  root: string
  afterSeq: number | null
  unsettled: number
  ambiguous: number
  delivery: 'pending' | 'claimed' | 'failed' | null
  provider: Provider | null
  nativeRef: string | null
  status: RunStatus | null
  waiting: number
  unavailable: number
  jobs: string | null
  jobActivity: number | null
}

// Match the managed attempt history limit. Each subsequent step is a primary key seek
// reached through a single (event, subscription) receipt.
const RECENT_RUNS = 10

export function workflowRuns(db: DatabaseSync, { agents, folderId, createdAt, subscriptions }: WorkflowInput, verify = true, preparing?: ReadonlyMap<string, string>): WorkflowRun[] {
  const first = agents[0]
  if (!first || !folderId) return []
  const edges = agents.slice(1).map(({ id }, i) => ({ target: id, sub: subscriptions[i] }))
  const rows = stmt(db, `WITH RECURSIVE
    edges AS MATERIALIZED (
      SELECT key AS position, json_extract(value, '$.target') AS target, json_extract(value, '$.sub') AS sub
      FROM json_each(?4)
    ),
    recent AS MATERIALIZED (
      SELECT id, folder, folder_id, at FROM managed_attempts
      WHERE agent_id = ?5 ORDER BY rowid DESC LIMIT ?6
    ),
    chain(root, position, id) AS (
      SELECT id, 0, id FROM recent WHERE folder = ?1 AND folder_id = ?2 AND at > ?3
      UNION ALL
      SELECT c.root, c.position + 1, b.id
      FROM chain c CROSS JOIN managed_attempts a ON a.id = c.id AND a.outcome = 'completed'
      JOIN edges x ON x.position = c.position
      CROSS JOIN local_events e ON e.id = a.id AND e.source = a.agent_id
        AND e.scope = ?2 AND e.topic = 'agent.output.ready'
      CROSS JOIN local_event_deliveries d ON d.event = e.id AND d.sub = x.sub
        AND d.target = x.target AND d.state = 'claimed'
      CROSS JOIN managed_attempts b ON b.id = d.attempt AND b.agent_id = d.target
        AND b.trigger = 'event' AND b.folder = ?1 AND b.folder_id = ?2 AND b.at > ?3
    )
    SELECT c.root, a.id, a.at, a.trigger, a.outcome, a.after_seq AS afterSeq,
      a.message_seq IS NOT NULL AS unsettled, count(*) OVER (PARTITION BY a.id) > 1 AS ambiguous,
      d.state AS delivery, r.id AS runId, r.provider, r.native_ref AS nativeRef, r.status,
      ${WORKFLOW_WAITING} AS waiting,
      (r.id IS NULL OR r.error IS NOT NULL OR r.stopping_at IS NOT NULL OR r.stop_shortfall IS NOT NULL
        OR (es.id IS NOT NULL AND es.driven_at IS NULL)) AS unavailable,
      es.background_job_list AS jobs, es.record_activity_at AS jobActivity
    FROM chain c CROSS JOIN managed_attempts a ON a.id = c.id
    LEFT JOIN runs r ON r.id = a.run_id AND r.folder = a.folder
    LEFT JOIN external_sessions es ON ${RUN_SESSION_JOIN}
    LEFT JOIN edges x ON x.position = c.position AND a.outcome = 'completed'
    LEFT JOIN local_events e ON x.sub IS NOT NULL AND e.id = a.id AND e.source = a.agent_id
      AND e.scope = ?2 AND e.topic = 'agent.output.ready'
    LEFT JOIN local_event_deliveries d ON d.event = e.id AND d.sub = x.sub AND d.target = x.target
    ORDER BY c.position, a.at DESC, a.rowid DESC`).all(first.folder, folderId, createdAt, JSON.stringify(edges), first.id, RECENT_RUNS) as Step[]

  const candidates: Step[] = []
  const now = Date.now()
  const completeDefinition = subscriptions.length === edges.length && edges.every(edge => edge.sub) &&
    agents.every(agent => agent.folder === first.folder)
  const runs: WorkflowRun[] = []
  for (const steps of groupBy(rows, step => step.root).values()) {
    const [root] = steps
    const last = steps[steps.length - 1]!
    if (preparing) last.outcome = attemptOutcome(last.id, last.outcome, preparing.get(agents[steps.length - 1]!.id))
    const state = stepState(db, last, now)
    const run = { id: root.id, at: root.at, steps: steps.map(toAttempt), state }
    runs.push(run)
    if (state === 'incomplete' && completeDefinition && steps.length === agents.length &&
        !steps.some(step => step.ambiguous) && last.outcome === 'completed' && !last.unavailable &&
        !last.unsettled && last.afterSeq !== null && (last.status === 'idle' || last.status === 'completed')) {
      candidates.push(last)
    }
  }
  if (verify && candidates.length) {
    const confirmed = confirmedAnswers(db, candidates)
    for (const run of runs) {
      if (confirmed.has(run.steps[run.steps.length - 1]!.id)) run.state = 'review'
    }
  }
  return runs
}

function toAttempt({ id, at, trigger, outcome, runId, provider, nativeRef }: Step): ManagedAttempt {
  return { id, at, trigger, outcome, runId, sessionLink: provider ? runLink({ provider, nativeRef }) : null }
}

function stepState(db: DatabaseSync, step: Step, now: number): WorkflowRun['state'] {
  if (step.outcome === 'failed' || step.outcome === 'interrupted' || step.delivery === 'failed') return 'failed'
  if (step.outcome === 'quiet' || step.outcome === 'filtered' || step.ambiguous) return 'incomplete'
  if (step.waiting || step.delivery === 'pending' || (step.runId && hasManagedReview(db, step.runId))) return 'waiting'
  if (step.outcome === 'starting' || step.outcome === 'handed_off' ||
      liveBackgroundJobs(liveJobs(step.jobs, null), iso(step.jobActivity), now).length) return 'running'
  return 'incomplete'
}

// Steers and imported history do not start a new turn.
export const nextPrompt = (run: string, after: string) => `SELECT seq FROM ${USER_EVENTS}
        WHERE run_id = ${run} AND seq > ${after} AND ${USER_MESSAGE}
          AND json_extract(payload, '$.historical') IS NULL AND json_extract(payload, '$.steer') IS NULL
        ORDER BY seq LIMIT 1`

// Batch finalAnswerSince's prompt boundary and last-current-final lookup. The matched
// turn must also have a confirmed end in that window, after the answer. A recovered
// transcript can set the attempt's outcome without recording a confirmed turn end.
export function confirmedAnswers(db: DatabaseSync, steps: Pick<Step, 'id' | 'runId' | 'afterSeq'>[]): Set<string> {
  const rows = stmt(db, `WITH bounds AS MATERIALIZED (
      SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.runId') AS runId,
        json_extract(value, '$.afterSeq') AS afterSeq
      FROM json_each(?)
    ),
    windows AS MATERIALIZED (
      SELECT b.*, coalesce((${nextPrompt('b.runId', 'b.afterSeq')}), 9223372036854775807) AS beforeSeq FROM bounds b
    )
    SELECT w.id, json_extract(answer.payload, '$.text') AS text
    FROM windows w
    CROSS JOIN events done ON done.run_id = w.runId AND done.seq = (
      SELECT seq FROM events WHERE run_id = w.runId AND type = 'turn.completed'
        AND seq > w.afterSeq AND seq < w.beforeSeq ORDER BY seq LIMIT 1
    )
    CROSS JOIN events answer ON answer.run_id = w.runId AND answer.seq = (
      SELECT seq FROM events WHERE run_id = w.runId AND type = 'message'
        AND seq > w.afterSeq AND seq < w.beforeSeq AND json_extract(payload, '$.role') = 'assistant'
        AND json_extract(payload, '$.final') = 1 AND json_extract(payload, '$.historical') IS NULL
      ORDER BY seq DESC LIMIT 1
    )
    LEFT JOIN events began ON began.run_id = w.runId AND began.seq = (
      SELECT seq FROM events WHERE run_id = w.runId AND type = 'turn.started'
        AND seq > w.afterSeq AND seq < done.seq ORDER BY seq LIMIT 1
    )
    WHERE answer.seq < done.seq AND json_extract(answer.payload, '$.recovered') IS NULL
      AND (began.seq IS NULL OR (began.seq < answer.seq AND coalesce(
        json_extract(began.payload, '$.turnId') = json_extract(done.payload, '$.turnId'), 1)))
      AND json_extract(done.payload, '$.historical') IS NULL
      AND json_extract(done.payload, '$.interrupted') IS NOT 1 AND json_extract(done.payload, '$.unconfirmed') IS NOT 1
      AND NOT EXISTS (SELECT 1 FROM events WHERE run_id = w.runId AND type IN ('run.failed', 'delivery.uncertain')
        AND seq > w.afterSeq AND seq < w.beforeSeq)
      AND NOT EXISTS (SELECT 1 FROM events WHERE run_id = w.runId AND type = 'turn.completed'
        AND seq > done.seq AND seq < w.beforeSeq)
      AND NOT EXISTS (SELECT 1 FROM events WHERE run_id = w.runId AND type = 'turn.started'
        AND seq > done.seq AND seq < w.beforeSeq)
      AND NOT EXISTS (SELECT 1 FROM events WHERE run_id = w.runId AND type = 'turn.started'
        AND seq > began.seq AND seq < done.seq)`)
    .all(JSON.stringify(steps.map(({ id, runId, afterSeq }) => ({ id, runId, afterSeq })))) as { id: string; text: unknown }[]
  return new Set(rows.filter(({ text }) => typeof text === 'string' && text.trim()).map(({ id }) => id))
}

// The first agent can run repeatedly while a reviewer is busy. Trace the exact
// claim backwards using the event bus receipts even if recent attempts rolled off.
export function completedWorkflow(db: DatabaseSync, path: WorkflowInput, attempt: string, runId: string): WorkflowRun | undefined {
  const { agents, createdAt, folderId, subscriptions } = path
  const final = agents.at(-1)!
  const last = stmt(db, `SELECT id, at, after_seq AS afterSeq, run_id AS runId FROM managed_attempts
    WHERE id=? AND run_id=? AND folder=? AND folder_id=? AND agent_id=? AND at>?
      AND trigger='event' AND outcome='completed' AND message_seq IS NULL AND after_seq IS NOT NULL`)
    .get(attempt, runId, final.folder, folderId, final.id, createdAt) as
    {id: string; at: number; runId: string; afterSeq: number} | undefined
  if (!last) return
  const steps: ManagedAttempt[] = [{ id: attempt, at: last.at, trigger: 'event', outcome: 'completed', runId, sessionLink: null }]
  for (let i = subscriptions.length - 1; i >= 0; i--) {
    const matches = stmt(db, `SELECT e.id, json_extract(e.resultRef, '$.startedAt') AS at,
        json_extract(e.resultRef, '$.trigger') AS trigger, json_extract(e.resultRef, '$.runId') AS runId
      FROM local_event_deliveries d CROSS JOIN local_events e ON e.id=d.event
      WHERE d.attempt=? AND d.sub=? AND d.state='claimed' AND d.target=?
        AND e.topic='agent.output.ready' AND e.source=? AND e.scope=? LIMIT 2`)
      .all(steps[0]!.id, subscriptions[i]!, agents[i+1]!.id, agents[i]!.id, folderId) as Pick<ManagedAttempt, 'id' | 'at' | 'trigger' | 'runId'>[]
    const step = matches[0]
    if (matches.length !== 1 || !step?.runId || !(step.at > createdAt) || (i > 0 && step.trigger !== 'event')) return
    steps.unshift({ ...step, outcome: 'completed', sessionLink: null })
  }
  if (!confirmedAnswers(db, [last]).has(attempt)) return
  return { id: steps[0]!.id, at: steps[0]!.at, steps, state: 'review' }
}
