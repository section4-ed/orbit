// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { consume, eventBus } from '../../../src/main/automation/dispatch'
import { consumeTurn, markNewRun, prepareTurn, publishObservedTurns, publishRunTurn, turnKey, type QueueTarget } from '../../../src/main/foryou/queue'
import { observeFiledRuns, observeTrackedSessions } from '../../../src/main/outside/observe'
import type { AppState, OutsideSession } from '../../../src/main/outside/sources/types'
import { orbitNativeRefs, SessionWatcher } from '../../../src/main/outside/watcher'
import { msg } from '../helpers'
import { fakeSource } from '../outside/fakeSources'
import { dbPath } from '../../../src/main/paths'
import type { ProviderHistory, ProviderHistoryTurn } from '../../../src/main/providers/types'
import { openDb, transaction } from '../../../src/main/store/db'
import { listedSignature, markFiled, setMarkedDone, setObservedRecord, upsertExternalSession } from '../../../src/main/store/external'
import { createRun, getRun } from '../../../src/main/store/runs'
import { getSetting, setSetting } from '../../../src/main/store/settings'
import { combineHooks, RunSupervisor, type RunHooks } from '../../../src/main/supervisor'
import { FOR_YOU_ENABLED_AT_KEY, FOR_YOU_MODE_KEY } from '../../../src/shared/foryou'
import type { Run } from '../../../src/shared/types'
import { FakeAdapter } from '../../../src/main/providers/fake'

vi.mock('../../../src/main/tickets/scan', () => ({ scanSessionTickets: vi.fn(async () => ({ tickets: false, routines: false, artifacts: false })) }))

let root: string
let folder: string
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-foryou-queue-'))
  process.env['ORBIT_HOME'] = root
  folder = join(root, 'work')
  mkdirSync(folder)
  db = openDb(dbPath())
  // Tasks was enabled a minute after BASE: turn(i) for i < 60 ended before it, turn(60) and later since.
  setSetting(db, FOR_YOU_ENABLED_AT_KEY, String(ENABLED_AT))
})
afterEach(() => {
  db.close()
  delete process.env['ORBIT_HOME']
  rmSync(root, { recursive: true, force: true })
})

let refs = 0
const nextRef = () => `0000000${refs}-0000-4000-8000-${String(++refs).padStart(12, '0')}`
const BASE = Date.parse('2026-11-30T10:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()
const ENABLED_AT = BASE + 60_000

/** The i-th turn: completed by default, ending i seconds after BASE with its own answer. */
const turn = (i: number, over: Partial<ProviderHistoryTurn> = {}): ProviderHistoryTurn => ({
  userText: `Placeholder question ${i}`,
  status: 'completed',
  assistantFinal: `Placeholder answer ${i}`,
  startedAt: null,
  endedAt: iso(BASE + i * 1_000),
  ...over,
})
const record = (turns: ProviderHistoryTurn[]): ProviderHistory => ({
  turns,
  lastActivityAt: iso(BASE + turns.length * 1_000 + 500),
  precision: 'ms',
})
const keyOf = (t: ProviderHistoryTurn) => turnKey(t.endedAt!, t.assistantFinal!)

interface InputRow {
  provider: string
  native_ref: string
  turn_key: string
  session_title: string | null
  folder: string | null
  final_text: string
  app_summary: string | null
  wrap_up: string | null
  queued_at: number
  consumed_at: number | null
}
const inputs = () => db.prepare('SELECT * FROM todo_inputs ORDER BY rowid').all() as unknown as InputRow[]
const deliveries = () => eventBus(db).pending().filter(({ topic }) => topic === 'session.turn.completed')
const claimTurns = () => {
  for (const delivery of deliveries()) consume(db, delivery, 'tasks', consumeTurn)
}

function queueTurnEndings(db: DatabaseSync, target: QueueTarget, history: ProviderHistory, state?: AppState): number {
  const before = inputs().length
  publishObservedTurns(db, target, history, state)
  claimTurns()
  return inputs().length - before
}

function reopen(): void {
  db.close()
  db = openDb(dbPath())
}

function fakeSupervisor() {
  const claude = new FakeAdapter('claude')
  const codex = new FakeAdapter('codex')
  const sup = new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {})
  return { sup, claude, codex }
}


/** A tracked outside session's row and the target that queues for it. */
function trackedTarget(nativeRef = nextRef(), provider: 'claude' | 'codex' = 'claude'): QueueTarget {
  const { id } = upsertExternalSession(db, {
    provider,
    nativeRef,
    folder,
    title: 'Placeholder session',
    firstMessage: 'Placeholder ask',
    lastActivityAt: BASE,
    startedAt: null,
  })
  return { kind: 'session', id, provider, nativeRef, title: 'Placeholder session', folder }
}

const sessionMark = (id: string) =>
  (db.prepare('SELECT followups_through AS m FROM external_sessions WHERE id = ?').get(id) as { m: string | null }).m

const appState = (over: Partial<AppState> = {}): AppState => ({
  title: null,
  desktopSessionId: null,
  lastFocusedAt: null,
  awaitingPerson: false,
  parentRef: null,
  cwd: null,
  scheduledTaskId: null,
  scheduled: false,
  startedAt: null,
  turnOpen: false,
  summary: { category: 'completed', needsAction: null, detail: 'Placeholder detail', turnRef: null },
  wrapUp: 'Placeholder wrap-up',
  ...over,
})

