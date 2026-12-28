// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createEventBus } from '../../../packages/events'
import { afterCommit, transaction } from '../../../src/main/store/sqlite'
import { recurringWindow } from './recurringWindow'

const revision = { project: 'orchard', revision: 'night-v1' }
const night = { nightDays: [0, 6], nightTime: '02:30' }
const work = { days: [0, 1, 2, 3, 4, 5, 6], start: '09:00', end: '17:00', timeZone: 'America/New_York' }
const approvedAt = Date.parse('2030-03-08T12:00:00Z')
const inProject = [revision.project]

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-recurring-window-'))
  const file = join(dir, 'contract.sqlite')
  let contract = recurringWindow(file)
  onTestFinished(() => {
    contract.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    get contract() { return contract },
    restart() {
      contract.db.close()
      contract = recurringWindow(file)
      return contract
    },
  }
}

it('keeps exact run subscriptions separate and admits one trigger for each of two future slots', () => {
  const fixtureDb = fixture()
  const { contract } = fixtureDb
  const bus = createEventBus({ db: contract.db, transaction, afterCommit, wake: () => {}, now: () => approvedAt })
  const exact = {
    id: 'exact', scope: revision.project, source: 'shift:exact-run', topic: 'shift.completed', target: 'bell:fixture',
  }
  bus.subscribe(exact)
  const publish = (runId: string) => {
    const source = 'shift:' + runId
    bus.publish({ id: source, scope: revision.project, topic: exact.topic, source, resultRef: source })
  }

  publish('exact-run')
  expect(contract.windows(revision)).toEqual([])
  contract.grant(revision, night, work, approvedAt)
  const slots = contract.windows(revision)
  expect(slots).toHaveLength(2)
  const runs = slots.map(slot => {
    expect(contract.startScheduled(slot, inProject, slot.starts - 1)).toBeUndefined()
    expect(contract.settle(slot, 'exact-run', inProject, 'success', slot.starts)).toBe(0)
    const runId = contract.startScheduled(slot, inProject, slot.starts)!
    expect(runId).toBeDefined()
    expect(runId).not.toBe('exact-run')
    expect(contract.startScheduled(slot, inProject, slot.starts)).toBeUndefined()
    expect(contract.settle(slot, 'exact-run', inProject, 'success', slot.starts)).toBe(0)
    expect(contract.settle({ ...slot, project: 'brook' }, runId, ['brook'], 'success', slot.starts)).toBe(0)
    expect(contract.settle(slot, runId, inProject, 'success', slot.starts)).toBe(1)
    expect(contract.settle(slot, runId, inProject, 'success', slot.starts)).toBe(0)
    publish(runId)
    return runId
  })
  expect(new Set(runs).size).toBe(2)
  expect(bus.pending().map(({ sub, source }) => [sub, source])).toEqual([['exact', 'shift:exact-run']])
  const resumed = fixtureDb.restart()
  for (const [i, slot] of slots.entries()) {
    expect(resumed.settle(slot, runs[i], inProject, 'success', slot.starts)).toBe(0)
  }
  expect(resumed.wake(slots[1].deadline)).toBe(0)
  expect(resumed.windows(revision).map(({ outcome, runId }) => [outcome, runId])).toEqual([
    ['triggered', runs[0]], ['triggered', runs[1]],
  ])
})

it('never lets a manual run in the same project satisfy a scheduled slot', () => {
  const { contract, restart } = fixture()
  contract.grant(revision, night, work, approvedAt)
  const [slot] = contract.windows(revision)
  expect(contract.settle(slot, 'manual', inProject, 'success', slot.starts)).toBe(0)
  const resumed = restart()
  expect(resumed.windows(revision)[0]).toMatchObject({ runId: null, outcome: 'pending' })
  expect(resumed.wake(slot.deadline)).toBe(1)
  expect(resumed.windows(revision)[0]).toMatchObject({ runId: null, outcome: 'missed' })
})

