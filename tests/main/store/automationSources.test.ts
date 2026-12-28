// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type DatabaseSync, StatementSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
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
  recordSend(db, id, 'sent', run.id, null)
  expect(sourceFolder(db, 'task.completed', source)).toBe(other)
  expect(closeTodo(db, id, 'chad', 'closed')).toBe(true)

  reopenTodo(db, id, 'chad')
  setRunStatus(db, run.id, 'failed')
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
