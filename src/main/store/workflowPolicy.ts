import type { DatabaseSync } from 'node:sqlite'
import type { Delivery } from '../../../packages/events'
import type { ManagedAttempt } from '../../shared/managedRuns'
import type { WorkflowPolicy, WorkflowRun } from '../../shared/managedWorkflows'
import { liveBackgroundJobs } from '../../shared/status'
import { eventBus } from '../automation/dispatch'
import { liveJobs, RUN_SESSION_JOIN } from './external'
import { attemptOutcome } from './managedAttempts'
import { hasManagedReview } from '../managedRequests'
import { nextPrompt, WORKFLOW_WAITING } from './workflowRuns'
import { groupBy, iso, stmt } from './sqlite'

const DAY = 86_400_000
const WAIT = 'Waiting for parallel reports.'

export function validatePolicy(value: WorkflowPolicy | undefined, size: number) {
  if (value === undefined) return
  if (!value || typeof value.parallel !== 'boolean' || !['any', 'scheduled', 'workflow'].includes(value.start) ||
      (value.parallel && size < 4)) throw new Error('Choose a valid start and at least two branches for parallel work.')
  const { dailyLimit, parallel, start } = value
  if (dailyLimit !== undefined && (!Number.isSafeInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > 1000))
    throw new Error('Choose a daily limit from 1 to 1000.')
  return { dailyLimit, parallel, start }
}

export function connections(size: number, parallel = false) {
  const edges: { source: number; target: number }[] = []
  for (let target = 1; target < size; target++) {
    if (parallel && target === size - 1) {
      for (let source = 1; source < target; source++) edges.push({ source, target })
    } else edges.push({ source: parallel ? 0 : target - 1, target })
  }
  return edges
}

export function usedToday(db: DatabaseSync, id: string, at: number) {
  const start = Math.floor(at / DAY) * DAY
  return Number(stmt(db, `SELECT count(*) AS n FROM workflow_steps
    WHERE workflow_id=? AND position=0 AND at>=? AND at<?`).get(id, start, start + DAY)!.n)
}

export type Route = { id: string; source: number; target: number }
export function routeFor(db: DatabaseSync, sub: string) {
  return stmt(db, 'SELECT workflow_id AS id, source, target FROM workflow_edges WHERE sub=?').get(sub) as Route | undefined
}

export type Admission = { id: string; root: string; position: number }
export function recordStep(db: DatabaseSync, step: Admission, attempt: string, at: number, trigger: ManagedAttempt['trigger']) {
  stmt(db, 'INSERT INTO workflow_steps(workflow_id,root,position,attempt,at,trigger,check_at) VALUES(?,?,?,?,?,?,?)')
    .run(step.id, step.root, step.position, attempt, at, trigger, step.position ? null : at)
  if (step.position !== 0) return
  // Consider a bounded batch beyond recent history. Leave active attempts,
  // pending joins and current UTC reservations alone. Decisions live separately.
  const batch = stmt(db, `UPDATE workflow_steps SET check_at=?1 WHERE rowid IN (
    SELECT rowid FROM workflow_steps WHERE workflow_id=?2 AND position=0 AND check_at < ?3
      AND root NOT IN (SELECT root FROM workflow_steps WHERE workflow_id=?2 AND position=0
        ORDER BY at DESC, root DESC LIMIT 10)
    ORDER BY check_at LIMIT 16) RETURNING root`).all(at, step.id, Math.floor(at / DAY) * DAY)
  if (!batch.length) return
  stmt(db, `DELETE FROM workflow_steps WHERE workflow_id=?1 AND root IN (
    SELECT old.value FROM json_each(?2) old WHERE NOT EXISTS (
      SELECT 1 FROM workflow_steps s LEFT JOIN managed_attempts a ON a.id=s.attempt
      WHERE s.workflow_id=?1 AND s.root=old.value AND
        (a.outcome IN ('starting','handed_off') OR EXISTS (
          SELECT 1 FROM local_event_deliveries d WHERE d.event=s.attempt AND d.state='pending'
        ))
    )
  )`).run(step.id, JSON.stringify(batch.map(row => row.root)))
}

export type Handoff = Admission & { inputs: Delivery[]; deadline?: number }

