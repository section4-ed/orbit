// @vitest-environment node
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { resolveLink } from '../../src/main/deepLink'
import { acceptSuggestion, applyBatch } from '../../src/main/foryou/ops'
import { desktopNoticeSender, nativeNotices, type ShowNotice } from '../../src/main/notices'
import { MAX_NOTIFICATIONS, Notifications } from '../../src/main/notifications'
import { Reminders } from '../../src/main/reminders'
import { cleanupStatus } from '../../src/main/store/taskCleanup'
import { migrate, openDb, stmt, transaction } from '../../src/main/store/db'
import { createRun, setNativeRef } from '../../src/main/store/runs'
import { recordSend } from '../../src/main/store/taskGroups'
import { closeStaleChecks, closeTodo, createTodo, deleteTodo, reopenTodo, undoEvent } from '../../src/main/store/todos'
import { parseOrbitUrl } from '../../src/shared/orbitLinks'

let folder: string
let db: DatabaseSync
let reminders: Reminders
const changed = vi.fn()
const pending = vi.fn()
const cleanupChanged = vi.fn()
const show = vi.fn<ShowNotice>(async () => 'shown')
const request = { action: 'set', date: '2030-01-07', timeZone: 'America/New_York', message: 'Review the sample' }

function session(nativeRef: string) {
  const run = createRun(db, { instruction: 'Demo', provider: 'codex', model: 'gpt-6.2-sol', effort: null, permissionProfile: 'auto', folder })
  setNativeRef(db, run.id, nativeRef)
  return { ...run, nativeRef }
}
let caller: ReturnType<typeof session>
const call = (args: Record<string, unknown>, run = caller) => JSON.parse(reminders.call(run, args))
const bell = () => new Notifications(db, 'dev', () => ({ releases: null, error: null })).list()
const deliveries = () => db.prepare(`SELECT reminder_id, link, created_at FROM session_notices
  WHERE reminder_id IS NOT NULL ORDER BY id`).all()

function launch(desktop: ShowNotice = show) {
  db = openDb(join(folder, 'fixture.db'))
  reminders = new Reminders(db, changed, desktop, pending, cleanupChanged)
  reminders.wake()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2030-01-07T13:59:00Z'))
  folder = mkdtempSync(join(tmpdir(), 'orbit-alarm-'))
  changed.mockClear()
  pending.mockClear()
  cleanupChanged.mockClear()
  show.mockClear()
  launch()
  caller = session('demo')
})

afterEach(() => {
  reminders.stop()
  db.close()
  vi.useRealTimers()
  vi.restoreAllMocks()
  rmSync(folder, { recursive: true, force: true })
})

it('keeps a single alarm, deduplicates equivalent requests and delivers exactly once at the saved instant', () => {
  expect(vi.getTimerCount()).toBe(0)
  const saved = call(request)
  expect(saved).toMatchObject({ local: '2030-01-07T09:00', timeZone: request.timeZone, instant: '2030-01-07T14:00:00.000Z' })
  expect(call({ ...request, timeZone: 'UTC', time: '14:00' })).toEqual(saved)
  const second = call({ ...request, message: 'Second', time: '09:01' })
  expect(vi.getTimerCount()).toBe(1)
  vi.advanceTimersByTime(59_999)
  expect(show).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(show).toHaveBeenCalledOnce()
  reminders.wake()
  expect(bell()).toHaveLength(1)
  vi.advanceTimersByTime(60_000)
  expect(show).toHaveBeenCalledTimes(2)
  expect(changed).toHaveBeenCalledTimes(2)
  expect(pending.mock.calls).toEqual([[[saved.id]], [[second.id]], [[saved.id]], [[second.id]]])
  expect(vi.getTimerCount()).toBe(0)
})

