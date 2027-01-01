// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type DatabaseSync, StatementSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { eventSources } from '../../../src/main/automation/inspection'
import { eventBus, listen } from '../../../src/main/automation/dispatch'
import { sourceFolder } from '../../../src/main/automation/sources'
import { directoryIdentity } from '../../../src/main/paths'
import { openDb } from '../../../src/main/store/db'
import { createRun as createSession, setRunStatus } from '../../../src/main/store/runs'
import { addItem, createRun, finishSettledRuns, removeItem, runItem, setPhase, startChecking, stopRun, updateItem } from '../../../src/main/store/shifts'
import { transaction } from '../../../src/main/store/sqlite'
import { createTaskGroup, moveTodo, recordSend, setTaskGroupFolder } from '../../../src/main/store/taskGroups'
import { closeTodo, createTodo, deleteTodo, reopenTodo } from '../../../src/main/store/todos'
import { NIGHT_GROUP_ID } from '../../../src/shared/shifts'

let db: DatabaseSync
let root: string
let folder: string
let other: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-completion-events-'))
  folder = join(root, 'project')
  other = join(root, 'other')
  mkdirSync(folder)
  mkdirSync(other)
  db = openDb(':memory:')
})

afterEach(() => {
  vi.restoreAllMocks()
  db.close()
  rmSync(root, { recursive: true, force: true })
})

function subscribe(topic: string, source: string, project = folder) {
  const scope = directoryIdentity(project)!
  eventBus(db).subscribe({ id: JSON.stringify([scope, topic, source]), scope, topic, source, target: 'bell:test' })
}

function task() {
  const todo = createTodo(db, { text: 'Synthetic task', by: 'chad', origin: 'manual' })
  const group = createTaskGroup(db, { name: 'Synthetic group', by: 'chad', folder, todoIds: [todo.id] })
  return { id: todo.id, source: `task:${todo.id}`, group: group.id }
}

function item(path = folder) {
  return addItem(db, { task: 'Synthetic shift item', folder: path, model: null, effort: null, check: '', sourceRunId: null, groupId: NIGHT_GROUP_ID })
}

function state(id: string) {
  return db.prepare('SELECT state FROM todos WHERE id = ?').get(id)?.state
}

function countSourceReads(pattern: RegExp) {
  const get = vi.spyOn(StatementSync.prototype, 'get')
  return () => get.mock.contexts.filter((statement) => pattern.test((statement as StatementSync).sourceSQL)).length
}

it('publishes task completions with their durable ledger events and wakes after commit', () => {
  const { id, source } = task()
  subscribe('task.completed', source)
  const wake = vi.fn(() => {
    expect(db.isTransaction).toBe(false)
    expect(state(id)).toBe('done')
  })
  listen(db, wake)
  const sourceReads = countSourceReads(/LEFT JOIN runs sent/)

  expect(closeTodo(db, id, 'chad', 'dismissed')).toBe(true)
  expect(sourceReads()).toBe(0)
  expect(() => transaction(db, () => {
    expect(closeTodo(db, id, 'chad', 'closed')).toBe(true)
    expect(eventBus(db).pending()).toHaveLength(1)
    expect(wake).not.toHaveBeenCalled()
    throw new Error('roll back task and event')
  })).toThrow('roll back task and event')
  expect(state(id)).toBe('dismissed')
  expect(eventBus(db).pending()).toEqual([])
  expect(wake).not.toHaveBeenCalled()

  expect(closeTodo(db, id, 'chad', 'closed')).toBe(true)
  expect(closeTodo(db, id, 'chad', 'closed')).toBe(false)
  expect(sourceReads()).toBe(2)
  expect(wake).toHaveBeenCalledTimes(1)
  const [first] = eventBus(db).pending()
  expect(first).toMatchObject({ scope: directoryIdentity(folder), topic: 'task.completed', source, resultRef: source })
  reopenTodo(db, id, 'chad')
  expect(closeTodo(db, id, 'chad', 'closed')).toBe(true)
  expect(eventBus(db).pending()).toHaveLength(2)
  expect(eventBus(db).pending()[1]!.event).not.toBe(first!.event)
})

it('resolves the current exact folder and drops absent, malformed, removed or moved sources', () => {
  const { id, source, group } = task()
  subscribe('task.completed', source)
  expect(sourceFolder(db, 'task.completed', source)).toBe(folder)
  expect(sourceFolder(db, 'shift.completed', source)).toBeUndefined()
  expect(sourceFolder(db, 'task.completed', 'task:')).toBeUndefined()
  setTaskGroupFolder(db, group, other)
  expect(sourceFolder(db, 'task.completed', source)).toBe(other)
  expect(closeTodo(db, id, 'chad', 'closed')).toBe(true)
  expect(eventBus(db).pending()).toEqual([])
  moveTodo(db, id, null, 'chad')
  expect(sourceFolder(db, 'task.completed', source)).toBeUndefined()
  deleteTodo(db, id)
  expect(sourceFolder(db, 'task.completed', source)).toBeUndefined()

  const a = item()
  const itemSource = `shift-item:${a.id}`
  expect(sourceFolder(db, 'shift.item.completed', itemSource)).toBe(folder)
  updateItem(db, a.id, { folder: folder + '/.' })
  expect(sourceFolder(db, 'shift.item.completed', itemSource)).toBeUndefined()
  updateItem(db, a.id, { folder })
  removeItem(db, a.id)
  expect(sourceFolder(db, 'shift.item.completed', itemSource)).toBeUndefined()
})

