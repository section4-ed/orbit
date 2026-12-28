import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isRecord, isUuid } from '../../shared/guards'
import { acceptDaySnapshot, dayAccountKey, type DaySnapshot } from '../../shared/planDay'
import { alignDayAccount } from '../../shared/planStorage'
import { CALENDAR_KEY, calendarReader } from '../agents/calendar'
import { readPlanDay, writePlanDay } from '../store/planDay'
import { stmt } from '../store/sqlite'
import { publishPrivate } from './dispatch'

export const CALENDAR_SNAPSHOT_READY = 'calendar.snapshot.ready'

const fingerprint = (snapshot: DaySnapshot) => createHash('sha256').update(JSON.stringify(snapshot)).digest('hex')

/** Call after the approved, confirmed managed turn passed Calendar's existing validation, inside its settlement transaction. */
export function publishCalendarSnapshot(db: DatabaseSync, attemptId: string, bindingToken: string, snapshot: DaySnapshot): void {
  if (snapshot.coverage !== 'complete' || snapshot.evidence.length) return
  publishPrivate(db, CALENDAR_SNAPSHOT_READY, attemptId, JSON.stringify({ attemptId, bindingToken, fingerprint: fingerprint(snapshot) }))
}

/** The private registry calls this in its claim transaction. The reference contains no calendar content. */
export function consumeCalendar(db: DatabaseSync, resultRef: string): void {
  if (resultRef.length > 300) return
  let ref: unknown
  try { ref = JSON.parse(resultRef) } catch { return }
  if (!isRecord(ref) || !isUuid(ref.attemptId) || !isUuid(ref.bindingToken) ||
      typeof ref.fingerprint !== 'string' || !/^[a-f\d]{64}$/.test(ref.fingerprint)) return

  const attempt = stmt(db, `SELECT a.at, a.run_id AS runId, a.after_seq AS afterSeq,
      json_extract(m.binding, '$.enabledAt') AS enabledAt
    FROM managed_attempts a JOIN managed_runs m ON m.agent_id = a.agent_id
    WHERE a.id = ? AND a.outcome = 'completed' AND a.after_seq IS NOT NULL
      AND a.agent_id = (SELECT value FROM settings WHERE key = ?)
      AND a.run_id = json_extract(m.binding, '$.runId')
      AND a.dispatch_token = ? AND a.dispatch_token = json_extract(m.binding, '$.token')
      AND json_extract(m.binding, '$.enabledAt') <= a.at`).get(ref.attemptId, CALENDAR_KEY, ref.bindingToken) as
    { at: number; runId: string; afterSeq: number; enabledAt: number } | undefined
  if (!attempt) return

  const reader = calendarReader(db, Date.now())
  if (!reader.current(attempt.at)) return
  const record = readPlanDay(db)
  if (!record) throw new Error('Saved Plan has not been migrated.')
  const { data } = record
  const previous = data.accounts.find(account => account.key === data.active)
  if (previous?.offline || (!previous && data.accounts.length)) return
  const answer = reader.read(attempt.runId, attempt.afterSeq)
  if (!answer?.dataOnly || answer.snapshot.coverage !== 'complete' ||
      answer.snapshot.capturedAt < Math.floor(attempt.at / 1000) * 1000 || fingerprint(answer.snapshot) !== ref.fingerprint) return

  const snapshot = alignDayAccount(answer.snapshot, data)
  const key = dayAccountKey(snapshot.account)
  if (previous && previous.key !== key) return
  const revoked = data.revoked.find(item => item.key === key)
  if (revoked && (snapshot.capturedAt <= revoked.at || (!previous && attempt.enabledAt <= revoked.at))) return
  if (previous?.snapshots.some(item => item.day === snapshot.day && item.zone === snapshot.zone && item.capturedAt >= snapshot.capturedAt)) return

  const origin = previous ?? (revoked && { key, label: snapshot.account.label, identities: revoked.identities, snapshots: [], excluded: [], offline: false })
  const account = acceptDaySnapshot(origin, snapshot, new Set(previous?.excluded), randomUUID)
  const accounts = previous ? data.accounts.map(item => item === previous ? account : item) : [account]
  writePlanDay(db, record.revision, { ...data, active: key, accounts })
}
