// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { DatabaseSync } from 'node:sqlite'
import { acceptSuggestion, applyBatch } from '../../../src/main/foryou/ops'
import { migrate, openDb } from '../../../src/main/store/db'
import { recordSend } from '../../../src/main/store/taskGroups'
import { closeTodo, createTodo, deleteTodo, reopenTodo, updateTodo } from '../../../src/main/store/todos'
import { cleanupStatus, dismissCleanup, finishCleanup, keepTasks, reviewCleanup } from '../../../src/main/store/taskCleanup'

let db: DatabaseSync
beforeEach(() => { db = openDb(':memory:') })
afterEach(() => db.close())

const auto = (text: string, kind: 'agent' | 'check' | 'yours' = 'yours') =>
  createTodo(db, { text, origin: 'session', by: 'for_you', kind, source: { provider: 'codex', nativeRef: 'fixture' } }).id
const upgrade = () => {
  db.exec('DROP TABLE task_cleanup')
  migrate(db)
}
const remind = (id: string) => db.prepare(`INSERT INTO reminders (id, link, session, task_id, message, due_at, time_zone)
  VALUES (?, 'orbit://session/codex/fixture', 'fixture', ?, 'Follow up', 1234567890, 'UTC')`).run(id, id)
const state = (id: string) => db.prepare('SELECT state FROM todos WHERE id = ?').get(id)?.state

it('never offers cleanup on a fresh installation, including after new work and relaunch', () => {
  auto('New work')
  migrate(db)
  expect(cleanupStatus(db)).toBeUndefined()
  expect(() => reviewCleanup(db)).toThrow()
})

it('freezes the upgrade cohort and excludes manual, closed, deleted, reminded, reopened and later edited tasks', () => {
  const manual = createTodo(db, { text: 'My note', by: 'chad', origin: 'manual' })
  const eligible = [auto('A'), auto('B', 'agent'), auto('C', 'check')]
  closeTodo(db, auto('Done'), 'chad', 'closed')
  deleteTodo(db, auto('Removed'))
  remind(auto('Scheduled'))
  const edited = auto('Changed later')
  const reopened = auto('Reopened later')
  upgrade()
  expect(cleanupStatus(db)).toEqual({ state: 'offer', count: 5 })
  updateTodo(db, edited, { text: 'Keep this' }, 'chad')
  closeTodo(db, reopened, 'chad', 'dismissed')
  reopenTodo(db, reopened, 'chad')
  auto('New')
  migrate(db)
  const review = reviewCleanup(db)
  expect(review.items.map(t => t.id).sort()).toEqual(eligible.sort())
  for (const ids of [[], [manual.id], [edited], [eligible[0], eligible[0]], [eligible[0], 'invalid']]) {
    expect(() => dismissCleanup(db, review.token, ids)).toThrow()
  }
  expect(eligible.map(state)).toEqual(['open', 'open', 'open'])
  keepTasks(db)
  migrate(db)
  expect(cleanupStatus(db)).toBeUndefined()
  expect(() => dismissCleanup(db, review.token, eligible)).toThrow()
  expect(state(manual.id)).toBe('open')
})

it('protects accepted suggestions, sends before or after upgrading, and work currently being sent', () => {
  for (const batchId of [null, 'batch']) {
    const id = batchId ?? 'standalone'
    db.prepare(`INSERT INTO todo_suggestions (id, op, batch_id, state, created_at)
      VALUES (?, '{}', ?, 'accepted', 1)`).run(id, batchId)
    createTodo(db, { text: id, origin: 'session', by: 'for_you', batchId: batchId ?? id, source: { provider: 'codex', nativeRef: 'fixture' } })
  }
  recordSend(db, auto('Sent already'), 'sent', 'first', null)
  const a = auto('Later')
  const b = auto('Being sent')
  upgrade()
  const review = reviewCleanup(db)
  expect(review.items.map(item => item.id).sort()).toEqual([a, b].sort())
  expect(() => dismissCleanup(db, review.token, [a, b], id => id === b)).toThrow(/changed/)
  expect(state(a)).toBe('open')
  recordSend(db, a, 'sent', 'next', null)
  expect(() => dismissCleanup(db, review.token, [a])).toThrow(/changed/)
  expect(cleanupStatus(db)).toEqual({ state: 'offer', count: 1 })
  expect(reviewCleanup(db).items.map(item => item.id)).toEqual([b])
})