it('catches up after sleep in one bell change even if macOS refuses, and does not repeat on launch', async () => {
  show.mockRejectedValueOnce(new Error('disabled'))
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const first = call(request)
  const second = call({ ...request, message: 'Second' })
  expect(deliveries()).toEqual([])
  const woke = new Date('2030-01-09T12:00Z')
  vi.setSystemTime(woke)
  reminders.wake()
  reminders.wake()
  await Promise.resolve()
  expect(warn).toHaveBeenCalledOnce()
  db.close()
  launch()
  expect(changed).toHaveBeenCalledOnce()
  expect(show).toHaveBeenCalledTimes(2)
  expect(bell()).toHaveLength(2)
  expect(bell()).toMatchObject([{ footer: true }, { footer: true }])
  expect(deliveries()).toHaveLength(2)
  expect(deliveries()).toEqual(expect.arrayContaining(
    [first, second].map(({ id, link }) => ({ reminder_id: id, link, created_at: woke.getTime() })),
  ))
})

it('persists edits across launches, links the bell and desktop click to the original conversation, and respects cancellation', () => {
  const { id } = call(request)
  const cancel = call({ ...request, message: 'Later' })
  expect(call({ action: 'cancel', id: cancel.id })).toMatchObject({ status: 'cancelled' })
  const moved = call({ action: 'reschedule', id, date: '2030-07-08' })
  expect(moved).toMatchObject({ id, instant: '2030-07-08T13:00:00.000Z' })
  reminders.stop()
  db.close()
  vi.setSystemTime(new Date('2030-03-01T00:00Z'))
  launch()
  expect(show).not.toHaveBeenCalled()
  const resumed = session('demo')
  expect(call({ action: 'list' }, resumed).pending).toEqual([expect.objectContaining({ id })])
  reminders.stop()
  db.close()
  const open = vi.fn()
  const notice = Object.assign(new EventEmitter(), { id: 'fixture', show: () => { notice.emit('show') } })
  vi.setSystemTime(new Date('2030-07-09T00:00Z'))
  launch(desktopNoticeSender(nativeNotices({ open, create: () => notice }).deliver))
  expect(bell()).toEqual([expect.objectContaining({ kind: 'session', link: moved.link, body: request.message, read: false })])
  expect(deliveries()).toEqual([{ reminder_id: id, link: moved.link, created_at: Date.now() }])
  notice.emit('click')
  expect(open).toHaveBeenCalledWith(moved.link)
  expect(resolveLink(db, parseOrbitUrl(moved.link)!)).toEqual({ type: 'run', id: resumed.id })
  expect(call({ action: 'list' }).pending).toEqual([])
})

it('rolls back the delivery batch on a failed bell write and retries each reminder once', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const first = call(request)
  const second = call({ ...request, message: 'Second', time: '09:01' })
  db.exec(`CREATE TRIGGER fail BEFORE INSERT ON session_notices WHEN NEW.body = 'Second'
    BEGIN SELECT RAISE(ABORT, 'test'); END`)
  vi.setSystemTime(new Date('2030-01-07T14:02:00Z'))
  reminders.wake()
  expect(call({ action: 'list' }).pending).toHaveLength(2)
  expect(deliveries()).toEqual([])
  expect(show).not.toHaveBeenCalled()
  db.exec('DROP TRIGGER fail')
  vi.advanceTimersByTime(60_000)
  expect(call({ action: 'list' }).pending).toEqual([])
  expect(show).toHaveBeenCalledTimes(2)
  expect(bell()).toHaveLength(2)
  expect(deliveries()).toEqual([first, second].map(({ id, link }) => ({ reminder_id: id, link, created_at: Date.now() })))
})