it('freezes the spring-forward slots and records one local miss per slot after sleep, restart and clock rollback', () => {
  const fixtureDb = fixture()
  fixtureDb.contract.grant(revision, night, work, approvedAt)
  const [first, second] = fixtureDb.contract.windows(revision)
  expect([first, second].map(({ starts, deadline }) =>
    [new Date(starts).toISOString(), new Date(deadline).toISOString()])).toEqual([
    ['2030-03-09T07:30:00.000Z', '2030-03-09T14:00:00.000Z'],
    ['2030-03-10T07:00:00.000Z', '2030-03-10T13:00:00.000Z'],
  ])
  const beforeSleep = fixtureDb.contract.startScheduled(first, inProject, first.starts)!
  expect(beforeSleep).toBeDefined()
  expect(fixtureDb.contract.wake(first.deadline - 1)).toBe(0)

  vi.stubEnv('TZ', 'Asia/Tokyo')
  onTestFinished(() => { vi.unstubAllEnvs() })
  expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe('Asia/Tokyo')
  const resumed = fixtureDb.restart()
  expect(resumed.wake(second.deadline)).toBe(2)
  expect(resumed.settle(first, beforeSleep, inProject, 'success', second.deadline + 1)).toBe(0)
  expect(resumed.settle(first, beforeSleep, inProject, 'stopped', second.deadline + 2)).toBe(0)

  const rolledBack = fixtureDb.restart()
  expect(rolledBack.settle(first, beforeSleep, inProject, 'success', first.deadline - 1)).toBe(0)
  expect(rolledBack.startScheduled(second, inProject, second.starts)).toBeUndefined()
  expect(rolledBack.wake(second.deadline + 1)).toBe(0)
  expect(rolledBack.windows(revision)).toMatchObject([
    { starts: first.starts, deadline: first.deadline, outcome: 'missed' },
    { starts: second.starts, deadline: second.deadline, outcome: 'missed' },
  ])
})

it('counts a success at the deadline as a miss even before a wake and accepts one just inside the next window', () => {
  const { contract } = fixture()
  contract.grant(revision, night, work, approvedAt)
  const [first, second] = contract.windows(revision)
  const firstRun = contract.startScheduled(first, inProject, first.starts)!
  expect(firstRun).toBeDefined()
  expect(contract.settle(first, firstRun, inProject, 'success', first.deadline)).toBe(1)
  expect(contract.settle(first, firstRun, inProject, 'success', first.deadline - 1)).toBe(0)
  expect(contract.settle(second, firstRun, inProject, 'success', second.starts)).toBe(0)
  const secondRun = contract.startScheduled(second, inProject, second.starts)!
  expect(secondRun).toBeDefined()
  expect(contract.settle(second, secondRun, inProject, 'success', second.deadline - 1)).toBe(1)
  expect(contract.wake(second.deadline)).toBe(0)
  expect(contract.windows(revision).map(row => row.outcome)).toEqual(['missed', 'triggered'])
})

it('suppresses an exact stopped run and a run that finishes with mixed project evidence', () => {
  const fixtureDb = fixture()
  fixtureDb.contract.grant(revision, night, work, approvedAt)
  const [first, second] = fixtureDb.contract.windows(revision)
  const stopping = fixtureDb.contract.startScheduled(first, inProject, first.starts)!
  expect(stopping).toBeDefined()
  expect(fixtureDb.contract.settle(first, 'other-run', inProject, 'stopped', first.starts)).toBe(0)
  expect(fixtureDb.contract.settle(first, stopping, inProject, 'stopped', first.starts - 1)).toBe(1)
  const mixed = fixtureDb.contract.startScheduled(second, inProject, second.starts)!
  expect(mixed).toBeDefined()
  expect(fixtureDb.contract.settle(second, mixed, [...inProject, 'brook'], 'success', second.starts)).toBe(1)

  const resumed = fixtureDb.restart()
  expect(resumed.wake(second.deadline)).toBe(0)
  expect(resumed.settle(first, stopping, inProject, 'success', first.starts)).toBe(0)
  expect(resumed.settle(second, mixed, inProject, 'success', second.starts)).toBe(0)
  expect(resumed.windows(revision).map(row => row.outcome)).toEqual(['suppressed', 'suppressed'])
})

