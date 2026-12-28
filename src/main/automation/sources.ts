import { isAbsolute, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { SESSION_ID } from '../../shared/orbitLinks'
import { directoryIdentity } from '../paths'
import { stmt } from '../store/sqlite'

export function folderIdentity(folder: string | null | undefined) {
  try { return folder ? directoryIdentity(folder) : null } catch { return null }
}

export function sessionSource(db: DatabaseSync, id: string) {
  // The supervisor records this local identity immediately before native creation and invalidates it
  // on a changed resume. A run row alone is never evidence of where the provider actually started.
  const row = stmt(db, `SELECT r.folder, f.directory FROM runs r JOIN tracker_run_folders f ON f.run_id = r.id
    WHERE r.id = ? AND r.origin = 'orbit'`).get(id)
  if (typeof row?.directory === 'string' && typeof row.folder === 'string' && folderIdentity(row.folder) === row.directory)
    return { folder: row.folder, scope: row.directory }
}

function projectFolder(folder: string | null | undefined): string | undefined {
  // Keep the stored spelling. A differently spelled folder must never match an approval.
  if (folder && folder !== '/' && !folder.includes('\0') && isAbsolute(folder) && resolve(folder) === folder) return folder
}

// A sent task belongs to the folder that took the work. Otherwise use its recorded source or its group's fallback.
function taskFolder(db: DatabaseSync, id: string): string | undefined {
  const row = stmt(db, `SELECT CASE WHEN t.run_id IS NOT NULL AND sent.status IS NOT 'failed' THEN sent.folder
      ELSE coalesce(ti.folder, e.folder, filed.folder, g.folder) END AS folder
    FROM todos t
    LEFT JOIN runs sent ON sent.id = t.run_id
    LEFT JOIN todo_inputs ti ON ti.native_ref = t.source_ref AND ti.turn_key = t.source_turn AND ti.provider = t.source_provider
    LEFT JOIN external_sessions e ON e.provider = t.source_provider AND e.native_ref = t.source_ref
    LEFT JOIN runs filed ON filed.id = e.run_id
    LEFT JOIN task_groups g ON g.id = t.group_id AND g.deleted_at IS NULL
    WHERE t.id = ? AND t.deleted_at IS NULL`).get(id) as { folder: string | null } | undefined
  return projectFolder(row?.folder)
}

/** The current explicit project for a typed source. The source may be selected before it completes. */
export function sourceFolder(db: DatabaseSync, topic: string, source: string): string | undefined {
  const colon = source.indexOf(':')
  const kind = source.slice(0, colon)
  const id = source.slice(colon + 1)
  if (colon <= 0 || !SESSION_ID.test(id)) return undefined

  if (topic === 'task.completed' && kind === 'task') return taskFolder(db, id)
  if (topic === 'shift.item.completed' && kind === 'shift-item') {
    const row = stmt(db, 'SELECT folder FROM shift_items WHERE id = ? AND removed_at IS NULL').get(id) as { folder: string } | undefined
    return projectFolder(row?.folder)
  }
  if (topic === 'shift.completed' && kind === 'shift') {
    const row = stmt(db, `SELECT min(folder) AS folder FROM shift_items
      WHERE shift_run_id = ? AND removed_at IS NULL HAVING min(folder) = max(folder)`).get(id) as { folder: string } | undefined
    return projectFolder(row?.folder)
  }
}
