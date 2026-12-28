import type { DatabaseSync } from 'node:sqlite'
import type { Delivery, Subscription } from '../../../packages/events'
import { isRecord, isUuid } from '../../shared/guards'
import { localMinute, nextWorkdayStart, previousWorkdayStart } from '../../shared/schedule'
import { stmt, transaction } from '../store/sqlite'

export type ReportRule = import('../../shared/automation').ReportWindow

const TOPIC = 'agent.output.ready'
const DEADLINE_BATCH = 32
export const RECEIVER_BUSY = 'Receiving agent is busy.'
const PARKED = 'Waiting for the other reports.'
const EXPIRED = 'The report window closed.'
const SUPERSEDED = 'A newer report replaced this delivery.'
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6]
const DAY_MS = 86_400_000

const schema = `
  CREATE TABLE IF NOT EXISTS report_groups (
    id TEXT PRIMARY KEY NOT NULL,
    rule TEXT NOT NULL,
    scope TEXT NOT NULL,
    target TEXT NOT NULL,
    approved_at INTEGER NOT NULL,
    due INTEGER NOT NULL,
    cancelled INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX IF NOT EXISTS report_group_deadlines ON report_groups (due, id) WHERE cancelled = 0;
  CREATE TABLE IF NOT EXISTS report_group_members (
    sub TEXT PRIMARY KEY NOT NULL,
    group_id TEXT NOT NULL REFERENCES report_groups(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    row_id INTEGER,
    UNIQUE (group_id, position)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS report_group_inputs (
    row_id INTEGER PRIMARY KEY REFERENCES local_event_deliveries(rowId) ON DELETE CASCADE,
    sub TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    published_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS report_group_latest ON report_group_inputs (sub, published_at DESC, row_id DESC, started_at);
  CREATE TABLE IF NOT EXISTS report_clock (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    at INTEGER NOT NULL
  ) STRICT;
  INSERT OR IGNORE INTO report_clock VALUES (1, 0);

  -- Index only the receipt and its original times. The result reference stays in the bus.
  CREATE TRIGGER IF NOT EXISTS index_report_input AFTER INSERT ON local_event_deliveries
    WHEN EXISTS (
      SELECT 1 FROM report_group_members m JOIN report_groups g ON g.id = m.group_id
      WHERE m.sub = NEW.sub AND g.cancelled = 0
    )
    BEGIN
      INSERT INTO report_group_inputs (row_id, sub, started_at, published_at)
      SELECT NEW.rowId, NEW.sub, a.at, json_extract(e.resultRef, '$.publishedAt')
      FROM local_events e JOIN managed_attempts a ON a.id = e.id AND a.agent_id = e.source AND a.folder_id = e.scope
      WHERE e.id = NEW.event AND e.topic = 'agent.output.ready'
        AND CASE WHEN json_valid(e.resultRef) THEN
          typeof(json_extract(e.resultRef, '$.publishedAt')) = 'integer'
          AND json_extract(e.resultRef, '$.publishedAt') BETWEEN a.at AND 9007199254740991
        END;
    END;

  CREATE TRIGGER IF NOT EXISTS cancel_report_group AFTER DELETE ON local_event_subscriptions
    WHEN EXISTS (SELECT 1 FROM report_group_members WHERE sub = OLD.id)
    BEGIN
      UPDATE local_event_deliveries SET state = 'failed', reason = 'unsubscribed',
        finishedAt = MAX((SELECT at FROM report_clock WHERE singleton = 1), CAST(unixepoch('subsec') * 1000 AS INTEGER))
      WHERE state = 'pending' AND sub IN (
        SELECT m.sub FROM report_group_members m JOIN report_groups g ON g.id = m.group_id
        WHERE g.cancelled = 0 AND m.group_id = (SELECT group_id FROM report_group_members WHERE sub = OLD.id)
      );
      DELETE FROM report_group_inputs WHERE sub IN (
        SELECT m.sub FROM report_group_members m JOIN report_groups g ON g.id = m.group_id
        WHERE g.cancelled = 0 AND m.group_id = (SELECT group_id FROM report_group_members WHERE sub = OLD.id)
      );
      UPDATE report_groups SET cancelled = 1 WHERE cancelled = 0 AND id =
        (SELECT group_id FROM report_group_members WHERE sub = OLD.id);
      -- Keep the membership of a partially deleted group so a surviving edge cannot run on its own.
      DELETE FROM report_groups WHERE id = (SELECT group_id FROM report_group_members WHERE sub = OLD.id)
        AND NOT EXISTS (
          SELECT 1 FROM report_group_members m JOIN local_event_subscriptions s ON s.id = m.sub
          WHERE m.group_id = report_groups.id
        );
    END;
`

