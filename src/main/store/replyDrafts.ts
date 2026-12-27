import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { validReplyText, type ReplyDraft } from '../../shared/thread'
import { afterCommit, stmt, transaction } from './sqlite'

interface Owner { id: string }

/** Empty revisions fence stale saves but never take part in discovery. */
export function listReplyDrafts(db: DatabaseSync, ids?: readonly string[]): (ReplyDraft & { id: string })[] {
  const rows = ids === undefined
    ? stmt(db, "SELECT run_id AS id, revision, text FROM reply_drafts WHERE text <> ''").all()
    : stmt(db, `SELECT run_id AS id, revision, text FROM reply_drafts
        WHERE text <> '' AND run_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids))
  return rows.flatMap(row => {
    const text = String(row.text)
    return text.trim() ? [{ id: String(row.id), revision: String(row.revision), text }] : []
  })
}

// One in-flight delivery per saved revision, shared by the Mac and phone.
// A new edit gets its own revision and remains editable during delivery.
const sending = new WeakMap<DatabaseSync, Set<string>>()
export function reserveReplyDraft(db: DatabaseSync, run: Owner, revision: string, text: unknown, trimmed = false) {
  const pending = sending.get(db) ?? new Set<string>()
  const key = JSON.stringify([run.id, revision])
  const saved = readReplyDraft(db, run)
  if (pending.has(key) || saved.revision !== revision || (trimmed ? saved.text.trim() : saved.text) !== text) return
  sending.set(db, pending)
  pending.add(key)
  return () => { pending.delete(key) }
}

// Settlement never creates a draft or reads a later editor's text.
export function replaceReplyDraft(db: DatabaseSync, run: Owner, expected: string, text: string,
  changed?: (runId: string, revision: string) => void): string | undefined {
  if (!validReplyText(text)) throw new Error('Invalid reply draft')
  const revision = randomUUID()
  const result = stmt(db, 'UPDATE reply_drafts SET revision = ?, text = ? WHERE run_id = ? AND revision = ? AND text <> ?')
    .run(revision, text, run.id, expected, text)
  if (!result.changes) return
  if (changed) afterCommit(db, () => changed(run.id, revision))
  return revision
}

export function readReplyDraft(db: DatabaseSync, run: Owner): ReplyDraft
export function readReplyDraft(db: DatabaseSync, run: Owner, known: string): ReplyDraft | undefined
export function readReplyDraft(db: DatabaseSync, run: Owner, known?: string): ReplyDraft | undefined {
  const row = stmt(db, `SELECT revision, CASE WHEN revision <> ? THEN text END AS text
    FROM reply_drafts WHERE run_id = ?`).get(known ?? '', run.id)
  const revision = row ? String(row.revision) : 'empty'
  if (revision !== known) return { revision, text: row ? String(row.text) : '' }
}

// Keep an empty revision after deletion. Going back to the initial token
// would let an offline copy from before the first save resurrect a sent reply.
export function saveReplyDraft(db: DatabaseSync, run: Owner, expected: string, text: unknown,
  changed?: (runId: string, revision: string) => void): ReplyDraft {
  if (!validReplyText(text)) throw new Error('Invalid reply draft')
  return transaction(db, () => {
    const current = readReplyDraft(db, run)
    if (current.revision !== expected || current.text === text) return current
    const revision = randomUUID()
    stmt(db, `INSERT INTO reply_drafts(run_id, revision, text) VALUES (?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET revision = excluded.revision, text = excluded.text`)
      .run(run.id, revision, text)
    if (changed) afterCommit(db, () => changed(run.id, revision))
    return { revision, text }
  })
}