// No timestamp matching. A join can consume only the claims descended from
// this exact first attempt. Park early arrivals until another input wakes the bus.
export function prepareHandoff(db: DatabaseSync, route: Route, delivery: Delivery, now: number): Handoff | undefined {
  const { id, target: position } = route
  const root = stmt(db, 'SELECT root FROM workflow_steps WHERE workflow_id=? AND attempt=? AND position=?')
    .get(id, delivery.event, route.source)?.root
  if (typeof root !== 'string') throw new Error('Missing workflow start.')
  const rows = stmt(db, `SELECT d.rowId, d.event, d.sub, e.scope, e.source, e.topic, d.target, e.resultRef,
    d.state, d.attempt, d.reason, d.due, d.retries, d.finishedAt
    FROM workflow_edges x
    LEFT JOIN workflow_steps s ON s.workflow_id=x.workflow_id AND s.root=? AND s.position=x.source
    LEFT JOIN local_event_deliveries d ON d.event=s.attempt AND d.sub=x.sub
    LEFT JOIN local_events e ON e.id=d.event
    WHERE x.workflow_id=? AND x.target=? ORDER BY x.source`).all(root, id, position) as unknown as Delivery[]
  if (!rows.some(r => r.rowId === delivery.rowId && r.state === 'pending' && r.due <= now)) return
  if (rows.some(r => r.rowId && r.state !== 'pending')) throw new Error('A required workflow report is unavailable.')
  if (rows.length === 1) return { id, root, position, inputs: rows }
  const published = rows.filter(row => row.rowId).map(row => JSON.parse(row.resultRef).publishedAt)
  const deadline = Math.min(...published) + DAY
  if (!published.every(Number.isSafeInteger) || now >= deadline) throw new Error('The workflow report deadline expired.')
  if (rows.some(r => !r.rowId)) {
    stmt(db, "UPDATE local_event_deliveries SET due=?,reason=? WHERE rowId=? AND state='pending'")
      .run(deadline, WAIT, delivery.rowId)
    return
  }
  // One delivery owns busy retries. Park other ready siblings so a second
  // callback from the same drain cannot consume a separate retry budget.
  for (const row of rows) {
    if (row.rowId === delivery.rowId || row.reason === WAIT) continue
    stmt(db, "UPDATE local_event_deliveries SET due=?,reason=? WHERE rowId=? AND state='pending'")
      .run(deadline, WAIT, row.rowId)
    row.reason = WAIT
  }
  return { id, root, position, inputs: rows, deadline }
}

export function claimHandoff(db: DatabaseSync, handoff: Handoff, attempt: string, at: number) {
  if (handoff.deadline !== undefined && at >= handoff.deadline) throw new Error('The workflow report deadline expired.')
  const bus = eventBus(db)
  for (const input of handoff.inputs) {
    if (input.reason === WAIT)
      stmt(db, "UPDATE local_event_deliveries SET due=? WHERE rowId=? AND reason=? AND state='pending'")
        .run(at, input.rowId, WAIT)
    if (!bus.claim(input, attempt)) throw new Error('Workflow report already claimed or withdrawn.')
  }
  recordStep(db, handoff, attempt, at, 'event')
}

type Row = Omit<ManagedAttempt, 'sessionLink'> & {
  root: string; position: number; pending: number; failed: number; waiting: number; currentTurn: number
  jobs: string | null; jobActivity: number | null
}

// Use the same indexed steps for the last ten starts and for the exact
// reviewer settling now. A recorded step outlives the recent attempt list and the report's receipts.
export function policyRuns(db: DatabaseSync, id: string, agents: {id: string}[], preparing: ReadonlyMap<string, string>,
  reviewer?: string): WorkflowRun[] {
  const roots = reviewer
    ? 'SELECT root FROM workflow_steps WHERE workflow_id=? AND attempt=? AND position=?'
    : 'SELECT root FROM workflow_steps WHERE workflow_id=? AND position=0 ORDER BY at DESC,root DESC LIMIT 10'
  const rows = stmt(db, `WITH roots AS MATERIALIZED (${roots})
    SELECT s.root, s.position, s.at, s.attempt AS id, s.trigger,
      r.id AS runId, coalesce(a.outcome,s.outcome,'interrupted') AS outcome,
      -- after_seq survives settlement, including questions detected after turn.completed.
      a.after_seq IS NOT NULL AND NOT EXISTS (${nextPrompt('a.run_id', 'a.after_seq')}) AS currentTurn,
      ${WORKFLOW_WAITING} AS waiting, es.background_job_list AS jobs, es.record_activity_at AS jobActivity,
      max(d.state='pending') AS pending, max(d.state='failed') AS failed
    FROM roots roots_page CROSS JOIN workflow_steps s ON s.root=roots_page.root AND s.workflow_id=?
    LEFT JOIN managed_attempts a ON a.id=s.attempt
    LEFT JOIN runs r ON r.id=coalesce(a.run_id,s.run_id)
    LEFT JOIN external_sessions es ON ${RUN_SESSION_JOIN}
    LEFT JOIN local_event_deliveries d ON d.event=s.attempt AND d.sub IN
      (SELECT sub FROM workflow_edges WHERE workflow_id=s.workflow_id AND source=s.position)
    GROUP BY s.root,s.position ORDER BY s.position`).all(id, ...(reviewer ? [reviewer, agents.length - 1] : []), id) as unknown as Row[]
  const now = Date.now()
  return Array.from(groupBy(rows, r => r.root).values(), group => {
    const first = group[0]!
    const last = group.at(-1)!
    const steps = group.map(({ id, position, trigger, at, runId, outcome }) => ({
      id, position, trigger, at, runId,
      outcome: attemptOutcome(id, outcome, preparing.get(agents[position]!.id)),
    }))
    const state = group.some(r => r.failed) || steps.some(s => s.outcome === 'failed' || s.outcome === 'interrupted') ? 'failed'
      : group.some(r => r.currentTurn && (r.waiting || (r.runId && hasManagedReview(db, r.runId)))) ? 'waiting'
      : steps.some((s, i) => s.outcome === 'starting' || (s.outcome === 'handed_off' && group[i].currentTurn)) ? 'running'
      : group.some(r => r.pending) ? 'waiting'
      // The last step's turn can end while the work it started in the background goes on.
      : last.currentTurn && liveBackgroundJobs(liveJobs(last.jobs, null), iso(last.jobActivity), now).length ? 'running'
      : 'incomplete'
    return { id: first.root, at: first.at, state, steps }
  })
}