describe('turnKey', () => {
  it('is the first 16 hex characters of SHA-256 over the end time and the final answer', () => {
    const expected = createHash('sha256').update('2026-11-30T10:00:01.000Z\nPlaceholder answer').digest('hex').slice(0, 16)
    expect(turnKey('2026-11-30T10:00:01.000Z', 'Placeholder answer')).toBe(expected)
    expect(turnKey('2026-11-30T10:00:01.000Z', 'Another answer')).not.toBe(expected)
  })
})

describe('queueTurnEndings', () => {
  it('a session first seen with only turns from before Tasks was enabled queues nothing and is marked', () => {
    const target = trackedTarget()
    expect(queueTurnEndings(db, target, record([turn(1), turn(2), turn(3, { status: 'in_progress', assistantFinal: null, endedAt: null })]))).toBe(0)
    expect(inputs()).toEqual([])
    expect(JSON.parse(sessionMark(target.id)!)).toEqual({ key: keyOf(turn(2)), endedAt: turn(2).endedAt })
    // The next completed turn is the first one queued.
    expect(queueTurnEndings(db, target, record([turn(1), turn(2), turn(3)]))).toBe(1)
    expect(inputs().map((r) => r.turn_key)).toEqual([keyOf(turn(3))])
  })

  it('a new session first seen with a turn completed since Tasks was enabled queues it', () => {
    const target = trackedTarget()
    expect(queueTurnEndings(db, target, record([turn(1), turn(60), turn(61)]), appState())).toBe(2)
    expect(inputs().map((r) => r.final_text)).toEqual(['Placeholder answer 60', 'Placeholder answer 61'])
    expect(inputs()[1]).toMatchObject({ wrap_up: 'Placeholder wrap-up' })
    expect(JSON.parse(sessionMark(target.id)!)).toEqual({ key: keyOf(turn(61)), endedAt: turn(61).endedAt })
    expect(queueTurnEndings(db, target, record([turn(1), turn(60), turn(61)]))).toBe(0)
  })

  it('enabled_at is set the first time a turn ending is considered with Tasks on, never while off, and never reset', () => {
    db.prepare('DELETE FROM settings WHERE key = ?').run(FOR_YOU_ENABLED_AT_KEY)
    setSetting(db, FOR_YOU_MODE_KEY, 'off')
    const target = trackedTarget()
    queueTurnEndings(db, target, record([turn(1)]))
    expect(getSetting(db, FOR_YOU_ENABLED_AT_KEY)).toBeNull()
    setSetting(db, FOR_YOU_MODE_KEY, 'edits')
    const before = Date.now()
    queueTurnEndings(db, target, record([turn(1)]))
    const set = Number(getSetting(db, FOR_YOU_ENABLED_AT_KEY))
    expect(set).toBeGreaterThanOrEqual(before)
    expect(set).toBeLessThanOrEqual(Date.now())
    queueTurnEndings(db, trackedTarget(), record([turn(1)]))
    expect(Number(getSetting(db, FOR_YOU_ENABLED_AT_KEY))).toBe(set)
  })

  it('a first sighting while Tasks is off queues nothing, even for turns since it was enabled, and is marked', () => {
    setSetting(db, FOR_YOU_MODE_KEY, 'off')
    const target = trackedTarget()
    expect(queueTurnEndings(db, target, record([turn(60), turn(61)]))).toBe(0)
    expect(JSON.parse(sessionMark(target.id)!)).toEqual({ key: keyOf(turn(61)), endedAt: turn(61).endedAt })
  })

  it('a first sighting with no completed turn yet queues the first one that completes', () => {
    const target = trackedTarget()
    expect(queueTurnEndings(db, target, record([turn(1, { status: 'in_progress', assistantFinal: null, endedAt: null })]))).toBe(0)
    expect(sessionMark(target.id)).not.toBeNull()
    expect(queueTurnEndings(db, target, record([turn(1)]))).toBe(1)
    expect(inputs().map((r) => r.final_text)).toEqual(['Placeholder answer 1'])
  })

  it('only completed turns after the mark are queued, once', () => {
    const target = trackedTarget()
    queueTurnEndings(db, target, record([turn(1)]))
    expect(queueTurnEndings(db, target, record([turn(1), turn(2), turn(3)]))).toBe(2)
    expect(queueTurnEndings(db, target, record([turn(1), turn(2), turn(3), turn(4)]))).toBe(1)
    const rows = inputs()
    expect(rows.map((r) => r.final_text)).toEqual(['Placeholder answer 2', 'Placeholder answer 3', 'Placeholder answer 4'])
    expect(rows[0]).toMatchObject({ provider: 'claude', native_ref: target.nativeRef, session_title: 'Placeholder session', folder, consumed_at: null })
    expect(JSON.parse(sessionMark(target.id)!)).toEqual({ key: keyOf(turn(4)), endedAt: turn(4).endedAt })
  })

  it('interrupted and in-progress turns are skipped', () => {
    const target = trackedTarget()
    queueTurnEndings(db, target, record([turn(1)]))
    const turns = [
      turn(1),
      turn(2, { status: 'interrupted', assistantFinal: null }),
      turn(3, { status: 'failed', assistantFinal: null }),
      turn(4),
      turn(5, { status: 'in_progress', assistantFinal: null, endedAt: null }),
    ]
    expect(queueTurnEndings(db, target, record(turns))).toBe(1)
    expect(inputs().map((r) => r.final_text)).toEqual(['Placeholder answer 4'])
  })

  it("the Tasks session's own turns are never queued", () => {
    const nativeRef = nextRef()
    db.prepare('INSERT INTO for_you_session (provider, model, native_ref, started_at) VALUES (?, ?, ?, ?)').run('claude', 'haiku', nativeRef, BASE)
    const target = trackedTarget(nativeRef)
    expect(queueTurnEndings(db, target, record([turn(1)]))).toBe(0)
    expect(queueTurnEndings(db, target, record([turn(1), turn(2)]))).toBe(0)
    expect(inputs()).toEqual([])
    expect(sessionMark(target.id)).toBeNull()
  })

  it('qualifies both delivery and queue deduplication by provider, including Tasks self-exclusion', () => {
    const ref = nextRef()
    const claude = trackedTarget(ref)
    const codex = trackedTarget(ref, 'codex')
    const history = record([turn(60)])
    publishObservedTurns(db, claude, history)
    publishObservedTurns(db, codex, history)
    expect(new Set(deliveries().map(delivery => delivery.event)).size).toBe(2)
    claimTurns()
    expect(inputs().map(row => row.provider)).toEqual(['claude', 'codex'])

    db.prepare('INSERT INTO for_you_session (provider, model, native_ref, started_at) VALUES (?, ?, ?, ?)').run('claude', 'haiku', ref, BASE)
    expect(orbitNativeRefs(db, 'claude').has(ref)).toBe(true)
    expect(orbitNativeRefs(db, 'codex').has(ref)).toBe(false)
    expect(queueTurnEndings(db, claude, record([turn(60), turn(61)]))).toBe(0)
    expect(queueTurnEndings(db, codex, record([turn(60), turn(61)]))).toBe(1)
  })

  it('preserves existing IDs, row order, and consumption status when upgrading the input index', () => {
    const schema = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'todo_inputs'").get()?.sql as string
    db.exec('DROP TABLE todo_inputs')
    db.exec(schema.replace('UNIQUE (provider, native_ref, turn_key)', 'UNIQUE (native_ref, turn_key)'))
    const insert = db.prepare(`INSERT INTO todo_inputs (rowid, id, provider, native_ref, turn_key, final_text, queued_at, consumed_at)
      VALUES (?, ?, 'claude', ?, ?, 'Placeholder answer', ?, ?)`)
    const ref = nextRef()
    insert.run(5, 'saved-input', ref, keyOf(turn(60)), BASE, BASE + 1)
    insert.run(9, 'pending-input', ref, keyOf(turn(61)), BASE, null)
    const old = inputs()
    reopen()
    expect(inputs()).toEqual(old)
    expect(db.prepare('SELECT rowid FROM todo_inputs ORDER BY rowid').all()).toEqual([{ rowid: 5 }, { rowid: 9 }])
    const target = trackedTarget(ref, 'codex')
    expect(queueTurnEndings(db, target, record([turn(60)]))).toBe(1)
    expect(inputs().map(row => row.provider)).toEqual(['claude', 'claude', 'codex'])
  })

  it('text is capped at the last 4,000 characters', () => {
    const target = trackedTarget()
    queueTurnEndings(db, target, record([turn(1)]))
    const long = `${'a'.repeat(5_000)}Placeholder ending`
    expect(queueTurnEndings(db, target, record([turn(1), turn(2, { assistantFinal: long })]))).toBe(1)
    const [row] = inputs()
    expect(row!.final_text).toHaveLength(4_000)
    expect(row!.final_text).toBe(long.slice(-4_000))
    // The key covers the whole answer, not the capped text.
    expect(row!.turn_key).toBe(turnKey(turn(2).endedAt!, long))
  })

  it('the app summary rides on the newest turn only', () => {
    const target = trackedTarget()
    queueTurnEndings(db, target, record([turn(1)]))
    expect(queueTurnEndings(db, target, record([turn(1), turn(2), turn(3)]), appState())).toBe(2)
    const [older, newest] = inputs()
    expect(older).toMatchObject({ final_text: 'Placeholder answer 2', app_summary: null, wrap_up: null })
    expect(newest).toMatchObject({ final_text: 'Placeholder answer 3', wrap_up: 'Placeholder wrap-up' })
    expect(JSON.parse(newest!.app_summary!)).toEqual({ category: 'completed', needsAction: null, detail: 'Placeholder detail', turnRef: null })
  })

  it('the app summary is not attached when the record has moved on to a newer turn', () => {
    const target = trackedTarget()
    queueTurnEndings(db, target, record([turn(1)]))
    const turns = [turn(1), turn(2), turn(3, { status: 'in_progress', assistantFinal: null, endedAt: null })]
    expect(queueTurnEndings(db, target, record(turns), appState())).toBe(1)
    expect(inputs()[0]).toMatchObject({ app_summary: null, wrap_up: null })
  })

  it('a re-read of the same history queues nothing new', () => {
    const target = trackedTarget()
    queueTurnEndings(db, target, record([turn(1)]))
    const h = record([turn(1), turn(2), turn(3)])
    expect(queueTurnEndings(db, target, h)).toBe(2)
    expect(queueTurnEndings(db, target, h)).toBe(0)
    // A record read with its older turns out of the window (the mark's turn gone) still queues nothing it queued before.
    expect(queueTurnEndings(db, target, record([turn(3)]))).toBe(0)
    // An older record landing late (it ends before the mark) queues nothing and leaves the mark.
    expect(queueTurnEndings(db, target, record([turn(1), turn(2)]))).toBe(0)
    expect(JSON.parse(sessionMark(target.id)!)).toEqual({ key: keyOf(turn(3)), endedAt: turn(3).endedAt })
    expect(inputs()).toHaveLength(2)
  })

  it('while Tasks is off nothing is queued but the mark advances, so turning it back on never backfills', () => {
    const target = trackedTarget()
    queueTurnEndings(db, target, record([turn(1)]))
    setSetting(db, FOR_YOU_MODE_KEY, 'off')
    expect(queueTurnEndings(db, target, record([turn(1), turn(2), turn(3)]))).toBe(0)
    expect(inputs()).toEqual([])
    expect(JSON.parse(sessionMark(target.id)!)).toEqual({ key: keyOf(turn(3)), endedAt: turn(3).endedAt })
    setSetting(db, FOR_YOU_MODE_KEY, 'edits')
    expect(queueTurnEndings(db, target, record([turn(1), turn(2), turn(3), turn(4)]))).toBe(1)
    expect(inputs().map((r) => r.final_text)).toEqual(['Placeholder answer 4'])
    // An unknown stored mode reads as the default (on).
    setSetting(db, FOR_YOU_MODE_KEY, 'something else')
    expect(queueTurnEndings(db, target, record([turn(1), turn(2), turn(3), turn(4), turn(5)]))).toBe(1)
  })

  it('a completed turn with no recorded end is not queued (its key would not hold)', () => {
    const target = trackedTarget()
    queueTurnEndings(db, target, record([turn(1)]))
    expect(queueTurnEndings(db, target, record([turn(1), turn(2, { endedAt: null })]))).toBe(0)
  })

  it('skips whole-second endings when intake was off during any part of the recorded second', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(BASE + 60_500)
      const target = trackedTarget(nextRef(), 'codex')
      const history = (...turns: ProviderHistoryTurn[]): ProviderHistory => ({ ...record(turns), precision: 's' })
      expect(queueTurnEndings(db, target, history(turn(60)))).toBe(1)

      vi.setSystemTime(BASE + 61_250)
      setSetting(db, FOR_YOU_MODE_KEY, 'off')
      vi.setSystemTime(BASE + 62_750)
      setSetting(db, FOR_YOU_MODE_KEY, 'suggests')
      vi.setSystemTime(BASE + 63_500)
      expect(queueTurnEndings(db, target, history(turn(60), turn(61), turn(62), turn(63)))).toBe(1)
      expect(inputs().map(row => row.turn_key)).toEqual([keyOf(turn(60)), keyOf(turn(63))])
    } finally {
      vi.useRealTimers()
    }
  })

  it('resumes an older database already set to off without admitting unseen history before re-enable', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(BASE + 61_500)
      const target = trackedTarget()
      publishObservedTurns(db, target, record([turn(61)]))
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(FOR_YOU_MODE_KEY, 'off')
      reopen()

      vi.setSystemTime(BASE + 63_000)
      setSetting(db, FOR_YOU_MODE_KEY, 'edits')
      publishObservedTurns(db, target, record([turn(61), turn(62), turn(63)]))
      claimTurns()
      expect(inputs().map(row => row.turn_key)).toEqual([keyOf(turn(61)), keyOf(turn(63))])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('observation', () => {
  const deps = (read: (provider: string, ref: string) => Promise<ProviderHistory | null>, appStates?: Map<'claude' | 'codex', Map<string, AppState>>) => ({
    readHistory: vi.fn(read),
    log: vi.fn(),
    ...(appStates ? { appStates } : {}),
  })

  it('observeTrackedSessions queues for sessions marked done too', async () => {
    const target = trackedTarget()
    expect(setMarkedDone(db, target.id, true)).toBe(true)
    let h = record([turn(1)])
    const states = new Map([['claude' as const, new Map([[target.nativeRef, appState()]])]])
    const d = deps(async () => h, states)
    await observeTrackedSessions(db, d)
    expect(inputs()).toEqual([])
    h = record([turn(1), turn(2)])
    await observeTrackedSessions(db, d)
    claimTurns()
    const rows = inputs()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      provider: 'claude',
      native_ref: target.nativeRef,
      turn_key: keyOf(turn(2)),
      session_title: 'Placeholder session',
      folder,
      final_text: 'Placeholder answer 2',
      wrap_up: 'Placeholder wrap-up',
    })
  })

  it('retains pending inputs across reopen after saving the listed signature and reads no unchanged records', async () => {
    const target = trackedTarget()
    const d = {
      ...deps(async () => record([turn(60), turn(61)]), new Map([['claude', new Map([[target.nativeRef, appState()]])]])),
      listed: new Set(['claude'] as const),
    }
    await observeTrackedSessions(db, d)
    expect(d.readHistory).toHaveBeenCalledTimes(1)
    const row = db.prepare('SELECT record_sig FROM external_sessions WHERE id = ?').get(target.id)
    expect(row?.record_sig).toBe(listedSignature(BASE))
    expect(inputs()).toEqual([])
    expect(deliveries()).toHaveLength(2)
    expect(deliveries().every(delivery => /^[a-f0-9]{64}$/.test(delivery.resultRef))).toBe(true)

    reopen()
    await observeTrackedSessions(db, d)
    expect(d.readHistory).toHaveBeenCalledTimes(1)
    const history = vi.fn()
    for (const delivery of deliveries()) await prepareTurn(db, delivery.resultRef, history)
    expect(history).not.toHaveBeenCalled()
    claimTurns()
    expect(inputs()).toEqual([
      expect.objectContaining({ final_text: 'Placeholder answer 60', app_summary: null }),
      expect.objectContaining({ final_text: 'Placeholder answer 61', wrap_up: 'Placeholder wrap-up' }),
    ])
  })

  it('skips delayed off-mode endings across reopen with one bounded read of the changed record', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(BASE + 61_500)
      const target = trackedTarget(nextRef(), 'codex')
      const first = turn(61, { turnId: 'first' })
      let history: ProviderHistory = { ...record([first]), lastActivityAt: first.endedAt, precision: 's' }
      const d = { ...deps(async () => history), listed: new Set(['codex'] as const) }
      await observeTrackedSessions(db, d)
      expect(d.readHistory.mock.calls).toEqual([['codex', target.nativeRef, undefined]])
      expect(deliveries()).toHaveLength(1)

      vi.setSystemTime(BASE + 63_000)
      setSetting(db, FOR_YOU_MODE_KEY, 'off')
      reopen()
      vi.setSystemTime(BASE + 64_000)
      setSetting(db, FOR_YOU_MODE_KEY, 'off')
      vi.setSystemTime(BASE + 65_000)
      setSetting(db, FOR_YOU_MODE_KEY, 'edits')
      vi.setSystemTime(BASE + 66_000)
      setSetting(db, FOR_YOU_MODE_KEY, 'off')
      vi.setSystemTime(BASE + 68_000)
      setSetting(db, FOR_YOU_MODE_KEY, 'suggests')
      vi.setSystemTime(BASE + 69_000)
      setSetting(db, FOR_YOU_MODE_KEY, 'edits')
      reopen()

      vi.setSystemTime(BASE + 70_000)
      await observeTrackedSessions(db, d)
      expect(d.readHistory).toHaveBeenCalledTimes(1)
      const last = turn(69, { turnId: 'last' })
      history = { ...history, lastActivityAt: last.endedAt, turns: [first, turn(62), turn(63), turn(64), turn(65), turn(66), turn(67), turn(68), last] }
      upsertExternalSession(db, { ...target, lastActivityAt: BASE + 69_000, startedAt: null, firstMessage: 'Placeholder ask' })
      await observeTrackedSessions(db, d)
      await observeTrackedSessions(db, d)
      expect(d.readHistory).toHaveBeenCalledTimes(2)
      expect(d.readHistory).toHaveBeenLastCalledWith('codex', target.nativeRef, 'first')
      expect(JSON.parse(sessionMark(target.id)!)).toEqual({ key: keyOf(last), endedAt: last.endedAt, turnId: 'last' })

      const readHistory = vi.fn()
      for (const delivery of deliveries()) await prepareTurn(db, delivery.resultRef, readHistory)
      expect(readHistory).not.toHaveBeenCalled()
      claimTurns()
      expect(inputs().map(row => row.turn_key)).toEqual([first, turn(62), turn(65), turn(68), last].map(keyOf))
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a record due when publishing its turn fails before the signature commits', async () => {
    const target = trackedTarget()
    eventBus(db)
    db.exec(`CREATE TRIGGER fail_completion_publish BEFORE INSERT ON local_events
      BEGIN SELECT RAISE(ABORT, 'synthetic publication failure'); END`)
    const d = { ...deps(async () => record([turn(60)])), listed: new Set(['claude'] as const) }
    expect(await observeTrackedSessions(db, d)).toBe(false)
    expect(db.prepare('SELECT record_sig FROM external_sessions WHERE id = ?').get(target.id)?.record_sig).toBeNull()
    expect(sessionMark(target.id)).toBeNull()
    expect(deliveries()).toEqual([])
    expect(db.prepare('SELECT count(*) AS n FROM task_turn_results').get()?.n).toBe(0)
    db.exec('DROP TRIGGER fail_completion_publish')
    expect(await observeTrackedSessions(db, d)).toBe(true)
    expect(d.readHistory).toHaveBeenCalledTimes(2)
    claimTurns()
    expect(inputs()).toHaveLength(1)
  })

  it("a queue failure is logged and the board's observation still records the session", async () => {
    const target = trackedTarget()
    db.prepare('UPDATE external_sessions SET followups_through = ? WHERE id = ?').run('not json', target.id)
    const write = BASE + 5_000
    const d = deps(async () => ({ ...record([turn(1, { status: 'in_progress', assistantFinal: null, endedAt: null })]), lastActivityAt: iso(write) }))
    expect(await observeTrackedSessions(db, d)).toBe(true)
    const row = db.prepare('SELECT last_turn, record_activity_at FROM external_sessions WHERE id = ?').get(target.id) as { last_turn: string; record_activity_at: number }
    expect(row).toEqual({ last_turn: 'in_progress', record_activity_at: write })
    expect(d.log).toHaveBeenCalledWith(target.id, expect.stringContaining('Tasks failed'))
  })

  it('a tracked session with no title is queued under its first message', async () => {
    const nativeRef = nextRef()
    upsertExternalSession(db, { provider: 'claude', nativeRef, folder, title: null, firstMessage: 'Placeholder ask', lastActivityAt: BASE, startedAt: null })
    let h = record([turn(1)])
    const d = deps(async () => h)
    await observeTrackedSessions(db, d)
    h = record([turn(1), turn(2)])
    await observeTrackedSessions(db, d)
    claimTurns()
    expect(inputs()[0]).toMatchObject({ session_title: 'Placeholder ask' })
  })

  it("a watcher scan queues with the app's summary of the session it read", async () => {
    const nativeRef = nextRef()
    let activity = Date.now() - 60_000
    let h = record([turn(1)])
    const session = (): OutsideSession => ({
      provider: 'claude', nativeRef, folder: '/placeholder/work', title: 'Placeholder session', firstMessage: 'Placeholder ask', lastActivityAt: activity, startedAt: null,
    })
    const source = fakeSource('claude', {
      list: async () => [session()],
      appState: async () => new Map([[nativeRef, appState()]]),
      readHistory: async () => h,
    })
    const w = new SessionWatcher(db, { sources: [source], housekeeper: () => null, onChange: () => {}, log: () => {} })
    await w.scan()
    expect(inputs()).toEqual([])
    h = record([turn(1), turn(2)])
    activity += 1_000
    await w.scan()
    w.dispose()
    claimTurns()
    expect(inputs()).toEqual([expect.objectContaining({ native_ref: nativeRef, final_text: 'Placeholder answer 2', wrap_up: 'Placeholder wrap-up' })])
    expect(JSON.parse(inputs()[0]!.app_summary!)).toMatchObject({ category: 'completed', detail: 'Placeholder detail' })
  })

  it('carries an outside mark across filing without backfilling turns observed while off', async () => {
    const target = trackedTarget()
    setSetting(db, FOR_YOU_MODE_KEY, 'off')
    await observeTrackedSessions(db, deps(async () => record([turn(60), turn(61)])))
    const run = createRun(db, {
      instruction: 'Placeholder filed run', provider: 'claude', model: 'unknown', effort: null, permissionProfile: 'auto', folder,
    })
    db.prepare('UPDATE runs SET native_ref = ? WHERE id = ?').run(target.nativeRef, run.id)
    expect(markFiled(db, target.id, run.id)).toBe(true)
    setSetting(db, FOR_YOU_MODE_KEY, 'edits')
    await observeFiledRuns(db, deps(async () => record([turn(60), turn(61), turn(62)])))
    claimTurns()
    expect(inputs()).toEqual([expect.objectContaining({ final_text: 'Placeholder answer 62' })])
  })

  it('observeFiledRuns queues a filed run', async () => {
    const nativeRef = nextRef()
    const { id } = upsertExternalSession(db, { provider: 'claude', nativeRef, folder, title: null, firstMessage: 'x', lastActivityAt: BASE, startedAt: null })
    const run = createRun(db, {
      instruction: 'Placeholder filed run', provider: 'claude', model: 'unknown', effort: null, permissionProfile: 'auto', folder,
    })
    db.prepare('UPDATE runs SET native_ref = ? WHERE id = ?').run(nativeRef, run.id)
    markFiled(db, id, run.id)
    setObservedRecord(db, run.id, { lastTurn: 'completed', recordActivityAt: null, importedThrough: null, jobsText: null })
    let h = record([turn(1)])
    const d = deps(async () => h)
    await observeFiledRuns(db, d)
    expect(inputs()).toEqual([])
    h = record([turn(1), turn(2)])
    await observeFiledRuns(db, d)
    claimTurns()
    expect(inputs()).toEqual([
      expect.objectContaining({ native_ref: nativeRef, session_title: 'Placeholder filed run', folder, final_text: 'Placeholder answer 2' }),
    ])
  })
})