type Group = {
  id: string
  rule: string
  scope: string
  target: string
  approved_at: number
  due: number
  cancelled: number
}

type Member = {
  sub: string
  row_id: number | null
  scope: string | null
  source: string | null
  topic: string | null
  target: string | null
}

// The bus outlives the ten-entry agent history. A history change between preparation
// and claim still invalidates the snapshot, even though a later preparation can use the receipt.
type Input = Delivery & { retainedStart?: number | null }
const readDelivery = `
  SELECT d.rowId, d.event, d.sub, e.scope, e.source, e.topic, d.target, e.resultRef,
         d.state, d.attempt, d.reason, d.due, d.retries, d.finishedAt, a.at AS retainedStart
  FROM local_event_deliveries d JOIN local_events e ON e.id = d.event
  LEFT JOIN managed_attempts a ON a.id = e.id AND a.agent_id = e.source AND a.folder_id = e.scope
  WHERE d.rowId = ?`

function sameDelivery(saved: Input, input: Input): boolean {
  return (input.retainedStart === undefined || saved.retainedStart === input.retainedStart) &&
    saved.rowId === input.rowId && saved.event === input.event && saved.sub === input.sub &&
    saved.target === input.target && saved.scope === input.scope && saved.source === input.source &&
    saved.topic === input.topic && saved.resultRef === input.resultRef && saved.state === input.state &&
    saved.attempt === input.attempt && saved.due === input.due && saved.retries === input.retries &&
    saved.reason === input.reason && saved.finishedAt === input.finishedAt
}

export function initializeReports(db: DatabaseSync): void {
  transaction(db, () => db.exec(schema))
}

function highWater(db: DatabaseSync, now: number): number {
  stmt(db, 'UPDATE report_clock SET at = ? WHERE singleton = 1 AND at < ?').run(now, now)
  return stmt(db, 'SELECT at FROM report_clock WHERE singleton = 1').get()!.at as number
}

function deadlineAfter({ deadline, days, timeZone }: ReportRule, at: number): number {
  const due = nextWorkdayStart({ days, start: deadline, end: deadline, timeZone }, at)
  if (due === null) throw new Error('The report rule needs a scheduled deadline.')
  return due
}

export function approveReports(db: DatabaseSync, subs: string[], rule: ReportRule, now: number): void {
  if (!db.isTransaction) throw new Error('Report approval requires a caller transaction.')
  if (subs.length < 1 || subs.length > 8 || subs.length !== rule.sources.length ||
      new Set(subs).size !== subs.length || new Set(rule.sources).size !== subs.length || !subs.every(isUuid))
    throw new Error('Expected one distinct report subscription per source.')

  const lookup = stmt(db, 'SELECT id, scope, source, topic, target FROM local_event_subscriptions WHERE id = ?')
  const edges = subs.map(sub => lookup.get(sub) as Subscription | undefined)
  const first = edges[0]
  if (!first || first.scope === 'internal' || !isUuid(first.target) ||
      !edges.every((edge, i) => edge?.source === rule.sources[i] && edge.topic === TOPIC &&
        edge.scope === first.scope && edge.target === first.target))
    throw new Error('Report subscriptions must match the approved sources, project and receiver.')

  const at = highWater(db, now)
  stmt(db, 'INSERT INTO report_groups (id, rule, scope, target, approved_at, due) VALUES (?, ?, ?, ?, ?, ?)')
    .run(first.id, JSON.stringify(rule), first.scope, first.target, at, deadlineAfter(rule, at))
  const insert = stmt(db, 'INSERT INTO report_group_members (sub, group_id, position) VALUES (?, ?, ?)')
  subs.forEach((sub, i) => insert.run(sub, first.id, i))
}

