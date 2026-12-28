// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { setBackgroundAccess } from '../../../src/main/backgroundAccess'
import { eventBus } from '../../../src/main/automation/dispatch'
import { approveNight, bindNightRun, drainNight, initializeNight, nextNightDeadline, nightCurrent, nightSource } from '../../../src/main/automation/night'
import { folderIdentity } from '../../../src/main/automation/sources'
import { openDb, transaction } from '../../../src/main/store/db'
import { setSetting } from '../../../src/main/store/settings'
import { addItem, createRun, finishSettledRuns, setPhase, stopRun } from '../../../src/main/store/shifts'
import { SCHEDULE_KEY } from '../../../src/shared/schedule'
import { NIGHT_GROUP_ID, SHIFT_SETTINGS_KEY } from '../../../src/shared/shifts'

const topic = 'shift.night.completed'
const starts = Date.parse('2030-03-09T07:30:00Z')
const nextStarts = Date.parse('2030-03-10T07:00:00Z')
const cutoff = Date.parse('2030-03-09T14:00:00Z')
const nextCutoff = Date.parse('2030-03-10T13:00:00Z')
const work = { days: [0, 1, 2, 3, 4, 5, 6], start: '09:00', end: '17:00', timeZone: 'America/New_York' }
const shift = { nightDays: [0, 6], nightTime: '02:30' }

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-night-')))
  const project = join(root, 'orchard')
  const other = join(root, 'brook')
  mkdirSync(project)
  mkdirSync(other)
  let now = starts - 1
  const open = () => {
    const db = openDb(join(root, 'orbit.sqlite'))
    const bus = eventBus(db, () => now)
    initializeNight(db)
    db.exec('CREATE TABLE IF NOT EXISTS misses (sub TEXT NOT NULL)')
    return { db, bus }
  }
  let { db, bus } = open()
  setSetting(db, SCHEDULE_KEY, JSON.stringify(work))
  setSetting(db, SHIFT_SETTINGS_KEY, JSON.stringify(shift))
  onTestFinished(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })
  function approve(folder = project, bell = false, at = starts - 1, review = nightSource(db).sourceVersion) {
    const edge = { id: randomUUID(), scope: folderIdentity(folder)!, topic, source: 'night:schedule', target: (bell ? 'bell:' : '') + randomUUID() }
    transaction(db, () => {
      bus.subscribe(edge)
      approveNight(db, edge.id, review, at, folder)
    })
    return edge
  }
  function start(slot: number | null, when: number, limit: number, folders = [project]) {
    now = when
    for (const folder of folders) addItem(db, {
      folder, task: 'Check the sample', model: null, effort: null, check: '', groupId: NIGHT_GROUP_ID, sourceRunId: null,
    })
    return transaction(db, () => {
      const run = createRun(db, NIGHT_GROUP_ID, limit, when)
      if (slot !== null) bindNightRun(db, run, slot, limit, when)
      return run
    })
  }
  return {
    get db() { return db },
    get bus() { return bus },
    project, other, approve, start,
    restart() { db.close(); ({ db, bus } = open()) },
    finish(run: ReturnType<typeof start>, at: number, phase: 'done' | 'needs_you' = 'done') {
      now = at
      for (const item of run.items) setPhase(db, item.id, ['waiting'], phase, null)
      finishSettledRuns(db, at)
    },
    miss(sub: string) { db.prepare('INSERT INTO misses VALUES (?)').run(sub) },
    misses() { return db.prepare('SELECT sub FROM misses ORDER BY rowid').all().map(row => row.sub) },
  }
}

it('publishes only successful scheduled runs to approvals strictly before their own slots', () => {
  const fx = setup()
  const agent = fx.approve()
  const bell = fx.approve(fx.project, true)
  const other = fx.approve(fx.other)
  const manual = fx.start(null, starts, cutoff)
  const exact = { id: randomUUID(), scope: agent.scope, topic: 'shift.completed', source: 'shift:' + manual.id, target: 'bell:' + randomUUID() }
  fx.bus.subscribe(exact)
  fx.finish(manual, starts)
  expect(fx.bus.pending().map(row => row.sub)).toEqual([exact.id])

  const sameInstant = fx.approve(fx.project, true, starts)
  const first = fx.start(starts, starts + 1, cutoff, [fx.project, fx.project])
  const [one, two] = first.items
  setPhase(fx.db, one!.id, ['waiting'], 'done', null)
  expect(finishSettledRuns(fx.db, starts + 1)).toEqual([])
  expect(fx.bus.pending().map(row => row.sub)).toEqual([exact.id])
  setPhase(fx.db, two!.id, ['waiting'], 'done', null)
  expect(finishSettledRuns(fx.db, starts + 1)).toEqual([first.id])
  expect(finishSettledRuns(fx.db, starts + 1)).toEqual([])
  expect(fx.bus.pending().filter(row => row.topic === topic).map(row => row.sub).sort()).toEqual([agent.id, bell.id].sort())

  fx.restart()
  const second = fx.start(nextStarts, nextStarts, nextCutoff)
  fx.finish(second, nextCutoff - 1)
  expect(fx.bus.pending().filter(row => row.topic === topic && row.resultRef === 'shift:' + second.id).map(row => row.sub).sort())
    .toEqual([agent.id, bell.id, sameInstant.id].sort())
  drainNight(fx.db, nextCutoff, fx.miss)
  expect(fx.misses()).toEqual([other.id, other.id])
})

