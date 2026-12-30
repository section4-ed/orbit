import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { SessionBlocker } from '../../shared/thread'
import { publishBlocker } from './blockerEvents'
import { stmt, transaction } from './sqlite'

export function sessionBlockers(db: DatabaseSync, runId: string): SessionBlocker[] {
  const rows = stmt(db, `SELECT b.id, b.blocker, b.action, b.ticket, r.outcome
    FROM session_blockers b LEFT JOIN blocker_records r ON r.id = b.id WHERE b.run_id = ? ORDER BY b.rowid`)
    .all(runId) as unknown as (SessionBlocker & { outcome: string | null })[]
  return rows.map(({ outcome, ...request }) => outcome === 'uncertain'
    ? { ...request, delivery: sending.has(request.id) ? 'sending' : 'uncertain' } : request)
}

export function addBlocker(db: DatabaseSync, runId: string, request: Pick<SessionBlocker, 'blocker' | 'action' | 'ticket'>, requester = runId): boolean {
  const { blocker, action, ticket } = request
  return transaction(db, () => {
    // A resumed turn can find the prerequisite still missing before the provider confirms its prompt.
    // Replace only the open card. The original receipt still belongs to the in-flight response.
    const previous = stmt(db, 'SELECT id FROM session_blockers WHERE run_id = ? AND blocker = ? AND action = ? AND ticket = ?')
      .get(runId, blocker, action, ticket)
    if (previous) {
      const old = String(previous.id)
      if (requester !== runId || !sending.has(old) || !stmt(db, "SELECT 1 FROM blocker_records WHERE id = ? AND outcome = 'uncertain'").get(old)) return false
      stmt(db, 'DELETE FROM session_blockers WHERE id = ?').run(old)
    }
    const id = randomUUID()
    const inserted = stmt(db, `INSERT INTO session_blockers (id, run_id, blocker, action, ticket)
      SELECT ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM session_blockers WHERE run_id = ?) < 32`)
      .run(id, runId, blocker, action, ticket, runId)
    if (!inserted.changes) throw new Error('This session has 32 outstanding blockers. Review existing requests before adding more.')
    stmt(db, `INSERT INTO blocker_records (id, run_id, requester_id, native_ref, blocker, action, ticket, outcome, updated_at)
      SELECT ?, id, ?, native_ref, ?, ?, ?, 'raised', ? FROM runs WHERE id = ?`)
      .run(id, requester, blocker, action, ticket, Date.now(), runId)
    publishBlocker(db, runId, id, 'raised')
    return true
  })
}

// Synchronous claim before any provider work. A durable marker at dispatch prevents replay after a crash.
const sending = new Set<string>()

export function claimBlocker(db: DatabaseSync, runId: string, id: string, nativeRef: string) {
  if (sending.has(id)) throw new Error('Already sending this response.')
  const request = stmt(db, `SELECT blocker, action, ticket FROM blocker_records
    WHERE run_id = ? AND id = ? AND native_ref = ? AND outcome = 'raised'`)
    .get(runId, id, nativeRef) as Pick<SessionBlocker, 'blocker' | 'action' | 'ticket'> | undefined
  if (!request) throw new Error('The request changed. Check this conversation before sending again.')
  sending.add(id)
  return {
    request,
    release: () => sending.delete(id),
    dispatch: (seq: number) => {
      if (!stmt(db, `UPDATE blocker_records SET outcome = 'uncertain', message_seq = ?, updated_at = ?
        WHERE id = ? AND run_id = ? AND outcome = 'raised'`).run(seq, Date.now(), id, runId).changes)
        throw new Error('The request changed before sending.')
    },
    refused: () => {
      stmt(db, `UPDATE blocker_records SET outcome = 'raised', message_seq = NULL, updated_at = ?
        WHERE id = ? AND EXISTS (SELECT 1 FROM session_blockers WHERE id = ?)`).run(Date.now(), id, id)
    },
    finish: (outcome: 'answered' | 'resolved') => finish(db, runId, id, outcome),
  }
}

function finish(db: DatabaseSync, runId: string, id: string, outcome: 'answered' | 'resolved' | 'dismissed') {
  return transaction(db, () => {
    const removed = stmt(db, 'DELETE FROM session_blockers WHERE id = ? AND run_id = ?').run(id, runId)
    if (!removed.changes && outcome === 'dismissed') return false
    stmt(db, 'UPDATE blocker_records SET outcome = ?, updated_at = ? WHERE id = ?').run(outcome, Date.now(), id)
    publishBlocker(db, runId, id, outcome)
    return true
  })
}

export function clearBlocker(db: DatabaseSync, runId: string, id: string): boolean {
  if (sending.has(id)) throw new Error('Already sending this response.')
  return finish(db, runId, id, 'dismissed')
}

// A session sees its own requests on another session only within the existing read_session scope.
export function blockerHistory(db: DatabaseSync, runId: string, caller: string) {
  const fields = 'SELECT id, blocker, action, ticket, outcome, updated_at FROM blocker_records WHERE run_id = ?'
  const page = ' ORDER BY updated_at DESC LIMIT 32'
  const records = runId === caller
    ? stmt(db, fields + page).all(runId)
    : stmt(db, fields + ' AND requester_id = ?' + page).all(runId, caller)
  return records.map(row => row.outcome === 'uncertain' && sending.has(String(row.id)) ? { ...row, outcome: 'sending' } : row)
}