it('refreshes the cleanup offer once when a linked reminder protects the last candidate', () => {
  const task = createTodo(db, { origin: 'session', by: 'for_you', source: caller, text: 'Sample' })
  db.exec('DROP TABLE task_cleanup')
  migrate(db)
  expect(cleanupStatus(db)).toEqual({ state: 'offer', count: 1 })
  call(request)
  expect(cleanupChanged).not.toHaveBeenCalled()
  call({ ...request, taskId: task.id })
  call({ ...request, taskId: task.id })
  expect(cleanupStatus(db)).toBeUndefined()
  vi.advanceTimersByTime(60_000)
  expect(cleanupStatus(db)).toBeUndefined()
  expect(cleanupChanged).toHaveBeenCalledTimes(1)
})

it('only exposes tasks sourced from or sent to the caller, leaving every task and due date intact', () => {
  const other = session('other')
  const source = createTodo(db, { origin: 'session', by: 'for_you', source: caller, text: 'Sample', dueOn: '2030-03-04' })
  const sent = createTodo(db, { origin: 'manual', by: 'chad', text: 'Sent' })
  recordSend(db, sent.id, 'sent', caller.id, null)
  const rows = () => db.prepare('SELECT * FROM todos').all()
  const before = rows()
  expect(call({ action: 'list' }).tasks.map((t: { id: string }) => t.id).sort()).toEqual([sent.id, source.id].sort())
  const { id } = call({ ...request, taskId: source.id })
  expect(call({ action: 'list' }).pending[0].taskId).toBe(source.id)
  expect(call({ action: 'list' }, other)).toMatchObject({ pending: [], tasks: [] })
  expect(() => call({ ...request, taskId: sent.id }, other)).toThrow('open task')
  expect(() => call({ action: 'cancel', id }, other)).toThrow('pending')
  expect(() => call({ action: 'reschedule', id, date: '2031-01-01' }, other)).toThrow('pending')
  expect(rows()).toEqual(before)
  deleteTodo(db, sent.id)
  expect(() => call({ ...request, taskId: sent.id })).toThrow('open task')
})

it('clears only the completed task’s pending and delivered reminders, even after restart', () => {
  const task = createTodo(db, { origin: 'session', by: 'for_you', source: caller, text: 'Sample' })
  const other = createTodo(db, { origin: 'session', by: 'for_you', source: caller, text: 'Other' })
  const linked = { ...request, taskId: task.id }
  call(linked)
  const independent = call(request)
  const later = call({ ...linked, time: '09:01' })
  const kept = call({ ...request, taskId: other.id, time: '09:02' })
  vi.advanceTimersByTime(60_000)
  reminders.stop()
  db.close()
  launch()
  const store = new Notifications(db, 'dev', () => ({ releases: null, error: null }))
  store.addSessionNotice({ title: 'Needs you', body: request.message, session: 'Demo', link: later.link, needsYou: true })
  expect(store.list(true)).toHaveLength(3)
  pending.mockClear()
  changed.mockClear()
  closeTodo(db, other.id, 'chad', 'dismissed')
  closeTodo(db, task.id, 'chad', 'closed')
  reopenTodo(db, task.id, 'chad')
  expect(pending.mock.calls).toEqual([[[later.id]]])
  expect(changed).toHaveBeenCalledOnce()
  expect(store.list(true)).toMatchObject([{ needsYou: true, footer: true }, { title: 'Reminder', footer: true }])
  expect(deliveries()).toMatchObject([{ reminder_id: independent.id }])
  expect(call({ action: 'list' }).pending).toMatchObject([{ id: kept.id }])
  vi.advanceTimersByTime(120_000)
  expect(show).toHaveBeenCalledTimes(3)
  expect(deliveries()).toMatchObject([{ reminder_id: independent.id }, { reminder_id: kept.id }])
})