it('binds a scheduled slot without disk access and verifies the approved directory when work finishes', () => {
  const fx = setup()
  const edge = fx.approve()
  const held = vi.fn(() => false)
  setBackgroundAccess(held)
  const run = (() => {
    try { return fx.start(starts, starts, cutoff) }
    finally { setBackgroundAccess(() => true, () => true) }
  })()
  expect(held).not.toHaveBeenCalled()
  fx.finish(run, starts + 1)
  expect(fx.bus.pending()).toMatchObject([{ sub: edge.id, resultRef: 'shift:' + run.id }])
  drainNight(fx.db, cutoff, fx.miss)
  expect(fx.misses()).toEqual([])
})

it('suppresses mixed, stopped and replaced-directory runs and records incomplete ones as misses', () => {
  const fx = setup()
  const first = fx.approve()
  const other = fx.approve(fx.other)
  const mixed = fx.start(starts, starts, cutoff, [fx.project, fx.other])
  fx.finish(mixed, starts + 1)
  const stopped = fx.start(nextStarts, nextStarts, nextCutoff)
  expect(stopRun(fx.db, stopped.id, nextStarts + 1)).toBe(true)
  drainNight(fx.db, nextCutoff, fx.miss)
  expect(fx.misses()).toEqual([other.id])

  const third = Date.parse('2030-03-16T06:30:00Z')
  const thirdCutoff = Date.parse('2030-03-16T13:00:00Z')
  const fourth = Date.parse('2030-03-17T06:30:00Z')
  const fourthCutoff = Date.parse('2030-03-17T13:00:00Z')
  const replacedDirectory = fx.start(third, third, thirdCutoff)
  renameSync(fx.project, fx.project + '-old')
  mkdirSync(fx.project)
  fx.finish(replacedDirectory, third + 1)
  const incomplete = fx.start(fourth, fourth, fourthCutoff, [fx.other])
  fx.finish(incomplete, fourth + 1, 'needs_you')
  const miss = vi.fn()
  drainNight(fx.db, fourthCutoff, miss)
  expect(miss.mock.calls).toEqual([[other.id], ...[first.id, other.id].sort().map(id => [id])])
  expect(fx.bus.pending()).toEqual([])
})

it('keeps a fresh Night shift approval when an older grant refers to a replaced directory', () => {
  const fx = setup()
  fx.approve()
  renameSync(fx.project, fx.project + '-old')
  mkdirSync(fx.project)
  const fresh = fx.approve()
  fx.finish(fx.start(starts, starts, cutoff), starts + 1)
  expect(fx.bus.pending().map(row => row.sub)).toEqual([fresh.id])
  drainNight(fx.db, cutoff, fx.miss)
  expect(fx.misses()).toEqual([])
})

it('commits a missed notice once across restart, sleep, deadline equality and clock rollback', () => {
  const fx = setup()
  const edge = fx.approve()
  const run = fx.start(starts, starts + 1, cutoff)
  fx.finish(run, cutoff)
  // Completing the same run after a backwards clock change cannot reverse an observed miss.
  fx.db.prepare('UPDATE shift_runs SET finished_at = NULL WHERE id = ?').run(run.id)
  finishSettledRuns(fx.db, cutoff - 1)
  expect(fx.bus.pending()).toEqual([])
  expect(() => drainNight(fx.db, nextCutoff, sub => {
    fx.miss(sub)
    throw new Error('interrupt before commit')
  })).toThrow('interrupt before commit')
  fx.restart()
  expect(nextNightDeadline(fx.db)).toBe(cutoff)
  expect(fx.misses()).toEqual([])
  drainNight(fx.db, nextCutoff, fx.miss)
  fx.restart()
  drainNight(fx.db, cutoff - 1, fx.miss)
  drainNight(fx.db, nextCutoff, fx.miss)
  expect(fx.misses()).toEqual([edge.id, edge.id])
  expect(fx.bus.pending()).toEqual([])
})

