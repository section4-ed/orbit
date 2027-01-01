import type { DatabaseSync } from 'node:sqlite'
import { DEFAULT_RETENTION, DELIVERY_COLUMNS, type Delivery } from '../../../packages/events'
import type { ManagedAttempt } from '../../shared/managedRuns'
import type { WorkflowPolicy, WorkflowRun } from '../../shared/managedWorkflows'
import { ACTIVE_STATUSES, liveBackgroundJobs } from '../../shared/status'
import { eventBus } from '../automation/dispatch'
import { liveJobs, RUN_SESSION_JOIN } from './external'
import { attemptOutcome, latestAttempt } from './managedAttempts'
import { hasManagedReview } from '../managedRequests'
import { nextPrompt, promptsAfter, WORKFLOW_WAITING } from './workflowRuns'
import { groupBy, iso, sqlList, stmt } from './sqlite'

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
  // Consider a bounded batch beyond recent history. Leave active attempts, open steps,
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
        (a.outcome IN ('starting','handed_off') OR (${openNow('?3')}) OR EXISTS (
          SELECT 1 FROM local_event_deliveries d WHERE d.event=s.attempt AND d.state='pending'
        ))
    )
  )`).run(step.id, JSON.stringify(batch.map(row => row.root)), at - DEFAULT_RETENTION)
}

export type Handoff = Admission & { inputs: Delivery[]; deadline?: number }

// No timestamp matching. A join can consume only the claims descended from
// this exact first attempt. Park early arrivals until another input wakes the bus.
export function prepareHandoff(db: DatabaseSync, route: Route, delivery: Delivery, now: number): Handoff | undefined {
  const { id, target: position } = route
  const root = stmt(db, 'SELECT root FROM workflow_steps WHERE workflow_id=? AND attempt=? AND position=?')
    .get(id, delivery.event, route.source)?.root
  if (typeof root !== 'string') throw new Error('Missing workflow start.')
  const rows = stmt(db, `SELECT ${DELIVERY_COLUMNS}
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
  // One delivery owns the busy hold. Park other ready siblings so a second
  // callback from the same drain cannot start a separate wait.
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

// A step `s` of attempt `a` is open when the attempt completed and left neither a report nor, for the reviewer,
// a review. Only a step that may report onward can publish one, and the next step outlives the report's receipts.
// It stays open for as long as the event bus keeps those receipts: `since` is the earliest start that still counts.
const unreported = (since: string) => `a.outcome = 'completed' AND a.after_seq IS NOT NULL AND a.at > ${since}
      AND CASE WHEN a.agent_id = (SELECT reviewer FROM managed_workflows WHERE id = s.workflow_id)
      THEN NOT EXISTS (SELECT 1 FROM workflow_reviews WHERE workflow_id = s.workflow_id AND root = s.root)
      ELSE a.audience IS NOT NULL AND NOT EXISTS (SELECT 1 FROM local_events WHERE id = a.id)
        AND NOT EXISTS (SELECT 1 FROM workflow_edges x JOIN workflow_steps n
          ON n.workflow_id = x.workflow_id AND n.root = s.root AND n.position = x.target
          WHERE x.workflow_id = s.workflow_id AND x.source = s.position) END`
// It is open now while its attempt is the last one sent to the agent's session, which the agent still uses.
// The agent's next check to reach the session closes it. One that stayed quiet or was refused does not.
const openNow = (since: string) => `a.id = ${latestAttempt('a.agent_id', true)}
      AND a.run_id = (SELECT json_extract(binding, '$.runId') FROM managed_runs WHERE agent_id = a.agent_id)
      AND ${unreported(since)}`

export type OpenStep = {
  id: string; agentId: string; trigger: ManagedAttempt['trigger']; audience: string | null; reported: number
  /** The project of the agent's saved settings, as stored. */
  folderId: unknown
  /**
   * Where the session's latest turn began: the latest prompt after the step's own, or the end of the turn before
   * when the provider started that turn by itself. Only an end seen live counts as that end, never one read back
   * from the provider's record. 0 while the step's own turn is the only one.
   */
  afterSeq: number
}

/**
 * The workflow step the agent bound to session `runId` left open, and where the session's latest turn began.
 * Only the attempt last sent to the session counts, so the agent's next run there closes the step.
 */
