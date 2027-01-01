// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StatementSync, type DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { eventBus, listen, route } from '../../../src/main/automation/dispatch'
import { eventSources } from '../../../src/main/automation/inspection'
import { directoryIdentity } from '../../../src/main/paths'
import { publishBlocker } from '../../../src/main/store/blockerEvents'
import { openDb } from '../../../src/main/store/db'
import { createRun } from '../../../src/main/store/runs'
import { transaction } from '../../../src/main/store/sqlite'

let root: string
let folder: string
let scope: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-blocker-events-'))
  folder = join(root, 'project')
  mkdirSync(folder)
  scope = directoryIdentity(folder)!
  db = openDb(join(root, 'test.db'))
})

afterEach(() => {
  vi.restoreAllMocks()
  db.close()
  rmSync(root, { recursive: true, force: true })
})

function run(verified = true) {
  const { id } = createRun(db, {
    folder, instruction: 'Synthetic session prompt', provider: 'claude', model: 'test', effort: null, permissionProfile: 'auto',
  })
  if (verified) db.prepare('INSERT INTO tracker_run_folders VALUES (?, ?)').run(id, scope)
  return { id, source: `run:${id}` }
}

function subscribe(topic: string, source: string, project = scope) {
  const id = JSON.stringify([topic, source, project])
  eventBus(db).subscribe({ id, scope: project, topic, source, target: 'bell:owner' })
  return id
}

it('discovers verified run sources and matches the exact blocker topic, run and project with only a run reference', () => {
  const { id, source } = run()
  const other = run(false)
  const otherFolder = join(root, 'other')
  mkdirSync(otherFolder)
  const otherScope = directoryIdentity(otherFolder)!
  const blockerId = randomUUID()
  const bus = eventBus(db)
  const outcomes = ['raised', 'answered', 'resolved', 'dismissed'] as const
  subscribe('session.attention.required', source)
  const matching = outcomes.map(outcome => {
    const topic = `session.blocker.${outcome}` as const
    expect(eventSources(db, { folder, folderId: scope }, topic, Number.MAX_SAFE_INTEGER, () => undefined, () => [])).toEqual({
      topic, actions: ['notification.create'], entries: [{ source }], nextCursor: null,
    })
    subscribe(topic, other.source)
    subscribe(topic, source, otherScope)
    return subscribe(topic, source)
  })
  for (const [index, outcome] of outcomes.entries()) {
    publishBlocker(db, id, blockerId, outcome)
    expect(bus.pending()).toHaveLength(index + 1)
  }
  const receipts = db.prepare('SELECT * FROM local_events ORDER BY rowid').all()
  expect(receipts).toEqual(outcomes.map(outcome => {
    const topic = `session.blocker.${outcome}`
    return { id: JSON.stringify([topic, source, blockerId]), scope, topic, source, resultRef: source, orphanedAt: null }
  }))
  expect(bus.pending().map(delivery => [delivery.sub, delivery.resultRef, route(delivery)])).toEqual(
    matching.map(sub => [sub, source, 'notification.create']),
  )
})

it('wakes only after commit and deduplicates a blocker transition across restart', () => {
  const { id, source } = run()
  const blockerId = randomUUID()
  const publish = () => publishBlocker(db, id, blockerId, 'raised')
  const wake = vi.fn(() => expect(db.isTransaction).toBe(false))
  subscribe('session.blocker.raised', source)
  listen(db, wake)
  expect(() => transaction(db, () => {
    publish()
    expect(wake).not.toHaveBeenCalled()
    throw new Error('rollback')
  })).toThrow('rollback')
  expect(eventBus(db).pending()).toEqual([])
  transaction(db, publish)
  expect(wake).toHaveBeenCalledTimes(1)
  db.close()
  db = openDb(join(root, 'test.db'))
  listen(db, wake)
  publish()
  expect(wake).toHaveBeenCalledTimes(1)
  expect(eventBus(db).pending()).toHaveLength(1)
  publishBlocker(db, id, randomUUID(), 'raised')
  expect(wake).toHaveBeenCalledTimes(2)
  expect(eventBus(db).pending()).toHaveLength(2)
})

it('skips the run lookup without an exact source and topic subscription and rejects stale launch evidence', () => {
  const { id, source } = run()
  const blockerId = randomUUID()
  const bus = eventBus(db)
  const wake = vi.fn()
  listen(db, wake)
  const get = vi.spyOn(StatementSync.prototype, 'get')
  const readCount = () => get.mock.contexts.filter(statement =>
    (statement as StatementSync).sourceSQL.includes('JOIN tracker_run_folders f ON f.run_id = r.id')).length
  subscribe('session.blocker.answered', source)
  publishBlocker(db, id, blockerId, 'raised')
  expect(readCount()).toBe(0)

  subscribe('session.blocker.raised', source)
  renameSync(folder, join(root, 'previous-project'))
  mkdirSync(folder)
  publishBlocker(db, id, blockerId, 'raised')
  expect(readCount()).toBe(1)
  expect(wake).not.toHaveBeenCalled()
  expect(bus.pending()).toEqual([])
  expect(db.prepare('SELECT id FROM local_events').all()).toEqual([])
})