it('retires grants on revocation or timing edits and keeps unrelated setting edits eligible', () => {
  const fx = setup()
  const first = fx.approve()
  const oldSource = nightSource(fx.db)
  expect(oldSource.sourceLabel).toMatch(/Sat at 02:30 \(America\/New_York\).*strictly future.*one local missed notice/)
  const oldRun = fx.start(starts, starts, cutoff)
  fx.bus.unsubscribe(first.id)
  expect(nextNightDeadline(fx.db)).toBeNull()
  const replacement = fx.approve(fx.project, false, starts + 1)
  fx.finish(oldRun, starts + 2)
  expect(fx.bus.pending()).toEqual([])
  expect(nightCurrent(fx.db, first.id)).toBe(false)
  expect(nightCurrent(fx.db, replacement.id)).toBe(true)

  setSetting(fx.db, SHIFT_SETTINGS_KEY, JSON.stringify({ ...shift, keepAwake: false }))
  setSetting(fx.db, SCHEDULE_KEY, JSON.stringify({ ...work, end: '16:00' }))
  expect(nightSource(fx.db).sourceVersion).toBe(oldSource.sourceVersion)

  const nextRun = fx.start(nextStarts, nextStarts, nextCutoff)
  fx.finish(nextRun, nextStarts + 1)
  expect(fx.bus.pending().map(row => row.sub)).toEqual([replacement.id])
  setSetting(fx.db, SCHEDULE_KEY, JSON.stringify({ ...work, timeZone: 'UTC' }))
  setSetting(fx.db, SCHEDULE_KEY, JSON.stringify(work))
  fx.restart()
  expect(nextNightDeadline(fx.db)).toBeNull()
  expect(nightCurrent(fx.db, replacement.id)).toBe(false)
  expect(() => fx.approve(fx.project, true, starts, oldSource.sourceVersion)).toThrow(/schedule changed/)
  expect(fx.bus.subscriptions()).toEqual([])
  expect(fx.bus.history(replacement.target)).toMatchObject([{ state: 'failed', reason: 'unsubscribed' }])
  expect(fx.bus.pending()).toEqual([])
  transaction(fx.db, () => {
    fx.bus.subscribe(replacement)
    approveNight(fx.db, replacement.id, nightSource(fx.db).sourceVersion, nextCutoff, fx.project)
  })
  expect(fx.bus.subscriptions()).toEqual([replacement])
  setSetting(fx.db, SHIFT_SETTINGS_KEY, JSON.stringify({ ...shift, nightDays: [] }))
  expect(() => nightSource(fx.db)).toThrow(/Enable scheduled Night shift/)
})

it('Bounds overdue Night shift recovery to indexed due slots', () => {
  const fx = setup()
  const due = fx.approve()
  const later = fx.approve(fx.other, true, Date.parse('2031-04-01T00:00:00Z'))
  const now = Date.parse('2031-03-01T14:00:00Z')
  const prepare = vi.spyOn(fx.db, 'prepare')
  const miss = vi.fn()
  const laterStart = fx.db.prepare('SELECT starts FROM night_grants WHERE sub = ?').get(later.id)
  drainNight(fx.db, now, miss)
  expect(miss.mock.calls).toEqual(Array.from({ length: 32 }, () => [due.id]))
  expect(nextNightDeadline(fx.db)).toBeLessThan(now)
  const dueLookup = prepare.mock.calls.find(([sql]) => sql.includes('WHERE deadline <= ?'))![0]
  expect(fx.db.prepare('EXPLAIN QUERY PLAN ' + dueLookup).all(now).map(row => row.detail))
    .toEqual([expect.stringMatching(/SEARCH .* USING INDEX night_deadlines \(deadline</)])
  while (nextNightDeadline(fx.db)! <= now) {
    drainNight(fx.db, now, miss)
    expect(miss.mock.calls.length).toBeLessThan(110)
  }
  expect(miss).toHaveBeenCalledTimes(103)
  expect(fx.db.prepare('SELECT starts FROM night_grants WHERE sub = ?').get(later.id)).toEqual(laterStart)
  drainNight(fx.db, now, miss)
  expect(miss.mock.calls.every(([sub]) => sub === due.id)).toBe(true)
})
