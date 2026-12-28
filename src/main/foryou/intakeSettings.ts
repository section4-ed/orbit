import type { DatabaseSync } from 'node:sqlite'
import { forYouMode } from '../../shared/foryou'
import { stmt } from '../store/sqlite'

const PREFIX = 'foryou.intakeMode.'
// Fixed-width epoch milliseconds let the settings index seek by time.
const modeKey = (at: number) => `${PREFIX}${String(at).padStart(16, '0')}`

function modeAt(db: DatabaseSync, key: string) {
  return stmt(db, 'SELECT value FROM settings WHERE key BETWEEN ? AND ? ORDER BY key DESC LIMIT 1').get(PREFIX, key)?.value
}

/** Save only on/off transitions, in the same transaction as the mode setting. */
export function recordIntakeModeChange(db: DatabaseSync, before: string | null, after: string): void {
  const off = forYouMode(after) === 'off'
  if (off === (forYouMode(before) === 'off')) return
  const key = modeKey(Date.now())
  const write = stmt(db, 'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
  // An older database can already be off with no timestamp. Resume intake from this enable.
  if (!off && modeAt(db, key) === undefined) write.run(modeKey(0), 'off')
  write.run(key, off ? 'off' : 'on')
}

/** A history ending is eligible only when intake was on throughout its possible completion time. */
export function intakeWasOn(db: DatabaseSync, at: number, precision: 'ms' | 's', observedAt: number): boolean {
  if (!Number.isFinite(at)) return false
  const key = modeKey(at)
  if (modeAt(db, key) === 'off') return false
  // A whole-second timestamp can straddle a pause, but the turn had already finished when Orbit got the receipt.
  return precision === 'ms' || !stmt(db, "SELECT 1 FROM settings WHERE key > ? AND key <= ? AND value = 'off' LIMIT 1")
    .get(key, modeKey(Math.min(at + 999, observedAt)))
}