it('keeps reminders through automatic check expiry but clears them when the user confirms completion', () => {
  const task = createTodo(db, { origin: 'session', by: 'for_you', kind: 'check', source: caller, text: 'Sample' })
  const saved = call({ ...request, taskId: task.id, date: '2030-02-01' })
  expect(closeStaleChecks(db, Date.parse('2030-01-20'))).toBe(1)
  expect(call({ action: 'list' }).pending).toMatchObject([{ id: saved.id }])
  reopenTodo(db, task.id, 'chad')
  const op = { op: 'close', id: task.id, why: 'Verified' } as const
  applyBatch(db, [{ op, disposition: 'suggest' }], { fromChad: false, batchId: 'review' })
  expect(pending).toHaveBeenCalledOnce()
  acceptSuggestion(db, String(db.prepare('SELECT id FROM todo_suggestions').get()!.id))
  expect(call({ action: 'list' }).pending).toEqual([])
  reopenTodo(db, task.id, 'chad')
  call({ ...request, taskId: task.id })
  applyBatch(db, [{ op, disposition: 'apply' }], { fromChad: true, batchId: 'told' })
  expect(call({ action: 'list' }).pending).toEqual([])
  reopenTodo(db, task.id, 'chad')
  call({ ...request, taskId: task.id })
  undoEvent(db, String(db.prepare("SELECT id FROM todo_events WHERE kind = 'reopened' ORDER BY rowid DESC").get()!.id))
  expect(call({ action: 'list' }).pending).toEqual([])
})

it('keeps the earlier alarm as a fallback if reading the remaining deadline fails', () => {
  const task = createTodo(db, { origin: 'session', by: 'for_you', source: caller, text: 'Sample' })
  call({ ...request, taskId: task.id })
  const kept = call({ ...request, time: '09:01' })
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(stmt(db, 'SELECT due_at FROM reminders ORDER BY due_at LIMIT 1'), 'get')
    .mockImplementationOnce(() => { throw new Error('read failed') })
  closeTodo(db, task.id, 'chad', 'closed')
  expect(log).toHaveBeenCalledWith(expect.stringContaining('read failed'))
  vi.advanceTimersByTime(120_000)
  expect(deliveries()).toMatchObject([{ reminder_id: kept.id }])
  expect(show).toHaveBeenCalledOnce()
})

it('batches reminder removals per commit and leaves the alarm intact on rollback', () => {
  const tasks = ['One', 'Two'].map(text => createTodo(db, { origin: 'session', by: 'for_you', source: caller, text }))
  const ids = tasks.map(task => call({ ...request, taskId: task.id }).id)
  const reads = vi.spyOn(stmt(db, 'SELECT due_at FROM reminders ORDER BY due_at LIMIT 1'), 'get')
  pending.mockClear()
  const finish = () => tasks.forEach(task => closeTodo(db, task.id, 'chad', 'closed'))
  expect(() => transaction(db, () => {
    finish()
    throw new Error('rollback')
  })).toThrow('rollback')
  expect(call({ action: 'list' }).pending).toHaveLength(2)
  expect(pending).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(1)
  transaction(db, finish)
  expect(pending.mock.calls).toEqual([[ids]])
  expect(reads).toHaveBeenCalledOnce()
  expect(changed).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
  reminders.wake()
  expect(call({ action: 'list' }).pending).toEqual([])
})

it('rejects invalid, past, skipped and ambiguous times and accepts fractional offsets', () => {
  for (const patch of [
    { time: '24:00' }, { date: '2030-02-29' }, { timeZone: 'Invalid/Zone' }, { time: '08:59' },
    { date: '2030-03-10', time: '02:30' }, { date: '2030-11-03', time: '01:30' }, { message: ' ' },
  ]) expect(() => call({ ...request, ...patch })).toThrow()
  expect(vi.getTimerCount()).toBe(0)
  expect(call({ ...request, date: '2030-01-08', timeZone: 'Asia/Kathmandu' }).instant).toBe('2030-01-08T03:15:00.000Z')
  expect(call({ ...request, date: '2030-01-09', timeZone: undefined }).timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone)
})

