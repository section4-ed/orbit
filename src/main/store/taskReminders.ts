import type { DatabaseSync } from 'node:sqlite'
import { afterCommit, onRollback, stmt } from './sqlite'

type Removal = { pending: string[]; delivered: boolean }
const listeners = new WeakMap<DatabaseSync, (removed: Removal) => void>()
const batches = new WeakMap<DatabaseSync, Removal>()

export function onTaskRemindersCleared(db: DatabaseSync, notify: (removed: Removal) => void) {
  listeners.set(db, notify)
  return () => { if (listeners.get(db) === notify) listeners.delete(db) }
}

/** Called in the task transaction. A batch of completions needs only one new alarm and one refresh per view. */
export function clearTaskReminders(db: DatabaseSync, taskId: string) {
  const pending = stmt(db, 'DELETE FROM reminders WHERE task_id = ? RETURNING id').all(taskId)
  const delivered = stmt(db, 'DELETE FROM session_notices WHERE reminder_task_id = ?').run(taskId).changes
  if (!pending.length && !delivered) return

  const current = batches.get(db)
  const batch: Removal = current ?? { pending: [], delivered: false }
  for (const row of pending) batch.pending.push(String(row.id))
  if (delivered) batch.delivered = true
  if (!current) {
    batches.set(db, batch)
    onRollback(db, () => batches.delete(db))
    afterCommit(db, () => {
      batches.delete(db)
      listeners.get(db)?.(batch)
    })
  }
}