it('uses the task’s recorded execution folder and falls back after a failed attempt', () => {
  const { id, source } = task()
  const run = createSession(db, {
    instruction: 'Synthetic send', provider: 'claude', model: 'claude-opus-5-5', effort: null, permissionProfile: 'auto', folder: other,
  })
  subscribe('task.completed', source)
  subscribe('task.completed', source, other)
  const candidates = (path: string) => eventSources(db, { folder: path, folderId: directoryIdentity(path)! },
    'task.completed', Number.MAX_SAFE_INTEGER, () => undefined, () => []).entries
  recordSend(db, id, 'sent', run.id, null)
  expect(candidates(other)).toEqual([{ source }])
  expect(candidates(folder)).toEqual([])
  expect(sourceFolder(db, 'task.completed', source)).toBe(other)
  expect(closeTodo(db, id, 'chad', 'closed')).toBe(true)

  reopenTodo(db, id, 'chad')
  setRunStatus(db, run.id, 'failed')
  expect(candidates(folder)).toEqual([{ source }])
  expect(sourceFolder(db, 'task.completed', source)).toBe(folder)
  expect(closeTodo(db, id, 'chad', 'closed')).toBe(true)
  expect(eventBus(db).pending().map((delivery) => delivery.scope)).toEqual([directoryIdentity(other), directoryIdentity(folder)])
})

it('looks up changed shift sources only and publishes one event per completion', () => {
  const completed = item()
  const failed = item()
  const run = createRun(db, NIGHT_GROUP_ID, null)
  const itemSource = `shift-item:${completed.id}`
  const shiftSource = `shift:${run.id}`
  subscribe('shift.item.completed', itemSource)
  subscribe('shift.item.completed', `shift-item:${failed.id}`)
  subscribe('shift.completed', shiftSource)
  for (let i = 0; i < 50; i++) item(other)
  const sourceReads = countSourceReads(/SELECT folder FROM shift_items|SELECT min\(folder\) AS folder FROM shift_items/)

  expect(setPhase(db, completed.id, ['waiting'], 'checking', null)).toBe(true)
  expect(setPhase(db, completed.id, ['waiting'], 'done', null)).toBe(false)
  expect(finishSettledRuns(db, 10)).toEqual([])
  expect(sourceReads()).toBe(0)
  expect(setPhase(db, completed.id, ['checking'], 'done', null)).toBe(true)
  expect(setPhase(db, completed.id, ['checking'], 'done', null)).toBe(false)
  expect(setPhase(db, failed.id, ['waiting'], 'failed', null)).toBe(true)
  expect(finishSettledRuns(db, 20)).toEqual([run.id])
  expect(finishSettledRuns(db, 30)).toEqual([])
  expect(sourceReads()).toBe(2)
  expect(eventBus(db).pending().map(({ topic, source }) => ({ topic, source }))).toEqual([
    { topic: 'shift.item.completed', source: itemSource },
    { topic: 'shift.completed', source: shiftSource },
  ])
})

it('does not publish a mixed-project shift or a stopped shift', () => {
  const a = item()
  const b = item(other)
  const mixed = createRun(db, NIGHT_GROUP_ID, null)
  const mixedSource = `shift:${mixed.id}`
  subscribe('shift.completed', mixedSource)
  expect(sourceFolder(db, 'shift.completed', mixedSource)).toBeUndefined()
  for (const entry of [a, b]) expect(setPhase(db, entry.id, ['waiting'], 'done', null)).toBe(true)
  expect(finishSettledRuns(db, 10)).toEqual([mixed.id])

  const waitingForAnswer = item()
  item()
  const stopped = createRun(db, NIGHT_GROUP_ID, null)
  subscribe('shift.completed', `shift:${stopped.id}`)
  expect(setPhase(db, waitingForAnswer.id, ['waiting'], 'needs_you', null)).toBe(true)
  expect(stopRun(db, stopped.id, 20)).toBe(true)
  expect(startChecking(db, waitingForAnswer.id)).toBe(true)
  expect(setPhase(db, waitingForAnswer.id, ['checking'], 'done', null)).toBe(true)
  expect(finishSettledRuns(db, 30)).toEqual([stopped.id])
  expect(eventBus(db).pending()).toEqual([])
})