it('keeps both reminders when a reschedule would collide, and cancels the last alarm', () => {
  const first = call(request)
  const second = call({ ...request, time: '10:00' })
  expect(() => call({ action: 'reschedule', id: first.id, date: request.date, time: '10:00' })).toThrow('already exists')
  expect(call({ action: 'list' }).pending).toHaveLength(2)
  call({ action: 'cancel', id: first.id })
  call({ action: 'cancel', id: second.id })
  expect(vi.getTimerCount()).toBe(0)
})

it('follows a replacement session id when the old conversation would no longer open', () => {
  const saved = call(request)
  setNativeRef(db, caller.id, 'replacement')
  const moved = call({ action: 'list' }, { ...caller, nativeRef: 'replacement' })
  expect(moved.pending[0].id).toBe(saved.id)
  vi.advanceTimersByTime(60_000)
  const link = show.mock.calls[0]![0].link
  expect(resolveLink(db, parseOrbitUrl(link)!)).toEqual({ type: 'run', id: caller.id })
})

it('retargets a delivered reminder once when only the new session ID opens', () => {
  const notify = vi.fn()
  call(request)
  vi.advanceTimersByTime(60_000)
  setNativeRef(db, caller.id, 'new-session', undefined, notify)
  setNativeRef(db, caller.id, 'new-session', undefined, notify)
  expect(notify).toHaveBeenCalledTimes(1)
  expect(bell()).toMatchObject([{ footer: true, link: 'orbit://session/codex/new-session' }])
})

it('keeps the newest Needs you dismissal when two session links converge', () => {
  const store = new Notifications(db, 'dev', () => ({ releases: null, error: null }))
  const waiting = { title: 'Needs you', body: 'Question', session: 'Sample', needsYou: true }
  store.addSessionNotice({ ...waiting, link: 'orbit://session/codex/demo' })
  store.addSessionNotice({ ...waiting, link: 'orbit://session/codex/destination' })
  store.dismissFooter(2)
  setNativeRef(db, caller.id, 'destination')
  expect(store.list(true)).toMatchObject([{ id: 'session:2', link: 'orbit://session/codex/destination' }])
  expect(store.list(true)[0]).not.toHaveProperty('footer')
})

it('keeps pending footer alerts through bell eviction, refilling only a bounded batch', () => {
  call(request)
  vi.advanceTimersByTime(60_000)
  const store = new Notifications(db, 'dev', () => ({ releases: null, error: null }))
  const add = (i: number, needsYou: boolean) => store.addSessionNotice({
    title: needsYou ? 'Needs you' : 'News', body: '', session: 'Demo', link: 'orbit://session/codex/demo-' + i, needsYou,
  }, Date.now() + i)
  for (let i = 1; i <= MAX_NOTIFICATIONS; i++) add(i, false)
  expect(store.list()).toHaveLength(MAX_NOTIFICATIONS)
  expect(store.list(true).at(-1)).toMatchObject({ id: 'session:1', footer: 'only' })
  for (let i = 1; i <= MAX_NOTIFICATIONS; i++) add(MAX_NOTIFICATIONS + i, true)
  expect(store.list(true)).toHaveLength(MAX_NOTIFICATIONS)
  store.dismissFooter(MAX_NOTIFICATIONS * 2 + 1)
  expect(store.list(true).at(-1)).toMatchObject({ id: 'session:1', footer: 'only' })
  store.dismissFooter(1)
  expect(store.list(true)).toHaveLength(MAX_NOTIFICATIONS)
  expect(deliveries()).toEqual([])
})

it('looks up related tasks by session and run, never by scanning open tasks', () => {
  const prepare = vi.spyOn(db, 'prepare')
  call({ action: 'list' })
  const query = prepare.mock.calls.find(([sql]) => sql.includes('FROM todos'))![0]
  const plan = db.prepare('EXPLAIN QUERY PLAN ' + query).all('codex', 'demo', 'codex', 'demo').map(row => row.detail).join(' ')
  for (const index of ['idx_todos_source', 'idx_runs_native_ref', 'idx_todos_run']) expect(plan).toContain(index)
})
