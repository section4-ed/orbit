// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StatementSync, type DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { deferred } from '../deferred'
import { boardProjection } from '../../src/main/boardProjection'
import { menuState, needsYouItems } from '../../src/main/menuBar/menuBar'
import { boardRows } from '../../src/main/outside/file'
import type { AppState } from '../../src/main/outside/sources/types'
import { SessionWatcher } from '../../src/main/outside/watcher'
import { FakeAdapter } from '../../src/main/providers/fake'
import { boardReader, relinkedRows, rowChanges, sessionRowChanges } from '../../src/main/rowChanges'
import { boardLayout, boardRevision, makeGroup, setPinned } from '../../src/main/store/board'
import { bindNativeRef, getRun, openPending } from '../../src/main/store/runs'
import { openDb, transaction } from '../../src/main/store/db'
import { getExternalSession, upsertExternalSession } from '../../src/main/store/external'
import { setWorkFolder } from '../../src/main/store/workFolders'
import { RunSupervisor } from '../../src/main/supervisor'
import { throttleChanges } from '../../src/main/throttle'
import { outsideRow } from '../renderer/helpers'
import * as placement from '../../src/shared/board'
import { childPinKey, compareBoardRows } from '../../src/shared/board'
import type { ChangeEvent } from '../../src/shared/types'
import { boardRun, outsideSession } from './outside/builders'
import { fakeSource } from './outside/fakeSources'

