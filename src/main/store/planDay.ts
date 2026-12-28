import type { DatabaseSync } from 'node:sqlite'
import { isRecord } from '../../shared/guards'
import { excludeDayCalendars } from '../../shared/planDay'
import { emptyDayStorage, type DayStorage, type PlanDayRecord } from '../../shared/planStorage'
import { afterCommit, stmt, transaction } from './sqlite'

const maxPlanLength = 5_242_880
const listeners = new WeakMap<DatabaseSync, () => void>()

export function onPlanDayChanged(db: DatabaseSync, listener: () => void): void {
  listeners.set(db, listener)
}

function changed(db: DatabaseSync) {
  afterCommit(db, () => listeners.get(db)?.())
}

function row(db: DatabaseSync) {
  return stmt(db, 'SELECT revision, data FROM plan_day WHERE id = 1').get() as { revision: number; data: string } | undefined
}

export function readPlanDayText(db: DatabaseSync): string | null {
  return row(db)?.data ?? null
}

export function readPlanDay(db: DatabaseSync): PlanDayRecord | null {
  const saved = row(db)
  return saved ? { revision: saved.revision, data: JSON.parse(saved.data) } : null
}

/** Desktop and background callers share a single migration, including when it needs a closed-window storage read. */
export function planDayAccess(db: DatabaseSync, readLegacy: () => Promise<{ value: unknown; absenceVerified: boolean }>) {
  let migrating: Promise<PlanDayRecord> | undefined
  const migrate = () => {
    migrating ??= readLegacy().then(({ value, absenceVerified }) => {
      if (value === null && !absenceVerified) throw new Error('Saved Plan data could not be verified.')
      return initializePlanDay(db, value)
    }).finally(() => { migrating = undefined })
    return migrating
  }
  return {
    async read() { return readPlanDay(db) ?? migrate() },
    async prepare() {
      if (!stmt(db, 'SELECT 1 FROM plan_day WHERE id = 1').get()) await migrate()
    },
  }
}

function accountKey(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2500) return false
  try {
    const pair: unknown = JSON.parse(value)
    return Array.isArray(pair) && pair.length === 2 && pair.every(item => typeof item === 'string' && item.length > 0)
  } catch {
    return false
  }
}

function identities(rows: unknown) {
  return Array.isArray(rows) && rows.every(pair => Array.isArray(pair) && pair.length === 2 && pair.every(item => typeof item === 'string'))
}

function decode(data: unknown): DayStorage {
  if (!isRecord(data) || !Array.isArray(data.accounts) || !Array.isArray(data.adHoc) || !Array.isArray(data.revoked) ||
      !data.accounts.every(account => isRecord(account) && accountKey(account.key) && typeof account.label === 'string' &&
        typeof account.offline === 'boolean' && Array.isArray(account.snapshots) && Array.isArray(account.excluded) &&
        account.excluded.every(id => typeof id === 'string') && identities(account.identities)) ||
      !data.revoked.every(item => isRecord(item) && accountKey(item.key) && typeof item.at === 'number' && Number.isFinite(item.at) && identities(item.identities)) ||
      (data.active !== null && !data.accounts.some(account => account.key === data.active))) {
    throw new Error('Saved Plan data is invalid.')
  }
  return data as unknown as DayStorage
}

function encode(data: DayStorage): string {
  const text = JSON.stringify(data)
  if (text.length > maxPlanLength) throw new Error('Saved Plan data is too large.')
  return text
}

/** A successful legacy read supplies null when the old key is absent. An unavailable read cannot initialize Plan. */
export function initializePlanDay(db: DatabaseSync, legacy: unknown): PlanDayRecord {
  return transaction(db, () => {
    const existing = readPlanDay(db)
    if (existing) return existing
    if (legacy !== null && (typeof legacy !== 'string' || legacy.length > maxPlanLength)) throw new Error('Saved Plan data is unavailable.')
    const data = legacy === null ? emptyDayStorage() : decode(JSON.parse(legacy))
    // Apply current redaction while carrying older saved caches into the private store.
    data.accounts = data.accounts.map(account => excludeDayCalendars(account, new Set(account.excluded)))
    stmt(db, 'INSERT INTO plan_day (id, revision, data) VALUES (1, 1, ?)').run(encode(data))
    return { revision: 1, data }
  })
}

/** Used by the claim after reading and validating the current Plan in the same transaction. */
export function writePlanDay(db: DatabaseSync, revision: number, data: DayStorage): PlanDayRecord {
  stmt(db, 'UPDATE plan_day SET revision = ?, data = ? WHERE id = 1').run(revision + 1, encode(data))
  changed(db)
  return { revision: revision + 1, data }
}

/** A stale renderer must retry its edit against the saved state before changing it. */
export function savePlanDay(db: DatabaseSync, revision: unknown, input: unknown) {
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) throw new Error('Invalid Plan revision.')
  return transaction(db, () => {
    const record = readPlanDay(db)
    if (!record) throw new Error('Saved Plan data is unavailable.')
    if (record.revision !== revision) return { saved: false, record }
    return { saved: true, record: writePlanDay(db, revision, decode(input)) }
  })
}