it('rolls back shift transitions when publication fails and emits on retry', () => {
  const a = item()
  const run = createRun(db, NIGHT_GROUP_ID, null)
  subscribe('shift.item.completed', `shift-item:${a.id}`)
  subscribe('shift.completed', `shift:${run.id}`)
  db.exec(`CREATE TRIGGER fail_publication BEFORE INSERT ON local_events
    BEGIN SELECT RAISE(ABORT, 'publication failed'); END`)
  expect(setPhase(db, a.id, ['waiting'], 'checking', null)).toBe(true)
  expect(() => setPhase(db, a.id, ['checking'], 'done', null)).toThrow('publication failed')
  expect(runItem(db, a.id)?.phase).toBe('checking')
  db.exec('DROP TRIGGER fail_publication')
  expect(setPhase(db, a.id, ['checking'], 'done', null)).toBe(true)

  db.exec(`CREATE TRIGGER fail_publication BEFORE INSERT ON local_events
    BEGIN SELECT RAISE(ABORT, 'publication failed'); END`)
  expect(() => finishSettledRuns(db, 10)).toThrow('publication failed')
  expect(runItem(db, a.id)?.finished).toBe(false)
  expect(eventBus(db).pending()).toHaveLength(1)
  db.exec('DROP TRIGGER fail_publication')
  expect(finishSettledRuns(db, 20)).toEqual([run.id])
  expect(eventBus(db).pending()).toHaveLength(2)
})

it('bounds task source checks and excludes mixed shifts, removed items and private content', () => {
  const project = { folder, folderId: directoryIdentity(folder)! }
  const first = task()
  for (let i = 0; i < 24; i++) task()
  for (let i = 0; i < 25; i++) setTaskGroupFolder(db, task().group, other)
  const reads = countSourceReads(/LEFT JOIN runs sent/)
  const page = eventSources(db, project, 'task.completed', Number.MAX_SAFE_INTEGER, () => undefined, () => [])
  expect(page.entries).toHaveLength(24)
  expect(reads()).toBe(24)
  expect(eventSources(db, project, 'task.completed', page.nextCursor!, () => undefined, () => []).entries).toEqual([{ source: first.source }])
  const candidate = item()
  item(other)
  createRun(db, NIGHT_GROUP_ID, null)
  expect(eventSources(db, project, 'shift.completed', Number.MAX_SAFE_INTEGER, () => undefined, () => []).entries).toEqual([])
  expect(eventSources(db, project, 'shift.item.completed', Number.MAX_SAFE_INTEGER, () => undefined, () => []).entries)
    .toEqual([{ source: 'shift-item:' + candidate.id }])
})

it('seeks by project before resolving Task and Shift owners', () => {
  const project = { folder, folderId: directoryIdentity(folder)! }
  const local = task()
  item()
  const shift = createRun(db, NIGHT_GROUP_ID, null)
  for (let i = 0; i < 40; i++) {
    closeTodo(db, task().id, 'chad', 'closed')
    item()
    stopRun(db, createRun(db, NIGHT_GROUP_ID, null).id, 10)
    setTaskGroupFolder(db, task().group, other)
    item(other)
    createRun(db, NIGHT_GROUP_ID, null)
  }
  const all = vi.spyOn(StatementSync.prototype, 'all')
  for (const [topic, source] of [['task.completed', local.source], ['shift.completed', 'shift:' + shift.id]] as const) {
    all.mockClear()
    expect(eventSources(db, project, topic, Number.MAX_SAFE_INTEGER, () => undefined, () => []).entries).toEqual([{ source }])
    const query = (all.mock.contexts[0] as StatementSync).sourceSQL
    const args = all.mock.calls[0]
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + query).all(...args).map(row => String(row.detail))
    expect(plan).toEqual([expect.stringMatching(/SEARCH active_event_sources USING INDEX event_sources_page .*rowid</)])
    let visited = 0
    db.function('count_candidate', value => { visited++; return value })
    const counted = db.prepare(query.replace('|| id AS source', '|| count_candidate(id) AS source'))
    expect(counted.all(...args)).toHaveLength(1)
    expect(visited).toBe(1)
    for (let i = 0; i < 55; i++) {
      if (topic === 'task.completed') task()
      else {
        item()
        createRun(db, NIGHT_GROUP_ID, null)
      }
    }
    visited = 0
    const page = counted.all(...args)
    expect(page).toHaveLength(25)
    expect(visited).toBe(25)
    visited = 0
    const next = counted.all(folder, page[23].cursor, 25)
    expect(visited).toBe(25)
    expect(next[0].source).toBe(page[24].source)
  }
})

it('resolves run changes by linked source keys without scanning open tasks', () => {
  for (let i = 0; i < 40; i++) task()
  const sql = String(db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'source_runs_insert'").get()!.sql)
  const plans = [...sql.matchAll(/SELECT 'task',[^;]+?(?=ON CONFLICT)/g)].map(([query]) =>
    db.prepare('EXPLAIN QUERY PLAN ' + query.replaceAll('new.id', '?')).all('unrelated').map(row => String(row.detail)))
  expect(plans).toHaveLength(2)
  expect(plans[0]).toContain('SEARCH t USING INDEX idx_todos_run (run_id=?)')
  expect(plans[1]).toContain('SEARCH t USING INDEX idx_todos_source (source_provider=? AND source_ref=?)')
  expect(plans[1]).toContain('SEARCH external_sessions USING INDEX idx_external_sessions_run (run_id=?)')
})