export function openStep(db: DatabaseSync, runId: string, now: number) {
  return stmt(db, `SELECT a.id, a.agent_id AS agentId, a.trigger, a.audience,
      EXISTS (SELECT 1 FROM local_events WHERE id = a.id) AS reported,
      json_extract(m.binding, '$.folderId') AS folderId,
      max(coalesce((SELECT max(seq) ${promptsAfter('a.run_id', 'a.after_seq')}), 0),
        coalesce((SELECT seq FROM events WHERE run_id = a.run_id AND type = 'turn.completed' AND seq > a.after_seq
          AND json_extract(payload, '$.replayed') IS NULL AND json_extract(payload, '$.historical') IS NULL
          ORDER BY seq DESC LIMIT 1 OFFSET 1), 0)) AS afterSeq
    FROM managed_runs m
    CROSS JOIN managed_attempts a ON a.id = ${latestAttempt('m.agent_id', true)}
    CROSS JOIN workflow_steps s INDEXED BY idx_workflow_attempt ON s.attempt = a.id
    WHERE json_extract(m.binding, '$.runId') = ?1 AND a.run_id = ?1 AND ${unreported('?2')}
    LIMIT 1`).get(runId, now - DEFAULT_RETENTION) as OpenStep | undefined
}

type Row = Omit<ManagedAttempt, 'sessionLink'> & {
  root: string; position: number; pending: number; failed: number; waiting: number; currentTurn: number
  jobs: string | null; jobActivity: number | null; open: number; active: number
}

// Use the same indexed steps for the last ten starts and for the exact
// reviewer settling now. A recorded step outlives the recent attempt list and the report's receipts.
// `at` is the caller's clock, which decides how long a step stays open.
export function policyRuns(db: DatabaseSync, id: string, agents: {id: string}[], preparing: ReadonlyMap<string, string>,
  reviewer?: string, at = Date.now()): WorkflowRun[] {
  const roots = reviewer
    ? 'SELECT root FROM workflow_steps WHERE workflow_id=? AND attempt=? AND position=?'
    : 'SELECT root FROM workflow_steps WHERE workflow_id=? AND position=0 ORDER BY at DESC,root DESC LIMIT 10'
  const rows = stmt(db, `WITH roots AS MATERIALIZED (${roots})
    SELECT s.root, s.position, s.at, s.attempt AS id, s.trigger,
      r.id AS runId, coalesce(a.outcome,s.outcome,'interrupted') AS outcome,
      -- after_seq survives settlement, including questions detected after turn.completed.
      a.after_seq IS NOT NULL AND NOT EXISTS (${nextPrompt('a.run_id', 'a.after_seq')}) AS currentTurn,
      ${WORKFLOW_WAITING} AS waiting, es.background_job_list AS jobs, es.record_activity_at AS jobActivity,
      ${openNow('?')} AS open, r.status IN (${sqlList(ACTIVE_STATUSES)}) AS active,
      max(d.state='pending') AS pending, max(d.state='failed') AS failed
    FROM roots roots_page CROSS JOIN workflow_steps s ON s.root=roots_page.root AND s.workflow_id=?
    LEFT JOIN managed_attempts a ON a.id=s.attempt
    LEFT JOIN runs r ON r.id=coalesce(a.run_id,s.run_id)
    LEFT JOIN external_sessions es ON ${RUN_SESSION_JOIN}
    LEFT JOIN local_event_deliveries d ON d.event=s.attempt AND d.sub IN
      (SELECT sub FROM workflow_edges WHERE workflow_id=s.workflow_id AND source=s.position)
    GROUP BY s.root,s.position ORDER BY s.position`)
    .all(id, ...(reviewer ? [reviewer, agents.length - 1] : []), at - DEFAULT_RETENTION, id) as unknown as Row[]
  const now = Date.now()
  const jobsLive = (r: Row) => liveBackgroundJobs(liveJobs(r.jobs, null), iso(r.jobActivity), now).length > 0
  return Array.from(groupBy(rows, r => r.root).values(), group => {
    const first = group[0]!
    const last = group.at(-1)!
    const steps = group.map(({ id, position, trigger, at, runId, outcome }) => ({
      id, position, trigger, at, runId,
      outcome: attemptOutcome(id, outcome, preparing.get(agents[position]!.id)),
    }))
    // An open step waits for an answer in its agent's session, unless the agent still works there.
    const open = group.find(r => r.open)
    const state = group.some(r => r.failed) || steps.some(s => s.outcome === 'failed' || s.outcome === 'interrupted') ? 'failed'
      : group.some(r => r.currentTurn && (r.waiting || (r.runId && hasManagedReview(db, r.runId)))) ? 'waiting'
      : steps.some((s, i) => s.outcome === 'starting' || (s.outcome === 'handed_off' && group[i].currentTurn)) ? 'running'
      : open && (open.active || jobsLive(open)) ? 'running'
      : open || group.some(r => r.pending) ? 'waiting'
      // The last step's turn can end while the work it started in the background goes on.
      : last.currentTurn && jobsLive(last) ? 'running'
      : 'incomplete'
    return { id: first.root, at: first.at, state, ...(state === 'waiting' && open?.runId && { answerIn: open.runId }), steps }
  })
}