describe('Orbit runs', () => {
  const newRun = (nativeRef: string | null): Run => {
    const run = createRun(db, {
      instruction: 'Placeholder run', provider: 'claude', model: 'unknown', effort: null, permissionProfile: 'auto', folder,
    })
    if (nativeRef) db.prepare('UPDATE runs SET native_ref = ? WHERE id = ?').run(nativeRef, run.id)
    return getRun(db, run.id)!
  }

  it('uses the previous Codex turn as a read boundary and distinguishes same-second turns', async () => {
    const run = { ...newRun(nextRef()), provider: 'codex' as const }
    const first = turn(61, { turnId: 'first' })
    const second = turn(61, { turnId: 'second', assistantFinal: 'Second answer' })
    const history = vi.fn().mockResolvedValue(record([first, second]))
    markNewRun(db, run)
    transaction(db, () => publishRunTurn(db, run, 1, { turnId: 'first', completedAt: first.endedAt! }))
    const prior = deliveries()[0]!
    await prepareTurn(db, prior.resultRef, history)
    await prepareTurn(db, prior.resultRef, history)
    expect(history).toHaveBeenCalledTimes(1)
    expect(history).toHaveBeenLastCalledWith('codex', run.nativeRef)
    claimTurns()
    expect(inputs()).toHaveLength(1)
    transaction(db, () => publishRunTurn(db, run, 2, { turnId: 'second', completedAt: second.endedAt! }))
    await prepareTurn(db, deliveries()[0]!.resultRef, history)
    expect(history).toHaveBeenCalledTimes(2)
    expect(history).toHaveBeenLastCalledWith('codex', run.nativeRef, 'first')
    claimTurns()
    expect(inputs()).toHaveLength(2)
  })

  it('recovers the live provider read after reopen and rolls back a failed claim', async () => {
    const { sup, claude } = fakeSupervisor()
    const run = await sup.startRun('claude', msg('Placeholder ask'), { folder })
    const endedAt = new Date().toISOString()
    claude.emit(run.id, { type: 'message', role: 'assistant', text: 'Placeholder answer 61', final: true })
    claude.emit(run.id, { type: 'turn.completed', completedAt: endedAt })
    claude.emit(run.id, { type: 'turn.completed' })
    expect(getRun(db, run.id)?.status).toBe('idle')
    expect(deliveries()).toHaveLength(1)
    expect(inputs()).toEqual([])
    expect(claude.callsOf('readHistory')).toHaveLength(0)

    reopen()
    const delivery = deliveries()[0]!
    expect(() => claimTurns()).toThrow('has not been prepared')
    expect(deliveries()).toHaveLength(1)
    const history = vi.fn().mockRejectedValueOnce(new Error('Placeholder unreadable'))
      .mockResolvedValueOnce(record([turn(60)]))
      .mockResolvedValue(record([turn(61, { endedAt })]))
    await expect(prepareTurn(db, delivery.resultRef, history)).rejects.toThrow('Placeholder unreadable')
    await expect(prepareTurn(db, delivery.resultRef, history)).rejects.toThrow('answer has not landed')
    expect(deliveries()).toHaveLength(1)
    await prepareTurn(db, delivery.resultRef, history)
    expect(history).toHaveBeenCalledTimes(3)
    expect(history).toHaveBeenLastCalledWith('claude', run.nativeRef)
    expect(() => consume(db, delivery, 'tasks', (db, ref) => {
      consumeTurn(db, ref)
      throw new Error('Synthetic interruption')
    })).toThrow('Synthetic interruption')
    expect(inputs()).toEqual([])
    reopen()
    claimTurns()
    expect(inputs()).toEqual([expect.objectContaining({ native_ref: run.nativeRef, final_text: 'Placeholder answer 61' })])
    expect(deliveries()).toEqual([])
    expect(db.prepare('SELECT count(*) AS n FROM task_turn_results').get()?.n).toBe(0)
  })

  it('reuses the history already read to reconcile a confirmed completion on restart', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(BASE + 60_500)
      const run = await fakeSupervisor().sup.startRun('claude', msg('Placeholder ask'), { folder })
      reopen()
      vi.setSystemTime(BASE + 62_000)
      const { sup, claude } = fakeSupervisor()
      claude.history.set(run.nativeRef!, record([turn(61, { userText: 'Placeholder ask' })]))
      await sup.reconcileAfterRestart()
      expect(getRun(db, run.id)?.status).toBe('idle')
      expect(claude.callsOf('readHistory')).toHaveLength(1)
      expect(deliveries()).toHaveLength(1)
      const readHistory = vi.fn()
      await prepareTurn(db, deliveries()[0]!.resultRef, readHistory)
      expect(readHistory).not.toHaveBeenCalled()
      claimTurns()
      expect(inputs()).toEqual([expect.objectContaining({ native_ref: run.nativeRef, final_text: 'Placeholder answer 61' })])
    } finally {
      vi.useRealTimers()
    }
  })

  it('rolls the run status and completion event back together with publication', async () => {
    const { sup, claude } = fakeSupervisor()
    const run = await sup.startRun('claude', msg('Placeholder ask'), { folder })
    claude.emit(run.id, { type: 'message', role: 'assistant', text: 'Placeholder answer', final: true })
    expect(() => transaction(db, () => {
      claude.emit(run.id, { type: 'turn.completed' })
      expect(deliveries()).toHaveLength(1)
      throw new Error('Synthetic interruption')
    })).toThrow('Synthetic interruption')
    expect(deliveries()).toEqual([])
    expect(getRun(db, run.id)?.status).toBe('running')
    expect(db.prepare("SELECT 1 FROM events WHERE run_id = ? AND type = 'turn.completed'").get(run.id)).toBeUndefined()
    claude.emit(run.id, { type: 'turn.completed' })
    expect(deliveries()).toHaveLength(1)
    expect(getRun(db, run.id)?.hasOutput).toBe(true)
  })

  it('while Tasks is off, a run publishes nothing and the next record read skips its turns', async () => {
    const run = newRun(nextRef())
    const readHistory = vi.fn(async () => record([turn(61), turn(62), turn(63)]))
    markNewRun(db, run)
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(BASE + 61_500)
      setSetting(db, FOR_YOU_MODE_KEY, 'off')
      transaction(db, () => publishRunTurn(db, run, 1, {}))
      expect(deliveries()).toEqual([])
      expect(readHistory).not.toHaveBeenCalled()
      setSetting(db, FOR_YOU_MODE_KEY, 'edits')
      vi.setSystemTime(BASE + 62_500)
      transaction(db, () => publishRunTurn(db, run, 2, {}))
      await prepareTurn(db, deliveries()[0]!.resultRef, readHistory)
      claimTurns()
      expect(readHistory).toHaveBeenCalledTimes(1)
      expect(inputs()).toEqual([expect.objectContaining({ final_text: 'Placeholder answer 62' })])
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['ms', 's'] as const)('can resolve a delayed eligible turn after the off-mode mark moves past it (%s)', async (precision) => {
    const run = newRun(nextRef())
    markNewRun(db, run)
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(BASE + 61_500)
      transaction(db, () => publishRunTurn(db, run, 1, {}))
      vi.setSystemTime(BASE + 61_750)
      setSetting(db, FOR_YOU_MODE_KEY, 'off')
      vi.setSystemTime(BASE + 62_500)
      transaction(db, () => publishRunTurn(db, run, 2, {}))
      const readHistory = vi.fn(async () => ({ ...record([turn(61), turn(62), turn(63)]), precision }))
      await prepareTurn(db, deliveries()[0]!.resultRef, readHistory)
      claimTurns()
      expect(inputs()).toEqual([expect.objectContaining({ final_text: 'Placeholder answer 61' })])
      expect(db.prepare('SELECT followups_through AS mark FROM runs WHERE id = ?').get(run.id)?.mark)
        .toBe(JSON.stringify({ key: null, endedAt: iso(BASE + 62_500) }))
      expect(readHistory).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('skips a live turn that finished while off when its receipt first arrives after resume', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(BASE + 61_000)
      const { sup, claude } = fakeSupervisor()
      const run = await sup.startRun('claude', msg('Placeholder ask'), { folder })

      vi.setSystemTime(BASE + 61_250)
      setSetting(db, FOR_YOU_MODE_KEY, 'off')
      const finished = turn(61, { endedAt: iso(BASE + 61_500) })
      vi.setSystemTime(BASE + 61_750)
      setSetting(db, FOR_YOU_MODE_KEY, 'edits')
      vi.setSystemTime(BASE + 61_900)
      claude.emit(run.id, { type: 'message', role: 'assistant', text: finished.assistantFinal!, final: true })
      claude.emit(run.id, { type: 'turn.completed', completedAt: finished.endedAt! })
      expect(getRun(db, run.id)?.status).toBe('idle')
      expect(claude.callsOf('readHistory')).toHaveLength(0)

      reopen()
      const receipt = deliveries()[0]!
      const readHistory = vi.fn(async () => record([finished]))
      await prepareTurn(db, receipt.resultRef, readHistory)
      await prepareTurn(db, receipt.resultRef, readHistory)
      expect(readHistory.mock.calls).toEqual([['claude', run.nativeRef]])
      claimTurns()
      expect(inputs()).toEqual([])
      expect(deliveries()).toEqual([])
      expect(db.prepare('SELECT followups_through AS mark FROM runs WHERE id = ?').get(run.id)?.mark)
        .toBe(JSON.stringify({ key: keyOf(finished), endedAt: finished.endedAt }))
    } finally {
      vi.useRealTimers()
    }
  })

  it('filters whole-second history from a live receipt without a completion timestamp at the saved turn boundary', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(BASE + 60_500)
      const run = { ...newRun(nextRef()), provider: 'codex' as const }
      markNewRun(db, run)
      const target: QueueTarget = { kind: 'run', id: run.id, provider: run.provider, nativeRef: run.nativeRef!, title: run.title, folder }
      const first = turn(60, { turnId: 'first' })
      publishObservedTurns(db, target, { ...record([first]), precision: 's' })

      vi.setSystemTime(BASE + 61_250)
      setSetting(db, FOR_YOU_MODE_KEY, 'off')
      vi.setSystemTime(BASE + 62_750)
      setSetting(db, FOR_YOU_MODE_KEY, 'suggests')
      vi.setSystemTime(BASE + 63_500)
      const last = turn(63, { turnId: 'last' })
      transaction(db, () => publishRunTurn(db, run, 1, { turnId: 'last' }))
      const readHistory = vi.fn(async (): Promise<ProviderHistory> => ({ ...record([first, turn(61), turn(62), last]), precision: 's' }))
      for (const delivery of deliveries()) await prepareTurn(db, delivery.resultRef, readHistory)
      expect(readHistory.mock.calls).toEqual([['codex', run.nativeRef, 'first']])
      claimTurns()
      expect(inputs().map(row => row.turn_key)).toEqual([keyOf(first), keyOf(last)])
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not publish failed, interrupted or unbound turns', async () => {
    const { sup, claude } = fakeSupervisor()
    const interrupted = await sup.startRun('claude', msg('Placeholder ask'), { folder })
    claude.emit(interrupted.id, { type: 'message', role: 'assistant', text: 'Interrupted', final: true })
    claude.emit(interrupted.id, { type: 'turn.completed', interrupted: true })
    const failed = await sup.startRun('claude', msg('Placeholder ask'), { folder })
    claude.emit(failed.id, { type: 'run.failed', message: 'Placeholder failure' })
    transaction(db, () => publishRunTurn(db, newRun(null), 1, {}))
    expect(deliveries()).toEqual([])
  })

  it.each(['dot', 'copilot'] as const)('does not publish or mark %s turns', (provider) => {
    const run = { ...newRun(nextRef()), provider }
    markNewRun(db, run)
    transaction(db, () => publishRunTurn(db, run, 1, {}))
    expect(queueTurnEndings(db, { kind: 'run', id: run.id, provider, nativeRef: run.nativeRef!, title: run.title, folder }, record([turn(63)]))).toBe(0)
    expect(deliveries()).toEqual([])
    expect(db.prepare('SELECT followups_through AS m FROM runs WHERE id = ?').get(run.id)).toEqual({ m: null })
  })

  it('combineHooks calls each hook in order, and one that throws does not stop the rest', () => {
    const calls: string[] = []
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const a: RunHooks = { onTurnCompleted: (run, upto) => void calls.push(`a ${run.id} ${upto}`), onRunStarted: () => { throw new Error('boom') } }
    const b: RunHooks = { onTurnCompleted: (run, upto) => void calls.push(`b ${run.id} ${upto}`), onRunStarted: (run) => void calls.push(`b started ${run.id}`) }
    const combined = combineHooks(a, b)
    const run = newRun(null)
    combined.onTurnCompleted!(run, 7)
    combined.onRunStarted!(run)
    combined.onTurnEnded!(run, 7)
    expect(calls).toEqual([`a ${run.id} 7`, `b ${run.id} 7`, `b started ${run.id}`])
    expect(error).toHaveBeenCalledTimes(1)
    error.mockRestore()
  })

  it('combineHooks forwards onCardMoved to each hook in order, past one that throws', () => {
    const calls: string[] = []
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const a: RunHooks = { onCardMoved: (run) => { calls.push(`a ${run.id}`); throw new Error('boom') } }
    const b: RunHooks = {}
    const c: RunHooks = { onCardMoved: (run) => void calls.push(`c ${run.id}`) }
    const run = newRun(null)
    combineHooks(a, b, c).onCardMoved!(run)
    expect(calls).toEqual([`a ${run.id}`, `c ${run.id}`])
    expect(error).toHaveBeenCalledWith(expect.stringContaining(`onCardMoved hook failed for run ${run.id}: boom`))
    error.mockRestore()
  })
})
