import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { isUuid } from '../../shared/guards'
import { DAY_SHORT, nextWorkdayStart, parseSchedule, previousWorkdayStart, SCHEDULE_KEY, type WorkSchedule } from '../../shared/schedule'
import { nightSchedule, parseShiftSettings, SHIFT_SETTINGS_KEY, type ShiftRun } from '../../shared/shifts'
import { mayTouchInBackground } from '../backgroundAccess'
import { hasTable, onRollback, stmt, transaction } from '../store/sqlite'
import { eventBus } from './dispatch'
import { folderIdentity } from './sources'

const TOPIC = 'shift.night.completed'
const SOURCE = 'night:schedule'
const DRAIN_BATCH = 32

interface Revision {
  id: string
  timing: string
}

interface DueSlot {
  sub: string
  starts: number
}

const initialized = new WeakSet<DatabaseSync>()

export function initializeNight(db: DatabaseSync): void {
  if (initialized.has(db) || !hasTable(db, 'local_event_subscriptions') || !hasTable(db, 'settings')) return
  transaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS night_schedule_revision (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        id TEXT NOT NULL,
        timing TEXT NOT NULL
      );
      -- Each grant points to its first unprocessed slot. Launches are sparse exceptions to that sequence.
      CREATE TABLE IF NOT EXISTS night_grants (
        sub TEXT PRIMARY KEY NOT NULL,
        scope TEXT NOT NULL,
        folder TEXT NOT NULL,
        starts INTEGER NOT NULL,
        deadline INTEGER NOT NULL CHECK (deadline > starts)
      );
      CREATE INDEX IF NOT EXISTS night_deadlines ON night_grants (deadline, sub);
      CREATE INDEX IF NOT EXISTS night_project_grants ON night_grants (folder, starts);
      CREATE TABLE IF NOT EXISTS night_launches (
        sub TEXT NOT NULL,
        starts INTEGER NOT NULL,
        deadline INTEGER NOT NULL,
        runId TEXT NOT NULL,
        launchedAt INTEGER NOT NULL,
        outcome TEXT CHECK (outcome IN ('completed', 'missed', 'suppressed')),
        PRIMARY KEY (sub, starts)
      );
      CREATE INDEX IF NOT EXISTS night_open_runs ON night_launches (runId) WHERE outcome IS NULL;
      CREATE TRIGGER IF NOT EXISTS night_unsubscribe AFTER DELETE ON local_event_subscriptions
        WHEN OLD.topic = '${TOPIC}' AND OLD.source = '${SOURCE}'
        BEGIN
          DELETE FROM night_launches WHERE sub = OLD.id;
          DELETE FROM night_grants WHERE sub = OLD.id;
        END;
    `)
    revise(db, schedule(db).timing)
    initialized.add(db)
    onRollback(db, () => initialized.delete(db))
  })
}

function schedule(db: DatabaseSync) {
  // Read both settings together. The Settings store also calls this module when a setting is written.
  const rows = stmt(db, 'SELECT key, value FROM settings WHERE key IN (?, ?)').all(SCHEDULE_KEY, SHIFT_SETTINGS_KEY) as
    { key: string; value: string }[]
  const work = parseSchedule(rows.find(row => row.key === SCHEDULE_KEY)?.value ?? null)
  const night = nightSchedule(parseShiftSettings(rows.find(row => row.key === SHIFT_SETTINGS_KEY)?.value ?? null), work.timeZone)
  const timing = JSON.stringify([night.days, night.start, work.timeZone, work.days, work.days.length ? work.start : null])
  return { work, night, timing }
}

const revision = (db: DatabaseSync) => stmt(db, 'SELECT id, timing FROM night_schedule_revision WHERE singleton = 1')
  .get() as Revision | undefined

function revise(db: DatabaseSync, timing: string): Revision {
  const before = revision(db)
  if (before?.timing === timing) return before
  const id = randomUUID()
  stmt(db, `INSERT INTO night_schedule_revision (singleton, id, timing) VALUES (1, ?, ?)
    ON CONFLICT (singleton) DO UPDATE SET id = excluded.id, timing = excluded.timing`).run(id, timing)
  // Remove the bus edge and invalidate pending deliveries in this same transaction.
  // The unsubscribe trigger also removes the associated launch and deadline.
  for (const { sub } of stmt(db, 'SELECT sub FROM night_grants').all())
    eventBus(db).unsubscribe(String(sub))
  return { id, timing }
}

/** A schedule edit retires its grants in the same transaction, even when an edit later restores the old times. */
export function invalidateNightSchedule(db: DatabaseSync): void {
  if (initialized.has(db)) revise(db, schedule(db).timing)
}

const versionOf = (saved: Revision | undefined, timing: string) => JSON.stringify([saved?.id, timing])

export function nightCutoff(work: WorkSchedule, starts: number): number {
  return nextWorkdayStart(work, starts) ?? starts + 12 * 3_600_000
}

export function nightSource(db: DatabaseSync): { sourceLabel: string; sourceVersion: string } {
  if (!initialized.has(db)) throw new Error('Night shift subscriptions are unavailable.')
  const { work, night, timing } = schedule(db)
  if (!night.days.length) throw new Error('Enable scheduled Night shift starts first.')
  const cutoff = work.days.length
    ? `the next workday start (${work.days.map(day => DAY_SHORT[day]).join(', ')} at ${work.start})`
    : '12 hours after each scheduled start'
  return {
    sourceLabel: `Night shift · ${night.days.map(day => DAY_SHORT[day]).join(', ')} at ${night.start} (${work.timeZone}). ` +
      `Approval covers strictly future scheduled runs only. Each slot without a successful run by ${cutoff} can create one local missed notice.`,
    sourceVersion: versionOf(revision(db), timing),
  }
}

/** Called inside the transaction that adds the reviewed bus edge. */
export function approveNight(db: DatabaseSync, sub: string, version: string, now: number, folder: string): void {
  if (!db.isTransaction || !initialized.has(db) || !isUuid(sub)) throw new Error('Night shift approval is unavailable.')
  const { work, night, timing } = schedule(db)
  const starts = nextWorkdayStart(night, now)
  if (starts === null || version !== versionOf(revision(db), timing)) throw new Error('Night shift’s schedule changed. Review it again.')
  const edge = stmt(db, 'SELECT scope FROM local_event_subscriptions WHERE id = ? AND topic = ? AND source = ?')
    .get(sub, TOPIC, SOURCE) as { scope: string } | undefined
  if (!edge || folderIdentity(folder) !== edge.scope) throw new Error('Night shift subscription changed. Review it again.')
  revise(db, timing)
  stmt(db, 'INSERT INTO night_grants (sub, scope, folder, starts, deadline) VALUES (?, ?, ?, ?, ?)')
    .run(sub, edge.scope, folder, starts, nightCutoff(work, starts))
}

/** The receiver still revalidates its approved agent and project at the point of delivery. */
export function nightCurrent(db: DatabaseSync, sub: string): boolean {
  return initialized.has(db) && !!stmt(db, 'SELECT 1 FROM night_grants WHERE sub = ?').get(sub) &&
    revision(db)?.timing === schedule(db).timing
}

function verifiedFolder(folder: string): string | null {
  if (!isAbsolute(folder) || folder === '/' || !mayTouchInBackground(folder)) return null
  try {
    return realpathSync(folder) === folder ? folderIdentity(folder) : null
  } catch {
    return null
  }
}

/** The scheduler alone calls this, inside the transaction that creates the run and claims its slot. */
export function bindNightRun(db: DatabaseSync, run: ShiftRun, starts: number, deadline: number, now: number): void {
  if (!initialized.has(db) || !stmt(db, 'SELECT 1 FROM night_grants LIMIT 1').get()) return
  if (!db.isTransaction) throw new Error('A Night shift binding requires its slot transaction.')
  const { work, night, timing } = schedule(db)
  revise(db, timing)
  if (previousWorkdayStart(night, now) !== starts || nightCutoff(work, starts) !== deadline || now >= deadline) return

  const folders = new Set(run.items.map(item => item.folder))
  for (const folder of folders) {
    // The runner can queue work before background access is available. Bind by
    // the approved path without touching disk, then verify identity at completion.
    stmt(db, `INSERT INTO night_launches (sub, starts, deadline, runId, launchedAt, outcome)
        SELECT sub, ?, ?, ?, ?, ? FROM night_grants WHERE folder = ? AND starts <= ?
        ON CONFLICT (sub, starts) DO NOTHING`)
      .run(starts, deadline, run.id, now, folders.size === 1 ? null : 'suppressed', folder, starts)
  }
}

export function suppressNightRun(db: DatabaseSync, runId: string): void {
  if (initialized.has(db)) stmt(db, "UPDATE night_launches SET outcome = 'suppressed' WHERE runId = ? AND outcome IS NULL").run(runId)
}

export function finishNightRun(db: DatabaseSync, runId: string, now: number): void {
  if (!initialized.has(db)) return
  const candidates = stmt(db, `SELECT g.scope, l.sub AS id, s.target, l.deadline FROM night_launches l
    CROSS JOIN night_grants g ON g.sub = l.sub AND g.starts <= l.starts
    JOIN local_event_subscriptions s ON s.id = l.sub AND s.scope = g.scope
    WHERE l.runId = ? AND l.outcome IS NULL AND l.launchedAt <= ?`)
    .all(runId, now) as { scope: string; id: string; target: string; deadline: number }[]
  if (!candidates.length) return
  const { timing } = schedule(db)
  if (revision(db)?.timing !== timing) {
    revise(db, timing)
    return
  }
  const items = stmt(db, `SELECT min(folder) AS folder, max(folder) AS lastFolder,
    max(phase IS NOT 'done') AS incomplete FROM shift_items WHERE shift_run_id = ? HAVING count(*) > 0`).get(runId) as
    { folder: string; lastFolder: string; incomplete: number } | undefined
  const scope = items && items.folder === items.lastFolder ? verifiedFolder(items.folder) : null
  // The same path may have been approved again after a directory replacement.
  // Suppress only stale grants so they cannot veto a verified receiver.
  const audience = candidates.filter(edge => edge.scope === scope)
  if (audience.length !== candidates.length) {
    const suppress = stmt(db, "UPDATE night_launches SET outcome = 'suppressed' WHERE runId = ? AND sub = ? AND outcome IS NULL")
    for (const edge of candidates) if (edge.scope !== scope) suppress.run(runId, edge.id)
  }
  if (!scope || !audience.length) return
  const late = now >= audience[0]!.deadline
  if (!late && items?.incomplete !== 0) return
  stmt(db, 'UPDATE night_launches SET outcome = ? WHERE runId = ? AND outcome IS NULL').run(late ? 'missed' : 'completed', runId)
  if (late) return
  eventBus(db).publish({ id: JSON.stringify([TOPIC, runId]), topic: TOPIC, source: SOURCE, scope, resultRef: 'shift:' + runId }, audience)
}

/** The first deadline in the index is enough to arm the caller's single wake. */
export function nextNightDeadline(db: DatabaseSync): number | null {
  if (!initialized.has(db)) return null
  return (stmt(db, 'SELECT deadline FROM night_grants ORDER BY deadline, sub LIMIT 1').get()?.deadline as number | undefined) ?? null
}

/** Advance the oldest due slots in bounded batches, committing each notice with its cursor. */
export function drainNight(db: DatabaseSync, now: number, miss: (sub: string) => void): void {
  if (!initialized.has(db) || (nextNightDeadline(db) ?? Infinity) > now) return
  const { work, night, timing } = schedule(db)
  transaction(db, () => revise(db, timing))
  for (let i = 0; i < DRAIN_BATCH; i++) {
    const advanced = transaction(db, () => {
      const grant = stmt(db, 'SELECT sub, starts FROM night_grants WHERE deadline <= ? ORDER BY deadline, sub LIMIT 1')
        .get(now) as DueSlot | undefined
      if (!grant) return false
      const launch = stmt(db, 'DELETE FROM night_launches WHERE sub = ? AND starts = ? RETURNING outcome').get(grant.sub, grant.starts)
      if (launch?.outcome == null || launch.outcome === 'missed') miss(grant.sub)
      const starts = nextWorkdayStart(night, grant.starts)
      if (starts === null) throw new Error('Night shift has no next slot.')
      stmt(db, 'UPDATE night_grants SET starts = ?, deadline = ? WHERE sub = ?')
        .run(starts, nightCutoff(work, starts), grant.sub)
      return true
    })
    if (!advanced) break
  }
}
