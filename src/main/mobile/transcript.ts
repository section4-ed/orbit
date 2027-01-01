import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Run } from '../../shared/types'
import { stmt } from '../store/db'
import { instructionColumn, messageDetail, messageExcerpt, mobileText, type MessageDetail } from './message'
import { imageReferences } from './images'
import { threadTickets } from './tickets'

const limit = 12

// Apply the same exclusion before limiting the window and when acknowledging its newest answer.
// Both sides seek by (run_id, type, seq). A dismissal alone says nothing about dispatch.
export const visibleMessage = `events.type = 'message' AND NOT EXISTS (
  SELECT 1 FROM events d WHERE d.run_id = events.run_id AND d.type = 'delivery.resolved'
    AND d.seq > events.seq AND json_extract(d.payload, '$.withheldMessageSeq') = events.seq
)`

function displayMessage(session: string, revision: number | undefined, seq: number, payload: string, first: unknown) {
  const event = JSON.parse(payload)
  const { role, images } = event
  if ((role !== 'user' && role !== 'assistant') || typeof event.text !== 'string') return
  const text = mobileText(event, first)
  if (!text && !images?.length) return
  const { message, markdown } = messageExcerpt(text, role === 'assistant')
  const photos = imageReferences(session, revision, seq, images)
  let detail = messageDetail(role, markdown, images)
  if (photos) {
    detail = { ...detail, photos }
    if (Buffer.byteLength(JSON.stringify(detail)) > 12_000) detail = { photos }
  }
  const detailBytes = detail ? Buffer.byteLength(JSON.stringify(detail)) : 0
  const bytes = Buffer.byteLength(JSON.stringify(message)) + 24
  // Never retain the full payload, or a Markdown tree too large to send.
  const finalAnswer = role === 'assistant' && (event.final === true || event.final === 1) && event.historical == null
  return { seq, key: String(seq), role, message, bytes, detail: detailBytes <= 12_000 ? detail : null, detailBytes, finalAnswer }
}

/** One connection, one conversation, at most twelve clipped messages. Only the
 * append-only log is reusable. Check access and construct live controls on every read. */
export function transcriptWindow() {
  let scope: string | undefined
  let nonce = ''
  let latest = 0
  let cache = new Map<number, ReturnType<typeof displayMessage>>()
  const clear = () => {
    scope = undefined
    latest = 0
    cache.clear()
  }
  function read<T extends { session: string }>(db: DatabaseSync, run: Run, revision: number | undefined,
    page: T, request: Record<string, unknown>, resultProof?: (seq: number) => string | undefined) {
    const identity = JSON.stringify([page.session, run.id, run.nativeRef, revision])
    if (scope !== identity) {
      clear()
      scope = identity
      nonce = randomUUID()
    }
    // A cancellation may follow a message the phone already cached. On either change,
    // refill the visible window by key, fetching only excerpts missing from the cache.
    const tail = stmt(db, `SELECT max(
      coalesce((SELECT max(seq) FROM events WHERE run_id = ? AND type = 'message'), 0),
      coalesce((SELECT max(seq) FROM events WHERE run_id = ? AND type = 'delivery.resolved'), 0)
    ) AS seq`).get(run.id, run.id)
    if (tail && Number(tail.seq) > latest) {
      const keys = stmt(db, `SELECT seq FROM events WHERE run_id = ? AND ${visibleMessage}
        ORDER BY seq DESC LIMIT ${limit}`).all(run.id).map(row => Number(row.seq))
      const missing = keys.filter(seq => !cache.has(seq))
      if (missing.length) {
        const updates = stmt(db, `SELECT seq, payload, ${instructionColumn} FROM events
          WHERE run_id = ? AND seq IN (SELECT value FROM json_each(?))`).all(run.id, JSON.stringify(missing))
        for (const row of updates) {
          const seq = Number(row.seq)
          cache.set(seq, displayMessage(page.session, revision, seq, String(row.payload), row.first))
        }
      }
      cache = new Map(keys.map(seq => [seq, cache.get(seq)]))
      latest = Number(tail.seq)
    }
    const rows = [...cache.values()]
    const messages: string[] = []
    const roles: string[] = []
    const details: (MessageDetail | null)[] = []
    const keys: string[] = []
    const track = request.trackTranscript === true
    const head = rows[0]
    const resultSeenToken = head?.finalAnswer ? resultProof?.(head.seq) : undefined
    const full = { ...page, messages, roles, details, lastMessage: null as string | null,
      ...(resultSeenToken ? { resultSeenToken } : {}),
      ...(track ? { messageKeys: keys, transcriptDigest: ' '.repeat(43) } : {}) }
    let remaining = 64_000 - Buffer.byteLength(JSON.stringify(full)) - 24
    if (remaining < 0) return { status: 'denied' as const }
    for (const row of rows) {
      if (!row) continue
      const base = row.bytes + (track ? row.key.length + 3 : 0)
      if (base > remaining) break
      const detail = row.detail && row.detailBytes <= remaining - base ? row.detail : null
      remaining -= base + (detail ? row.detailBytes : 0)
      full.lastMessage ??= row.key
      messages.unshift(row.message)
      roles.unshift(row.role)
      details.unshift(detail)
      keys.unshift(row.key)
    }
    if (resultSeenToken && full.lastMessage !== head?.key) delete full.resultSeenToken
    // A control may change how many rows or which details fit. A new
    // connection, session or grant always requires a fresh full window.
    if (track) {
      const transcriptDigest = createHash('sha256').update(JSON.stringify([nonce, keys, details.map(Boolean)])).digest('base64url')
      if (request.transcriptDigest === transcriptDigest) {
        const short = { ...page, ...(full.resultSeenToken ? { resultSeenToken: full.resultSeenToken } : {}),
          lastMessage: full.lastMessage, transcriptDigest, transcriptUnchanged: true }
        return { ...short, tickets: threadTickets(db, run, short, remaining) }
      }
      full.transcriptDigest = transcriptDigest
    }
    return { ...full, tickets: threadTickets(db, run, full, remaining) }
  }
  return { read, clear }
}