function groupFor(db: DatabaseSync, sub: string): Group | undefined {
  return stmt(db, `
    SELECT g.* FROM report_group_members m JOIN report_groups g ON g.id = m.group_id WHERE m.sub = ?`).get(sub) as
    Group | undefined
}

function membersOf(db: DatabaseSync, id: string): Member[] {
  return stmt(db, `
    SELECT m.sub, m.row_id, s.scope, s.source, s.topic, s.target
    FROM report_group_members m LEFT JOIN local_event_subscriptions s ON s.id = m.sub
    WHERE m.group_id = ? ORDER BY m.position`).all(id) as Member[]
}

export function reportGroup(db: DatabaseSync, sub: string): { subs: string[]; rule: ReportRule; due: number } | undefined {
  const group = groupFor(db, sub)
  if (group) return { subs: membersOf(db, group.id).map(member => member.sub), rule: JSON.parse(group.rule), due: group.due }
}

export function nextReportDeadline(db: DatabaseSync): number | null {
  return (stmt(db, 'SELECT due FROM report_groups WHERE cancelled = 0 ORDER BY due, id LIMIT 1').get()?.due as number | undefined) ?? null
}

function advance(db: DatabaseSync, group: Group, rule: ReportRule): void {
  stmt(db, 'UPDATE report_groups SET due = ? WHERE id = ?').run(deadlineAfter(rule, group.due), group.id)
  stmt(db, 'UPDATE report_group_members SET row_id = NULL WHERE group_id = ?').run(group.id)
}

function failRow(db: DatabaseSync, rowId: number, now: number, reason: string): void {
  stmt(db, `
    UPDATE local_event_deliveries SET state = 'failed', reason = ?, finishedAt = ?
    WHERE rowId = ? AND state = 'pending'`).run(reason, now, rowId)
}

export function drainReports(db: DatabaseSync, now: number, miss: (sub: string) => void): void {
  transaction(db, () => {
    const at = highWater(db, now)
    const groups = stmt(db, `
      SELECT * FROM report_groups WHERE cancelled = 0 AND due <= ? ORDER BY due, id LIMIT ?`).all(at, DEADLINE_BATCH) as Group[]
    for (const group of groups) {
      const rule: ReportRule = JSON.parse(group.rule)
      const members = membersOf(db, group.id)
      if (liveMembers(group, rule, members)) miss(group.id)
      for (const { row_id } of members) if (row_id !== null) failRow(db, row_id, at, EXPIRED)
      advance(db, group, rule)
    }
  })
}

function liveMembers(group: Group, rule: ReportRule, members: Member[]): boolean {
  return !group.cancelled && members.length === rule.sources.length &&
    members.every((m, i) => m.source === rule.sources[i] && m.topic === TOPIC &&
      m.scope === group.scope && m.target === group.target)
}

const localDate = (at: number, zone: string) => localMinute(at, zone).slice(0, 10)

function startOfDate(due: number, date: string, timeZone: string): number {
  const midnight = previousWorkdayStart({ days: EVERY_DAY, start: '00:00', end: '00:00', timeZone }, due)!
  // The schedule helper can place a repeated midnight at its second occurrence. Use the
  // offset from the previous day to also consider the first occurrence for report evidence.
  const sample = midnight - DAY_MS
  const offset = Date.parse(localMinute(sample, timeZone) + ':00Z') - sample
  const earlier = Date.parse(date + 'T00:00:00Z') - offset
  return earlier < midnight && localMinute(earlier, timeZone) === date + 'T00:00' ? earlier : midnight
}