it('matches accepted adds by original text, protects merge targets, and ignores label bookkeeping', () => {
  const manual = createTodo(db, { text: 'Manual', by: 'chad', origin: 'manual' })
  const add = (text: string) => ({ op: 'add' as const, text, due: null, from: null, kind: 'yours' as const })
  applyBatch(db, [
    { op: add('Unrelated'), disposition: 'apply' },
    { op: add('Accepted'), disposition: 'suggest' },
    { op: { op: 'close', id: manual.id, why: 'Resolved' }, disposition: 'suggest' },
  ], { fromChad: false, batchId: 'mixed' })
  for (const row of db.prepare('SELECT id FROM todo_suggestions').all()) acceptSuggestion(db, String(row.id))
  const merge = (keep: string, drop: string) => {
    applyBatch(db, [{ op: { op: 'merge', keep, drop: [drop] }, disposition: 'suggest' }], { fromChad: false, batchId: keep })
    acceptSuggestion(db, String(db.prepare('SELECT id FROM todo_suggestions WHERE target_id = ?').get(keep)?.id))
  }
  merge(auto('Kept before'), auto('Merged before'))
  const keep = auto('Kept later')
  const drop = auto('Merged later')
  db.exec("UPDATE todos SET kind_at = NULL WHERE text = 'Unrelated'")
  upgrade()
  expect(cleanupStatus(db)).toEqual({ state: 'offer', count: 3 })
  merge(keep, drop)
  const review = reviewCleanup(db)
  expect(review.items.map(item => item.text)).toEqual(['Unrelated'])
  expect(updateTodo(db, review.items[0]!.id, { kind: 'yours' }, 'for_you')).toBe(false)
  expect(reviewCleanup(db)).toEqual(review)
  expect(cleanupStatus(db)).toEqual({ state: 'offer', count: 1 })
})

it('reads status without visiting candidate tasks, events or reminders on unrelated edits', () => {
  for (let i = 0; i < 100; i++) auto(String(i))
  upgrade()
  const other = auto('Unrelated')
  updateTodo(db, other, { text: 'Changed' }, 'chad')
  const reads = vi.spyOn(db, 'prepare')
  expect(cleanupStatus(db)).toEqual({ state: 'offer', count: 100 })
  expect(reads).toHaveBeenCalledTimes(1)
  const sql = reads.mock.calls[0]![0]
  reads.mockRestore()
  expect(sql).not.toMatch(/\b(todos|todo_events|reminders)\b/i)
  expect(db.prepare('EXPLAIN ' + sql).all().filter(row => row.opcode === 'Count')).toHaveLength(1)
})

it('rejects a stale selection atomically when a reminder appears and rolls back a failed batch', () => {
  const a = auto('First')
  const b = auto('Second')
  const c = auto('Third')
  upgrade()
  const old = reviewCleanup(db)
  remind(c)
  expect(() => dismissCleanup(db, old.token, [a, c])).toThrow(/changed/)
  expect(state(a)).toBe('open')
  const next = reviewCleanup(db)
  db.exec(`CREATE TRIGGER fail_second BEFORE UPDATE ON todos WHEN old.text = 'Second'
    BEGIN SELECT RAISE(ABORT, 'fixture failure'); END`)
  expect(() => dismissCleanup(db, next.token, [a, b])).toThrow(/fixture failure/)
  expect(reviewCleanup(db)).toEqual(next)
  expect([a, b, c].map(state)).toEqual(['open', 'open', 'open'])
})

it('undo survives a restart and never reverses later changes or a second dismissal', () => {
  const [a, b, c] = [auto('A'), auto('B'), auto('C')]
  upgrade()
  const { token } = reviewCleanup(db)
  dismissCleanup(db, token, [a, b])
  expect([a, b, c].map(state)).toEqual(['dismissed', 'dismissed', 'open'])
  expect(() => dismissCleanup(db, token, [a, b])).toThrow()
  const undo = cleanupStatus(db)
  if (undo?.state !== 'undo') throw new Error('Missing undo')
  expect(undo.count).toBe(2)
  expect(() => finishCleanup(db, 'another-batch', true)).toThrow()
  reopenTodo(db, b, 'chad')
  closeTodo(db, b, 'chad', 'dismissed')
  migrate(db)
  expect(cleanupStatus(db)).toEqual({ ...undo, count: 1 })
  finishCleanup(db, undo.batchId, true)
  expect([a, b, c].map(state)).toEqual(['open', 'dismissed', 'open'])
  expect(cleanupStatus(db)).toBeUndefined()
  expect(() => finishCleanup(db, undo.batchId, true)).toThrow()
})

it('dismisses a large backlog in one batch and forgets the offer on Finish', () => {
  const ids = Array.from({ length: 1053 }, (_, i) => auto('Fixture ' + i))
  upgrade()
  dismissCleanup(db, reviewCleanup(db).token, ids)
  const undo = cleanupStatus(db)
  if (undo?.state !== 'undo') throw new Error('Missing undo')
  expect(undo.count).toBe(ids.length)
  expect(db.prepare("SELECT count(*) n FROM todo_events WHERE batch_id = ? AND kind = 'dismissed'").get(undo.batchId)?.n).toBe(ids.length)
  finishCleanup(db, undo.batchId, false)
  migrate(db)
  expect(cleanupStatus(db)).toBeUndefined()
  expect(db.prepare("SELECT count(*) n FROM todos WHERE deleted_at IS NULL AND state = 'dismissed'").get()?.n).toBe(ids.length)
})