it.each(['stopped', 'revoked', 'replaced'] as const)('suppresses open slots when the revision is %s', (reason) => {
  const fixtureDb = fixture()
  const { contract } = fixtureDb
  const other = { ...revision, project: 'brook' }
  contract.grant(revision, night, work, approvedAt)
  contract.grant(other, night, work, approvedAt)
  const [first, second] = contract.windows(revision)
  const running = contract.startScheduled(first, inProject, first.starts)!
  expect(running).toBeDefined()
  contract.retire(revision, reason)

  const resumed = fixtureDb.restart()
  expect(resumed.settle(first, running, inProject, 'success', first.starts + 1)).toBe(0)
  expect(resumed.startScheduled(second, inProject, second.starts)).toBeUndefined()
  const [otherFirst, otherSecond] = resumed.windows(other)
  const mixedLaunch = resumed.startScheduled(otherFirst, ['brook', ...inProject], otherFirst.starts)!
  expect(mixedLaunch).toBeDefined()
  const otherRun = resumed.startScheduled(otherSecond, ['brook'], otherSecond.starts)!
  expect(otherRun).toBeDefined()
  expect(resumed.settle(otherSecond, otherRun, ['brook'], 'success', otherSecond.starts)).toBe(1)
  resumed.wake(second.deadline)
  expect(resumed.windows(revision).map(row => row.outcome)).toEqual(['suppressed', 'suppressed'])
  expect(resumed.windows(other).map(row => row.outcome)).toEqual(['suppressed', 'triggered'])
})

it('requires a fresh future grant after a time zone edit and never backfills the approval instant', () => {
  const { contract } = fixture()
  contract.grant(revision, night, work, approvedAt)
  const [first, second] = contract.windows(revision)
  const replacement = { ...revision, revision: 'night-v2' }
  contract.retire(revision, 'replaced')
  expect(contract.startScheduled({ ...first, ...replacement }, inProject, first.starts)).toBeUndefined()
  const now = Date.parse('2030-03-10T02:30:00Z')
  contract.grant(replacement, night, { ...work, timeZone: 'UTC' }, now)
  expect(contract.windows(replacement).map(slot => new Date(slot.starts).toISOString())).toEqual([
    '2030-03-16T02:30:00.000Z', '2030-03-17T02:30:00.000Z',
  ])
  expect(contract.startScheduled({ ...replacement, starts: now }, inProject, now)).toBeUndefined()
  expect(contract.startScheduled(second, inProject, second.starts)).toBeUndefined()
})

it('rolls back duplicate revisions and uncommitted misses without changing occurrence identity or deadline', () => {
  const fixtureDb = fixture()
  const { contract } = fixtureDb
  contract.grant(revision, night, work, approvedAt)
  const slots = contract.windows(revision)
  expect(() => contract.grant(revision, night, { ...work, timeZone: 'UTC' }, approvedAt)).toThrow(/UNIQUE/)

  expect(() => transaction(contract.db, () => {
    expect(contract.wake(slots[1].deadline)).toBe(2)
    throw new Error('interrupted before commit')
  })).toThrow('interrupted before commit')

  const resumed = fixtureDb.restart()
  expect(resumed.windows(revision)).toEqual(slots)
  const [first, second] = slots
  expect(resumed.startScheduled(first, inProject, first.deadline)).toBeUndefined()
  expect(resumed.startScheduled(first, inProject, first.starts)).toBeUndefined()
  expect(resumed.wake(second.deadline)).toBe(1)
  expect(resumed.wake(second.deadline)).toBe(0)
  expect(resumed.windows(revision).map(row => row.outcome)).toEqual(['missed', 'missed'])
})