function occurrence(db: DatabaseSync, group: Group, rule: ReportRule, now: number, at: number) {
  if (group.cancelled || now < group.approved_at || at >= group.due) return
  const date = localDate(group.due, rule.timeZone)
  if (localDate(now, rule.timeZone) !== date) return
  const members = membersOf(db, group.id)
  if (!liveMembers(group, rule, members)) return
  return { group, rule, members, date, start: Math.max(startOfDate(group.due, date, rule.timeZone), group.approved_at) }
}

type Occurrence = NonNullable<ReturnType<typeof occurrence>>

function evidence(db: DatabaseSync, delivery: Input, { group, rule, date }: Occurrence, now: number): number | undefined {
  if (delivery.state !== 'pending' || delivery.scope !== group.scope ||
      delivery.target !== group.target || delivery.topic !== TOPIC) return
  let ref: unknown
  try { ref = JSON.parse(delivery.resultRef) } catch { return }
  const published = isRecord(ref) && ref.publishedAt
  if (typeof published !== 'number' || !Number.isSafeInteger(published) ||
      published < group.approved_at || published > now ||
      localDate(published, rule.timeZone) !== date) return
  // The insertion trigger verifies the originating attempt, source and folder before indexing.
  const start = stmt(db, 'SELECT started_at FROM report_group_inputs WHERE row_id = ? AND sub = ? AND published_at = ?')
    .get(delivery.rowId, delivery.sub, published)?.started_at
  if (typeof start === 'number' && (delivery.retainedStart == null || start === delivery.retainedStart) &&
      start >= group.approved_at && start <= published &&
      localDate(start, rule.timeZone) === date) return published
}

function latest(db: DatabaseSync, slot: Occurrence, member: Member): number | undefined {
  // Include terminal receipts in the ordering. A failed correction must not revive the report it replaced.
  return stmt(db, `
    SELECT row_id FROM report_group_inputs
    WHERE sub = ? AND published_at >= ? AND published_at < ? AND started_at >= ?
    ORDER BY published_at DESC, row_id DESC LIMIT 1`).get(member.sub, slot.start, slot.group.due, slot.start)?.row_id as
    number | undefined
}

function selected(db: DatabaseSync, slot: Occurrence, now: number, current?: Delivery): Delivery[] | undefined {
  const read = stmt(db, readDelivery)
  const rows: Delivery[] = []
  for (const member of slot.members) {
    if (member.sub === current?.sub) {
      rows.push(current)
      continue
    }
    const rowId = latest(db, slot, member)
    if (rowId === undefined) return
    const row = read.get(rowId) as Delivery | undefined
    if (!row || row.sub !== member.sub || row.source !== member.source ||
        (row.due > now && (member.row_id !== rowId || row.reason !== PARKED)) ||
        evidence(db, row, slot, now) === undefined) return
    rows.push(row)
  }
  return rows
}

