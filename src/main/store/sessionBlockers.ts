import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { SessionBlocker } from '../../shared/thread'
import { stmt } from './sqlite'

export function sessionBlockers(db: DatabaseSync, runId: string): SessionBlocker[] {
  return stmt(db, 'SELECT id, blocker, action, ticket FROM session_blockers WHERE run_id = ? ORDER BY rowid')
    .all(runId) as unknown as SessionBlocker[]
}

export function addBlocker(db: DatabaseSync, runId: string, request: Omit<SessionBlocker, 'id'>): boolean {
  const { blocker, action, ticket } = request
  const inserted = stmt(db, `INSERT INTO session_blockers (id, run_id, blocker, action, ticket)
    SELECT ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM session_blockers WHERE run_id = ?) < 32
    ON CONFLICT(run_id, blocker, action, ticket) DO NOTHING`).run(randomUUID(), runId, blocker, action, ticket, runId)
  if (inserted.changes) return true
  if (stmt(db, 'SELECT 1 FROM session_blockers WHERE run_id = ? AND blocker = ? AND action = ? AND ticket = ?')
    .get(runId, blocker, action, ticket)) return false
  throw new Error('This session has 32 outstanding blockers. Review existing requests before adding more.')
}

export function clearBlocker(db: DatabaseSync, runId: string, id: string): boolean {
  return !!stmt(db, 'DELETE FROM session_blockers WHERE id = ? AND run_id = ?').run(id, runId).changes
}