let root: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-changes-'))
  process.env['ORBIT_HOME'] = root
  db = openDb(join(root, 'test.db'))
})
afterEach(() => {
  vi.useRealTimers()
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

function populate(count: number) {
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
    INSERT INTO runs (id, instruction, provider, native_ref, status, started_at, last_event_at)
    SELECT 'other-' || i, 'Example', 'codex', 'ref-' || i, 'idle', i, i FROM n;
    INSERT INTO todos (id, text, origin, source_provider, source_ref, created_by, created_at, kind)
    SELECT id, 'Sample', 'session', provider, native_ref, 'for_you', started_at, 'check' FROM runs WHERE provider = 'codex';
    INSERT INTO shift_items (id, task, folder, source_run_id, position)
    SELECT id, 'Sample', '/sample', id, started_at FROM runs WHERE provider = 'codex'`)
}

it.each([false, true])('updates a pinned outside card before the first desktop layout read after a parent scan (relisted %s)', async relisted => {
  const parent = outsideSession({ nativeRef: 'parent', lastActivityAt: Date.now() })
  const child = outsideSession({ nativeRef: 'child', lastActivityAt: Date.now() })
  const board = boardProjection(db, () => ({}))
  const events: ChangeEvent[] = []
  let archived = false
  const watcher = new SessionWatcher(db, {
    sources: [fakeSource('claude', {
      list: async () => archived ? [parent] : [parent, child],
      archived: async refs => new Set(refs.filter(ref => archived && ref === child.nativeRef)),
    })],
    housekeeper: () => null,
    onChange(outsideIds, sourcesChanged, cardKeys) {
      const event = { kind: 'outside' as const, outsideIds, sourcesChanged, cardKeys }
      events.push(event)
      board.changed(event)
    },
  })
  try {
    await watcher.scan()
    const row = board.read().find(row => row.cardKey === 'claude:child')!
    setPinned(db, row.cardKey, true)
    expect(board.layout().pinned).toEqual(['claude:child'])
    if (relisted) {
      archived = true
      await watcher.scan()
      expect(getExternalSession(db, row.id)).toBeNull()
      expect(board.layout().pinned).toEqual(['claude:child'])
      archived = false
    }
    events.length = 0
    child.parentRef = parent.nativeRef
    await watcher.scan()
    expect(events).toContainEqual({
      kind: 'outside', outsideIds: relisted ? undefined : [row.id],
      sourcesChanged: relisted ? undefined : true, cardKeys: ['claude:child'],
    })
    expect(board.layout().pinned).toEqual(['child:claude:child'])
    const rows = board.read()
    const restored = rows.find(session => session.cardKey === row.cardKey)
    expect(restored?.parentId).toBe(rows.find(session => session.cardKey === 'claude:parent')?.id)
    if (relisted) expect(restored?.id).not.toBe(row.id)
  } finally {
    watcher.dispose()
  }
})

it.each([null, 'parent'])('reports focus on a pinned outside session without changing its pin (parent %s)', async parentRef => {
  const session = outsideSession({ lastActivityAt: Date.now(), parentRef })
  const { id } = upsertExternalSession(db, session)
  const cardKey = `claude:${session.nativeRef}`
  setPinned(db, cardKey, true)
  const board = boardProjection(db, () => ({}))
  board.read()
  const layout = board.layout()
  const state: AppState = {
    title: null, desktopSessionId: 'local_sample-desktop', lastFocusedAt: null, awaitingPerson: false, cwd: null,
    scheduledTaskId: null, scheduled: false, startedAt: null, turnOpen: false, summary: null, wrapUp: null, parentRef,
  }
  const events: ChangeEvent[] = []
  const watcher = new SessionWatcher(db, {
    sources: [fakeSource('claude', {
      list: async () => [session], appState: async () => new Map([[session.nativeRef, state]]),
    })],
    housekeeper: () => null,
    onChange(outsideIds, sourcesChanged, cardKeys) {
      const event = { kind: 'outside' as const, outsideIds, sourcesChanged, cardKeys }
      events.push(event)
      board.changed(event)
    },
  })
  try {
    await watcher.scan()
    events.length = 0
    state.lastFocusedAt = Date.now()
    await watcher.scan()
    expect(getExternalSession(db, id)?.seenAt).toBe(state.lastFocusedAt)
    expect(events).toEqual([{ kind: 'outside', outsideIds: [id], sourcesChanged: true }])
    expect(board.layout()).toBe(layout)
  } finally {
    watcher.dispose()
  }
})

it.each([20, 20_000])('visits only the named menu component during a grouped rekey with %i unrelated runs and pins', count => {
  vi.useFakeTimers({ toFake: ['Date'] })
  populate(count)
  db.exec(`INSERT INTO board_cards (card_key, pinned_at, pin_position)
    SELECT 'codex:' || native_ref, 1, started_at FROM runs;
    INSERT INTO board_groups (id, label, created_at)
    SELECT id, 'Other group', started_at FROM runs;
    INSERT INTO board_cards (card_key, group_id)
    SELECT 'codex:first-' || native_ref, id FROM runs
    UNION ALL SELECT 'codex:second-' || native_ref, id FROM runs`)
  const run = boardRun(db)
  const sibling = boardRun(db)
  openPending(db, run.id, { kind: 'approval', providerRequestId: 'grouped', prompt: {} })
  openPending(db, 'other-1', { kind: 'approval', providerRequestId: 'unrelated', prompt: {} })
  makeGroup(db, [`run:${run.id}`, `run:${sibling.id}`], 'Example group')
  const board = boardProjection(db, () => ({}))
  const menu = menuState(board, () => [])
  menu(false)
  const desktopLayout = vi.spyOn(board, 'layout')
  const indexed = vi.spyOn(placement, 'boardCardKey')
  const families = vi.spyOn(placement, 'boardFamilies')
  try {
    const change = bindNativeRef(db, run.id, 'linked')!
    board.changed({ kind: 'sessions', runIds: [run.id], cardKeys: change.cardKeys })
    const result = menu(false)
    expect(desktopLayout).not.toHaveBeenCalled()
    expect(indexed.mock.calls.map(([, key]) => key).sort()).toEqual(['claude:linked', `run:${sibling.id}`].sort())
    expect(families.mock.calls.map(([rows]) => rows.map(row => row.id).sort())).toEqual([[run.id, sibling.id].sort()])
    const fresh = boardProjection(db, () => ({}))
    expect(result.needsYou).toEqual(needsYouItems(fresh.read(), fresh.layout(), Date.now()))
  } finally {
    desktopLayout.mockRestore()
    indexed.mockRestore()
    families.mockRestore()
  }
})

it('patches the menu after a desktop read already picked up a rekey that dissolved a group', () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const run = boardRun(db)
  const outside = upsertExternalSession(db, outsideSession({ nativeRef: 'covered', lastActivityAt: Date.now() }))
  const group = makeGroup(db, [`run:${run.id}`, 'claude:covered'], 'Example group')
  setPinned(db, placement.groupCardKey(group.id), true)
  openPending(db, run.id, { kind: 'approval', providerRequestId: 'grouped', prompt: {} })
  const board = boardProjection(db, () => ({}))
  const menu = menuState(board, () => [])
  expect(menu(false).needsYou[0]?.card).toBe(placement.groupCardKey(group.id))
  const change = bindNativeRef(db, run.id, 'covered')!
  board.changed({ kind: 'outside', outsideIds: [outside.id] })
  board.changed({ kind: 'sessions', runIds: [run.id], cardKeys: change.cardKeys })
  expect(board.layout()).toEqual(boardLayout(db))
  const full = vi.spyOn(board, 'layout')
  try {
    expect(menu(false).needsYou[0]?.card).toBe('claude:covered')
    expect(full).not.toHaveBeenCalled()
  } finally {
    full.mockRestore()
  }
})

it('keeps enrichment scoped when two relinks coalesce ten outside rows', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  populate(100)
  const events: ChangeEvent[] = []
  const batch = sessionRowChanges(() => {}, event => events.push(event), () => undefined, 75)
  const children: string[] = []
  for (const key of ['first', 'second']) {
    const run = boardRun(db)
    for (let i = 0; i < 5; i++) {
      const session = outsideSession({ nativeRef: `${key}-${i}`, parentRef: key })
      children.push(upsertExternalSession(db, session).id)
      db.prepare(`INSERT INTO todos (id, text, origin, source_provider, source_ref, created_by, created_at, kind)
        VALUES (?, 'Scoped check', 'session', 'claude', ?, 'for_you', 0, 'check')`).run(session.nativeRef, session.nativeRef)
    }
    const change = bindNativeRef(db, run.id, key)!
    batch.relink(relinkedRows(db, run.id, change, () => null), change.cardKeys)
  }
  vi.advanceTimersByTime(75)
  const outside = events.find(event => event.kind === 'outside')!
  expect(outside.outsideIds).toHaveLength(10)
  const all = vi.spyOn(StatementSync.prototype, 'all')
  const get = vi.spyOn(StatementSync.prototype, 'get')
  try {
    const rows = boardRows(db, [], { only: 'outside', outsideIds: outside.outsideIds })
    expect(rows.map(row => row.id).sort()).toEqual(children.sort())
    expect(rows.every(row => row.parentId && row.checks?.[0]?.text === 'Scoped check')).toBe(true)
    const sql = [...all.mock.contexts, ...get.mock.contexts].map(s => (s as StatementSync).sourceSQL)
    for (const [table, filter] of [
      ['session_tickets', 'WHERE s.provider = ? AND s.native_ref = ?'],
      ['usage_scans', 'WHERE provider = ? AND native_ref = ?'],
      ['git_progress', 'WHERE folder = ?'],
      ['session_work_folders', 'WHERE provider = ? AND native_ref = ?'],
      ['todos', '(source_provider, source_ref) IN'],
    ] as const) {
      const queries = sql.filter(q => q.includes(`FROM ${table}`))
      expect(queries).not.toHaveLength(0)
      expect(queries.every(q => q.includes(filter))).toBe(true)
    }
    expect(all.mock.results.flatMap(result => result.value)).toHaveLength(22)
  } finally {
    all.mockRestore()
    get.mockRestore()
  }
})

it('binds and replaces the first provider ID with bounded session and layout reads', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  async function measure(count: number, pin: boolean) {
    populate(count)
    db.exec(`INSERT INTO board_cards (card_key, pinned_at, pin_position)
      SELECT 'codex:' || native_ref, 1, started_at FROM runs WHERE provider = 'codex'`)
    const board = boardProjection(db, () => ({}))
    const events: ChangeEvent[] = []
    const batch = sessionRowChanges(board.changed, e => events.push(e), () => undefined, 75)
    const claude = new FakeAdapter('claude')
    const dot = vi.fn(() => null)
    const changes: unknown[] = []
    const ready = deferred<string>()
    const start = deferred<void>()
    claude.emitRunStarted = false
    claude.beforeStartResolves = async ({ runId }) => { ready.resolve(runId); await start.promise }
    const supervisor = new RunSupervisor(db, {
      claude, codex: new FakeAdapter('codex'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot'), gemini: new FakeAdapter('gemini'),
    }, (id, _, change) => {
      if (change?.nativeRef) {
        changes.push(change.nativeRef)
        batch.relink(relinkedRows(db, id, change.nativeRef, dot), change.nativeRef.cardKeys)
      } else batch.change(id)
    })
    const launch = supervisor.startRun('claude', { text: 'Example', images: [] }, { folder: root })
    const id = await ready.promise
    const first = `fake-${id}`
    const provisional = `run:${id}`
    const covered = upsertExternalSession(db, outsideSession({ nativeRef: first }))
    const child = boardRun(db)
    db.prepare('UPDATE runs SET parent_ref = ? WHERE id = ?').run(`claude:${first}`, child.id)
    const replace = upsertExternalSession(db, outsideSession({ nativeRef: 'after' }))
    const outside = upsertExternalSession(db, outsideSession({ parentRef: 'after' }))
    if (pin) setPinned(db, childPinKey(provisional), true)
    vi.advanceTimersByTime(75)
    events.length = 0
    const before = board.readChanges().snapshot
    const layout = board.layout()
    const revision = boardRevision(db)
    expect(before.find(row => row.id === child.id)?.parentId).toBe(covered.id)
    const bind = (nativeRef: string) => claude.emit(id, { type: 'run.started', nativeRef })
    expect(() => transaction(db, () => {
      bind(first)
      expect(changes).toEqual([])
      throw new Error('rollback')
    })).toThrow('rollback')
    expect(changes).toEqual([])
    expect(getRun(db, id)?.nativeRef).toBeNull()
    expect(getExternalSession(db, covered.id)?.state).toBe('new')
    expect(boardRevision(db)).toBe(revision)
    expect(board.read()).toBe(before)
    expect(board.layout()).toBe(layout)

    bind(first)
    expect(changes).toEqual([expect.objectContaining({ prior: null, nativeRef: first, coveredOutsideId: covered.id })])
    vi.advanceTimersByTime(75)
    const firstKeys = pin ? [provisional, `claude:${first}`] : undefined
    expect(events).toEqual([
      { kind: 'outside', outsideIds: [covered.id] },
      { kind: 'sessions', runIds: [id, child.id], cardKeys: firstKeys },
    ])
    expect(boardRevision(db) === revision).toBe(!pin)
    const all = vi.spyOn(StatementSync.prototype, 'all')
    const get = vi.spyOn(StatementSync.prototype, 'get')
    const next = board.readChanges(before)
    const nextLayout = board.layout()
    function countRows(layout: boolean) {
      const isLayout = (s: StatementSync) => /board_(cards|groups)/.test(s.sourceSQL)
      const records = (xs: typeof all | typeof get) => xs.mock.results.flatMap(({ value }, i) =>
        isLayout(xs.mock.contexts[i] as StatementSync) === layout ? Array.isArray(value) ? value : value ? [value] : [] : [])
      return records(all).length + records(get).length
    }
    const counts = { sessions: countRows(false), layout: countRows(true), layoutQueries: [...all.mock.contexts, ...get.mock.contexts]
      .filter(s => /board_(cards|groups)/.test((s as StatementSync).sourceSQL)).length }
    all.mockRestore()
    get.mockRestore()
    expect(next.delta?.added.size).toBe(2)
    expect(next.delta?.removed.size).toBe(3)
    expect(next.snapshot.find(row => row.id === child.id)?.parentId).toBe(id)
    expect(next.snapshot.find(row => row.id === covered.id)).toBeUndefined()
    expect(nextLayout).toEqual(boardLayout(db))
    if (!pin) expect(nextLayout).toBe(layout)
    expect(next.snapshot).toEqual(boardProjection(db, () => ({})).read())
    expect(board.homeRuns([id]).map(item => item.row.cardKey)).toEqual([`claude:${first}`])

    start.resolve()
    await launch
    vi.advanceTimersByTime(75)
    events.length = 0
    bind('after')
    vi.advanceTimersByTime(75)
    expect(events).toEqual([
      { kind: 'outside', outsideIds: [replace.id, outside.id] },
      { kind: 'sessions', runIds: [id, child.id], cardKeys: pin ? [`claude:${first}`, 'claude:after'] : undefined },
    ])
    const reconnect = boardProjection(db, () => ({}))
    expect(board.read()).toEqual(reconnect.read())
    expect(board.layout()).toEqual(reconnect.layout())
    expect(board.homeRuns([id]).map(item => item.row.cardKey)).toEqual(['claude:after'])
    expect(dot).not.toHaveBeenCalled()
    return counts
  }
  for (const pin of [false, true]) {
    const small = await measure(20, pin)
    db.exec('DELETE FROM todos; DELETE FROM shift_items; DELETE FROM events; DELETE FROM external_sessions; DELETE FROM board_cards; DELETE FROM runs')
    const large = await measure(20_000, pin)
    expect(large).toEqual(small)
    expect(large.sessions).toBe(4)
    expect(large.layout).toBe(pin ? 1 : 0)
    expect(large.layoutQueries).toBe(pin ? 4 : 0)
    db.exec('DELETE FROM todos; DELETE FROM shift_items; DELETE FROM events; DELETE FROM external_sessions; DELETE FROM board_cards; DELETE FROM runs')
  }
})

it.each(['usage', 'subagent'])('one %s update reads a fixed number of statements and rows with a small and large board', async (what) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const path = join(root, 'record.jsonl')
  const sources = [fakeSource('claude', { recordPath: async () => path })]
  const list = (only?: 'runs' | 'outside', ids?: string[]) => boardRows(db, sources, { only, runIds: ids, outsideIds: ids })
  const board = boardReader(list)
  const events: ChangeEvent[] = []
  const send = (e: ChangeEvent) => {
    events.push(e)
    board.changed(e)
    if (e.kind === 'sessions') list('runs', e.runIds)
    if (e.kind === 'outside') list('outside', e.outsideIds)
  }
  const { change } = throttleChanges(runIds => send({ kind: 'sessions', runIds }), 75)
  const claude = new FakeAdapter('claude')
  const supervisor = new RunSupervisor(db, {
    claude, codex: new FakeAdapter('codex'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot'), gemini: new FakeAdapter('gemini'),
  }, (id, relink) => change(relink ? undefined : id))
  const watcher = new SessionWatcher(db, {
    sources, housekeeper: () => null, onChange: vi.fn(), onRowDataChange: rowChanges(db, send, change, 5000).scanned,
  })
  const run = await supervisor.startRun('claude', { text: 'Example', images: [] }, { folder: root })
  claude.emit(run.id, { type: 'turn.completed' })
  vi.advanceTimersByTime(75)
  const measure = async (n: number) => {
    board.read(true)
    events.length = 0
    const get = vi.spyOn(StatementSync.prototype, 'get')
    const all = vi.spyOn(StatementSync.prototype, 'all')
    try {
      if (what === 'usage') {
        writeFileSync(path, JSON.stringify({ type: 'assistant', message: { id: `example-${n}`, model: 'claude-sonnet-4-5', content: [],
          usage: { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: n } } }) + '\n', { flag: 'a' })
        await watcher.readUsage([{ provider: 'claude', nativeRef: run.nativeRef! }])
      } else {
        claude.emit(run.id, { type: 'files.written', paths: ['/sample/notes.md'] })
      }
      vi.advanceTimersByTime(5075)
      expect(events).toEqual([{ kind: 'sessions', runIds: [run.id] }])
      const rows = board.read()
      expect(board.read()).toBe(rows)
      return { queries: get.mock.calls.length + all.mock.calls.length,
        rows: get.mock.calls.length + all.mock.results.reduce((sum, r) => sum + r.value.length, 0) }
    } finally {
      get.mockRestore()
      all.mockRestore()
    }
  }
  // Warm the usage reader and its one-time migrations.
  await measure(1)
  const small = await measure(2)
  populate(1000)
  const large = await measure(3)
  expect(large).toEqual(small)
  expect(large.rows).toBeLessThan(60)
  watcher.dispose()
})

it('includes every row in a changed worktree and all refs folded into a cost window', () => {
  vi.useFakeTimers()
  const started = boardRun(db, { folder: '/sample/start' })
  const moved = outsideSession({ folder: '/sample/start' })
  const { id } = upsertExternalSession(db, moved)
  setWorkFolder(db, moved.nativeRef, moved.folder!, '/sample/work')
  const send = vi.fn()
  const run = vi.fn()
  const changes = rowChanges(db, send, run, 5000)
  changes.send([], new Set(['/sample/work']))
  expect(send).toHaveBeenCalledExactlyOnceWith({ kind: 'outside', outsideIds: [id] })
  expect(run).not.toHaveBeenCalled()
  changes.send([], new Set(['/sample/start']))
  expect(run).toHaveBeenCalledExactlyOnceWith(started.id)
  expect(send).toHaveBeenCalledTimes(1)
  send.mockClear()
  const other = outsideSession()
  const next = upsertExternalSession(db, other)
  for (const session of [moved, other, moved]) changes.scanned({ tickets: false }, [session])
  vi.advanceTimersByTime(5000)
  expect(send).toHaveBeenCalledExactlyOnceWith({ kind: 'outside', outsideIds: [id, next.id] })
})

it('keeps keyed rows ordered with bounded sort comparisons on a small patch, including overlapping IDs', () => {
  let reads = 0
  const row = (id: string, kind: 'run' | 'outside', at: number) => {
    const value = outsideRow({ id, kind, lastActivityAt: new Date(at).toISOString() })
    return { ...value, get lastActivityAt() { reads++; return value.lastActivityAt } }
  }
  const outside = row('0', 'outside', 1)
  const original = Array.from({ length: 10_000 }, (_, i) => row(String(i), 'run', i))
  let rows = [outside, ...original.reverse()]
  const reader = boardReader((only, ids) => ids
    ? rows.filter(item => item.kind === (only === 'runs' ? 'run' : 'outside') && ids.includes(item.id)) : rows)
  const initial = reader.readChanges().snapshot
  const next = row('0', 'run', 20_000)
  rows = [outside, next, ...original.slice(0, -1)]
  reads = 0
  reader.changed({ kind: 'sessions', runIds: [], heartbeatIds: ['0'] })
  const moved = reader.read()
  expect(reads).toBeLessThan(200)
  expect(moved[0]).toBe(outside)
  expect(moved[1]).toBe(next)
  expect(moved[2]).toBe(initial[1])
  rows = [next, ...original.slice(0, -10), row('new', 'run', 12)].sort(compareBoardRows)
  reader.changed({ kind: 'outside', outsideIds: ['0'] })
  reader.changed({ kind: 'sessions', runIds: [...original.slice(-10, -1).map(r => r.id), 'new'] })
  const { snapshot, delta } = reader.readChanges(initial)
  expect(snapshot).toEqual(rows)
  expect(delta?.added.size).toBe(2)
  expect(delta?.removed.size).toBe(11)
  reader.changed({ kind: 'sessions' })
  expect(reader.readChanges(snapshot).delta).toBeUndefined()
})