export function prepareReports(db: DatabaseSync, delivery: Delivery, now: number): Delivery[] | undefined {
  return transaction(db, () => {
    const at = highWater(db, now)
    const saved = stmt(db, readDelivery).get(delivery.rowId) as Delivery | undefined
    if (!saved || saved.state !== 'pending' || saved.due > now || !sameDelivery(saved, delivery)) return
    const group = groupFor(db, saved.sub)
    if (!group) return
    const rule: ReportRule = JSON.parse(group.rule)
    // A bounded deadline pass may still be catching up. Preserve receipts for today's open
    // window until its turn arrives, so a restart cannot discard a report before that window opens.
    if (!group.cancelled && group.due <= at) {
      const today = localDate(now, rule.timeZone)
      if (localDate(group.due, rule.timeZone) < today && localDate(deadlineAfter(rule, at), rule.timeZone) === today) return
    }
    const slot = occurrence(db, group, rule, now, at)
    const member = slot?.members.find(item => item.sub === saved.sub)
    const published = slot && member?.source === saved.source ? evidence(db, saved, slot, now) : undefined
    if (!slot || !member || published === undefined) {
      failRow(db, saved.rowId, at, 'The report is outside its approved window.')
      return
    }

    if (latest(db, slot, member) !== saved.rowId) {
      failRow(db, saved.rowId, at, SUPERSEDED)
      return
    }
    if (member.row_id !== null && member.row_id !== saved.rowId) {
      failRow(db, member.row_id, at, SUPERSEDED)
      stmt(db, 'UPDATE report_group_members SET row_id = NULL WHERE sub = ?').run(saved.sub)
      member.row_id = null
    }

    const rows = selected(db, slot, now, saved)
    if (rows) return rows
    stmt(db, 'UPDATE report_group_members SET row_id = ? WHERE sub = ?').run(saved.rowId, saved.sub)
    stmt(db, 'UPDATE local_event_deliveries SET due = ?, reason = ? WHERE rowId = ?')
      .run(slot.group.due, PARKED, saved.rowId)
  })
}

// A reviewed window has its own hard stop. Keep one retry due for the whole
// group and leave parked peers alone. Ordinary deliveries retain the bus retry limit.
export function deferReports(db: DatabaseSync, row: Delivery, deadline: number, now: number, reason: string) {
  const retry = Math.min(deadline, now + 60_000 * 2 ** Math.min(row.retries, 2))
  stmt(db, `UPDATE local_event_deliveries SET due = ?, reason = ?, retries = retries + 1
    WHERE rowId = ? AND sub = ? AND state = 'pending' AND retries = ? AND due = ?`)
    .run(retry, reason, row.rowId, row.sub, row.retries, row.due)
}

// A receiver can settle seconds before cutoff. Bring only its busy retries
// forward now, even if the next backoff would land at the deadline.
export function wakeReportReceiver(db: DatabaseSync, runId: string, now: number) {
  return stmt(db, `UPDATE local_event_deliveries SET due = ?
    WHERE state = 'pending' AND reason = ? AND due > ? AND sub IN (
      SELECT s.id FROM managed_runs r CROSS JOIN local_event_subscriptions s ON s.target = r.agent_id
      JOIN report_group_members m ON m.sub = s.id WHERE json_extract(r.binding, '$.runId') = ?
    )`).run(now, RECEIVER_BUSY, now, runId).changes
}

export function claimReports(db: DatabaseSync, deliveries: Delivery[], attemptId: string, now: number): void {
  if (!db.isTransaction) throw new Error('Report claims require a caller transaction.')
  const at = highWater(db, now)
  const group = deliveries[0] && groupFor(db, deliveries[0].sub)
  const slot = group && occurrence(db, group, JSON.parse(group.rule), now, at)
  const rows = slot && selected(db, slot, now)
  if (!slot || !rows || deliveries.length !== rows.length || !rows.some(row => row.due <= now) ||
      !rows.every((row, i) => sameDelivery(row, deliveries[i]!)))
    throw new Error('The joined reports changed before the claim.')

  const claimed = stmt(db, `
    UPDATE local_event_deliveries SET state = 'claimed', attempt = ?, reason = NULL, finishedAt = ?
    WHERE rowId IN (SELECT value FROM json_each(?)) AND state = 'pending'`)
    .run(attemptId, now, JSON.stringify(rows.map(row => row.rowId))).changes
  if (claimed !== rows.length) throw new Error('The joined reports changed before the claim.')
  for (const { row_id } of slot.members) if (row_id !== null) failRow(db, row_id, at, SUPERSEDED)
  advance(db, slot.group, slot.rule)
}
