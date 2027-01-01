import { isAbsolute, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { PUBLIC_EVENTS, type PublicTopic } from '../../shared/automation'
import { decisionOf } from '../../shared/managedWorkflows'
import { SESSION_ID } from '../../shared/orbitLinks'
import { directoryIdentity } from '../paths'
import { taskProjects } from '../store/eventSourceIndex'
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

function taskFolder(db: DatabaseSync, id: string): string | undefined {
  const row = stmt(db, taskProjects() + ' AND t.id = ?').get(id) as { folder: string | null } | undefined
  return projectFolder(row?.folder)
}

// One wire format per source kind. The owner still verifies the live identity and approval.
export function sourceId(topic: PublicTopic, source: string) {
  const kind = PUBLIC_EVENTS[topic].sourceKind
  if (kind === 'night') return source === 'night:schedule' ? 'schedule' : undefined
  const prefix = kind === 'agent' ? '' : kind + ':'
  if (!source.startsWith(prefix)) return
  // A workflow source also names the choice.
  const id = kind === 'workflow' ? decisionOf(source)?.workflow ?? '' : source.slice(prefix.length)
  return SESSION_ID.test(id) ? id : undefined
}

/** The current explicit project for a typed source. The source may be selected before it completes. */
export function sourceFolder(db: DatabaseSync, topic: PublicTopic, source: string): string | undefined {
  const kind = PUBLIC_EVENTS[topic].sourceKind
  const id = sourceId(topic, source)
  if (!id) return

  if (kind === 'task') return taskFolder(db, id)
  if (kind === 'shift-item') {
    const row = stmt(db, 'SELECT folder FROM shift_items WHERE id = ? AND removed_at IS NULL').get(id) as { folder: string } | undefined
    return projectFolder(row?.folder)
  }
  if (kind === 'shift') {
    const row = stmt(db, `SELECT min(folder) AS folder FROM shift_items
      WHERE shift_run_id = ? AND removed_at IS NULL HAVING min(folder) = max(folder)`).get(id) as { folder: string } | undefined
    return projectFolder(row?.folder)
  }
}
