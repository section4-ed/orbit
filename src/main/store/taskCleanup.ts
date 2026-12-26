import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { CleanupReview, CleanupStatus } from '../../shared/taskCleanup'
import { stmt, transaction } from './sqlite'
import { closeTodo, undoEvent } from './todos'

// Start at the small upgrade snapshot, even when a user has years of completed tasks.
// An edit, a close/reopen or a new reminder after upgrade takes a task out of the review.
const FROM = `FROM task_cleanup c CROSS JOIN todos t ON t.id = c.todo_id
  WHERE t.deleted_at IS NULL AND t.origin = 'session' AND t.created_by = 'for_you'
    AND c.event_id = (SELECT id FROM todo_events WHERE todo_id = t.id ORDER BY rowid DESC LIMIT 1)
    AND ((c.batch_id IS NULL AND t.state = 'open' AND t.sent_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM reminders WHERE task_id = t.id))
      OR (c.batch_id IS NOT NULL AND t.state = 'dismissed'))`

const STALE = 'Tasks changed. Close this review and check the list again.'

export function cleanupStatus(db: DatabaseSync): CleanupStatus | undefined {
  // All rows belong to one offer or one undo batch. Keep SQLite's fast count separate from the row lookup.
  const row = stmt(db, `SELECT batch_id AS batchId, (SELECT count(*) FROM task_cleanup) AS n
    FROM task_cleanup LIMIT 1`).get()
  if (!row) return undefined
  const count = Number(row.n)
  return typeof row.batchId === 'string' ? { state: 'undo', batchId: row.batchId, count } : { state: 'offer', count }
}

export function reviewCleanup(db: DatabaseSync): CleanupReview {
  const rows = stmt(db, `SELECT t.id, t.text, t.kind, t.due_on AS dueOn, c.event_id AS event
    ${FROM} AND c.batch_id IS NULL ORDER BY t.created_at DESC, t.id`).all() as unknown as (CleanupReview['items'][number] & { event: string })[]
  if (!rows.length) throw new Error(STALE)
  return {
    token: createHash('sha256').update(JSON.stringify(rows)).digest('hex'),
    items: rows.map(({ id, text, kind, dueOn }) => ({ id, text, kind, dueOn })),
  }
}

export function keepTasks(db: DatabaseSync): void {
  stmt(db, 'DELETE FROM task_cleanup WHERE batch_id IS NULL').run()
}

export function dismissCleanup(db: DatabaseSync, token: unknown, ids: unknown, sending?: (id: string) => boolean): void {
  transaction(db, () => {
    const review = reviewCleanup(db)
    const eligible = new Set(review.items.map(item => item.id))
    if (token !== review.token || !Array.isArray(ids) || !ids.length || ids.length > eligible.size ||
        ids.some(id => !eligible.delete(id) || sending?.(id))) throw new Error(STALE)
    const batch = randomUUID()
    keepTasks(db)
    const remember = stmt(db, `INSERT INTO task_cleanup (todo_id, event_id, batch_id)
      SELECT todo_id, id, batch_id FROM todo_events WHERE todo_id = ? ORDER BY rowid DESC LIMIT 1`)
    for (const id of ids) {
      if (!closeTodo(db, id, 'chad', 'dismissed', batch, 'Tasks cleanup')) throw new Error(STALE)
      remember.run(id)
    }
  })
}

/** Undo only untouched dismissals from this review. Later user changes always win. */
export function finishCleanup(db: DatabaseSync, batch: unknown, undo: boolean): void {
  if (typeof batch !== 'string' || !batch) throw new Error(STALE)
  transaction(db, () => {
    const status = cleanupStatus(db)
    if (status?.state !== 'undo' || status.batchId !== batch) throw new Error(STALE)
    if (undo) {
      const events = stmt(db, `SELECT c.event_id AS id ${FROM} AND c.batch_id = ?`).all(batch)
      for (const event of events) undoEvent(db, String(event.id))
    }
    stmt(db, 'DELETE FROM task_cleanup WHERE batch_id = ?').run(batch)
  })
}
