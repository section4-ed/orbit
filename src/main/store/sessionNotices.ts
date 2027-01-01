import type { DatabaseSync } from 'node:sqlite'
import type { SendingId } from '../../shared/sending'
import type { SessionNotice } from '../notices'
import { stmt } from './sqlite'

/** The most notifications listed in the bell and the size of one footer batch. */
export const MAX_NOTIFICATIONS = 50

/** A notice the bell keeps (session_notices), from when. A sending notice names its setting (SendingId) and waits to be shown on the desktop. */
export type KeptNotice = SessionNotice & { at: number; sending?: SendingId; reminderId?: string; reminderTaskId?: string | null }

/** Keeps a notice in the bell, unread, letting the oldest past MAX_NOTIFICATIONS go. Run inside a transaction. */
export function keepNotice(db: DatabaseSync, notice: KeptNotice): void {
  stmt(db, `INSERT INTO session_notices (title, body, session, link, created_at, needs_you, sending, shown, reminder_id, reminder_task_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    notice.title,
    notice.body,
    notice.session,
    notice.link,
    notice.at,
    notice.needsYou ? 1 : 0,
    notice.sending ?? null,
    notice.sending ? 0 : 1,
    notice.reminderId ?? null,
    notice.reminderTaskId ?? null,
  )
  // One insert displaces at most one entry. Pending footer messages survive bell eviction.
  const oldest = stmt(db, `SELECT id, needs_you, reminder_id, footer_dismissed FROM session_notices
    WHERE footer_only = 0 ORDER BY created_at DESC, id DESC LIMIT 1 OFFSET ?`).get(MAX_NOTIFICATIONS)
  if (!oldest) return
  if (!oldest.footer_dismissed && (oldest.needs_you || oldest.reminder_id != null)) {
    stmt(db, 'UPDATE session_notices SET footer_only = 1 WHERE id = ?').run(oldest.id!)
  } else stmt(db, 'DELETE FROM session_notices WHERE id = ?').run(oldest.id!)
}
