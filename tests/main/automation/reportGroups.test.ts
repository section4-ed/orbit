// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, StatementSync } from 'node:sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createEventBus, type Delivery, type Subscription } from '../../../packages/events'
import {
  approveReports, claimReports, drainReports, initializeReports, nextReportDeadline, prepareReports, reportGroup,
  type ReportRule,
} from '../../../src/main/automation/reportGroups'
import { afterCommit, transaction } from '../../../src/main/store/sqlite'
import { uniqueInstant } from '../../../src/shared/schedule'

const MONDAY = '2026-12-28'
const TUESDAY = '2026-12-29'
const ZONE = 'America/Los_Angeles'
const wall = (time: string, date = MONDAY, zone = ZONE) => uniqueInstant(date, time, zone)

function fixture(onDisk = false) {
  const dir = onDisk ? mkdtempSync(join(tmpdir(), 'orbit-report-group-')) : undefined
  const scope = 'synthetic-project'
  const topic = 'agent.output.ready'
  let now = wall('16:00')
  const open = () => {
    const db = new DatabaseSync(dir ? join(dir, 'local.sqlite') : ':memory:')
    db.exec(`
      CREATE TABLE IF NOT EXISTS managed_attempts (id TEXT PRIMARY KEY, agent_id TEXT, folder_id TEXT, at INTEGER);
      CREATE TABLE IF NOT EXISTS notices (sub TEXT, due INTEGER, PRIMARY KEY (sub, due));
    `)
    const bus = createEventBus({ db, transaction, afterCommit, wake: () => {}, now: () => now })
    initializeReports(db)
    return { db, bus }
  }
  let { db, bus } = open()
  onTestFinished(() => {
    db.close()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  return {
    get db() { return db },
    get bus() { return bus },
    setTime(at: number) { now = at },
    reopen() {
      db.close()
      const reopened = open()
      db = reopened.db
      bus = reopened.bus
    },
    grant(count = 2, schedule: Partial<Omit<ReportRule, 'sources'>> = {}) {
      const target = randomUUID()
      const edges: Subscription[] = Array.from({ length: count }, () =>
        ({ id: randomUUID(), source: randomUUID(), scope, topic, target }))
      const rule: ReportRule = { sources: edges.map(edge => edge.source), days: [1, 2], deadline: '18:00', timeZone: ZONE, ...schedule }
      const subs = edges.map(edge => edge.id)
      transaction(db, () => {
        edges.forEach(edge => bus.subscribe(edge))
        approveReports(db, subs, rule, now)
      })
      return { target, edges, rule, subs }
    },
    publish(edge: Subscription, { started = now, publication = now, id = randomUUID(), origin = true } = {}) {
      if (origin) db.prepare('INSERT INTO managed_attempts VALUES (?, ?, ?, ?)').run(id, edge.source, edge.scope, started)
      const event = { ...edge, id, resultRef: JSON.stringify({ publishedAt: publication }) }
      expect(bus.publish(event, [edge])).toBe(1)
      return { delivery: bus.subscriptionHistory(scope, edge.id)[0]!, event }
    },
    prepare(delivery: Delivery) { return prepareReports(db, delivery, now) },
    claim(deliveries: Delivery[], attempt: string = randomUUID()) {
      return transaction(db, () => claimReports(db, deliveries, attempt, now))
    },
    drain() {
      drainReports(db, now, sub => {
        expect(db.isTransaction).toBe(true)
        db.prepare('INSERT INTO notices VALUES (?, ?)').run(sub, reportGroup(db, sub)!.due)
      })
    },
    notices() { return db.prepare('SELECT sub, due FROM notices ORDER BY due, sub').all() },
  }
}

it('parks a partial input and joins in approval order with one durable claim after reopening', () => {
  const f = fixture(true)
  const { target, edges: [first, second], rule, subs } = f.grant()
  const part = f.publish(second!).delivery
  expect(reportGroup(f.db, part.sub)).toEqual({ subs, rule, due: wall('18:00') })
  expect(f.prepare(part)).toBeUndefined()
  expect(f.bus.pending()).toEqual([])
  expect(f.bus.nextDue()).toBe(wall('18:00'))
  expect(f.prepare(part)).toBeUndefined()
  f.reopen()
  f.setTime(wall('17:00'))
  const current = f.publish(first!).delivery
  const joined = f.prepare(current)!
  expect(joined.map(row => row.sub)).toEqual(subs)
  expect(joined[1]).toMatchObject({ rowId: part.rowId, retries: 0, due: wall('18:00') })
  f.claim(joined, 'joined-attempt')
  expect(f.bus.history(target).map(({ state, attempt }) => [state, attempt]))
    .toEqual([['claimed', 'joined-attempt'], ['claimed', 'joined-attempt']])
  expect(nextReportDeadline(f.db)).toBe(wall('18:00', TUESDAY))
  f.setTime(wall('18:00'))
  f.drain()
  expect(f.notices()).toEqual([])
  expect(() => f.claim(joined)).toThrow('changed')
})

it('chooses the newest queued correction and rejects a duplicate and a stale join snapshot', () => {
  const f = fixture()
  const { edges: [first, second], target } = f.grant()
  const original = f.publish(first!)
  expect(f.bus.publish(original.event)).toBe(0)
  expect(f.prepare(original.delivery)).toBeUndefined()
  const current = f.publish(second!).delivery
  const previous = f.prepare(current)!
  expect(previous.map(row => row.event)).toEqual([original.event.id, current.event])

  f.setTime(wall('17:00'))
  const correction = f.publish(first!)
  expect(() => f.claim(previous)).toThrow('changed')
  const joined = f.prepare(current)!
  expect(joined.map(row => row.event)).toEqual([correction.event.id, current.event])
  const delayed = f.publish(first!, { started: wall('16:20'), publication: wall('16:30') }).delivery
  expect(f.prepare(delayed)).toBeUndefined()
  expect(f.bus.history(target)[0]).toMatchObject({ state: 'failed', reason: 'A newer report replaced this delivery.' })
  expect(() => f.claim([...joined].reverse())).toThrow('changed')
  f.claim(joined)
  expect(f.bus.history(target).find(row => row.rowId === original.delivery.rowId))
    .toMatchObject({ state: 'failed', reason: 'A newer report replaced this delivery.' })
})

it('uses the verified receipt after the ten-entry attempt history rolls over', () => {
  const f = fixture()
  const { edges: [first, second], target } = f.grant()
  const part = f.publish(first!).delivery
  f.prepare(part)
  f.db.prepare('DELETE FROM managed_attempts WHERE id = ?').run(part.event)
  f.setTime(wall('17:00'))
  const reports = f.prepare(f.publish(second!).delivery)!
  expect(reports.map(row => row.sub)).toEqual([first!.id, second!.id])
  f.claim(reports)
  expect(f.bus.history(target).map(row => row.state)).toEqual(['claimed', 'claimed'])
})

it('rechecks parked rows, retry snapshots, source attempts and the exact deadline at claim', () => {
  const f = fixture()
  const { edges: [first, second] } = f.grant()
  f.prepare(f.publish(first!).delivery)
  const current = f.publish(second!).delivery
  const joined = f.prepare(current)!
  f.bus.defer(current, 'Waiting for a child', 1_000)
  expect(() => f.claim(joined)).toThrow('changed')
  expect(f.prepare(current)).toBeUndefined()
  f.setTime(wall('17:00'))
  const retry = f.bus.pending()[0]!
  const refreshed = f.prepare(retry)!
  f.db.prepare('DELETE FROM managed_attempts WHERE id = ?').run(joined[0]!.event)
  expect(() => f.claim(refreshed)).toThrow('changed')
  f.db.prepare('INSERT INTO managed_attempts VALUES (?, ?, ?, ?)').run(joined[0]!.event, first!.source, first!.scope, wall('16:00'))
  f.setTime(wall('18:00'))
  expect(() => f.claim(refreshed)).toThrow('changed')
  f.drain()
  expect(f.notices()).toHaveLength(1)
})

it('rolls back both claims and deadline receipts with the enclosing write', () => {
  const f = fixture()
  const { edges: [edge], subs } = f.grant(1)
  const current = f.publish(edge!).delivery
  const rows = f.prepare(current)!
  expect(() => claimReports(f.db, rows, 'outside', wall('16:00'))).toThrow('caller transaction')
  expect(() => transaction(f.db, () => {
    claimReports(f.db, rows, 'rolled-back', wall('16:00'))
    throw new Error('abort the receiving attempt')
  })).toThrow('abort the receiving attempt')
  expect(nextReportDeadline(f.db)).toBe(wall('18:00'))
  expect(f.bus.pending()).toEqual([current])

  f.setTime(wall('18:00'))
  expect(() => drainReports(f.db, wall('18:00'), sub => {
    f.db.prepare('INSERT INTO notices VALUES (?, ?)').run(sub, wall('18:00'))
    throw new Error('abort the notice')
  })).toThrow('abort the notice')
  expect(f.notices()).toEqual([])
  expect(nextReportDeadline(f.db)).toBe(wall('18:00'))
  f.drain()
  f.drain()
  expect(f.notices()).toEqual([{ sub: subs[0], due: wall('18:00') }])
})

it('expires parked work, records zero-input misses and preserves the high water across reopening and clock rollback', () => {
  const f = fixture(true)
  const partial = f.grant()
  const empty = f.grant()
  f.prepare(f.publish(partial.edges[0]!).delivery)
  f.setTime(wall('18:00'))
  f.drain()
  expect(f.bus.history(partial.target)[0]).toMatchObject({ state: 'failed', reason: 'The report window closed.' })
  expect(f.notices().map(n => n.sub).sort()).toEqual([partial.subs[0], empty.subs[0]].sort())

  f.reopen()
  f.setTime(wall('17:00'))
  expect(f.prepare(f.publish(partial.edges[1]!).delivery)).toBeUndefined()
  f.drain()
  expect(f.notices()).toHaveLength(2)
  const freshGrant = f.grant()
  expect(reportGroup(f.db, freshGrant.subs[0]!)?.due).toBe(wall('18:00', TUESDAY))
  f.setTime(wall('16:00', TUESDAY))
  expect(f.prepare(f.publish(partial.edges[1]!).delivery)).toBeUndefined()
  const join = f.prepare(f.publish(partial.edges[0]!).delivery)!
  expect(join).toHaveLength(2)
  f.claim(join)
})

it('rejects missing, old, future or late evidence and uses local business dates across UTC midnight', () => {
  const f = fixture()
  f.setTime(wall('17:00', '2026-12-27'))
  const { edges: [edge], target } = f.grant(1)
  f.setTime(wall('17:00'))
  expect(new Date(wall('17:00')).toISOString().startsWith(TUESDAY)).toBe(true)
  for (const metadata of [
    { origin: false },
    { started: wall('23:00', '2026-12-27') },
    { started: wall('10:00'), publication: wall('17:01') },
    { started: wall('10:00'), publication: wall('09:00') },
  ]) {
    expect(f.prepare(f.publish(edge!, metadata).delivery)).toBeUndefined()
    expect(f.bus.history(target)[0]?.state).toBe('failed')
  }
  f.setTime(wall('18:00'))
  expect(f.prepare(f.publish(edge!).delivery)).toBeUndefined()
  f.drain()
  expect(f.notices()).toHaveLength(1)

  f.setTime(wall('16:00', TUESDAY))
  const old = f.publish(edge!, { started: wall('16:00'), publication: wall('17:00') }).delivery
  expect(f.prepare(old)).toBeUndefined()
  f.claim(f.prepare(f.publish(edge!).delivery)!)
})

it('schedules only strictly future days, including a deadline in a DST gap', () => {
  const f = fixture()
  f.setTime(wall('18:00'))
  const group = f.grant(1)
  expect(reportGroup(f.db, group.subs[0]!)?.due).toBe(wall('18:00', TUESDAY))

  const zone = 'America/New_York'
  f.setTime(wall('17:00', '2027-03-13', zone))
  const dst = f.grant(1, { timeZone: zone, deadline: '02:30', days: [0] })
  expect(reportGroup(f.db, dst.subs[0]!)?.due).toBe(wall('03:00', '2027-03-14', zone))
  f.setTime(wall('01:59', '2027-03-14', zone))
  f.claim(f.prepare(f.publish(dst.edges[0]!).delivery)!)
  expect(reportGroup(f.db, dst.subs[0]!)?.due).toBe(wall('02:30', '2027-03-21', zone))
})

it('cancels on deletion of any member, prevents fallback and cleans up on removal of the last edge', () => {
  const f = fixture()
  const { edges: [first, second], subs, target } = f.grant()
  f.prepare(f.publish(first!).delivery)
  const current = f.publish(second!).delivery
  const joined = f.prepare(current)!
  expect(() => transaction(f.db, () => {
    f.bus.unsubscribe(subs[0]!)
    throw new Error('roll back revocation')
  })).toThrow('roll back revocation')
  expect(f.prepare(current)).toEqual(joined)
  f.db.prepare('DELETE FROM local_event_subscriptions WHERE id = ?').run(subs[0]!)
  expect(f.bus.history(target).map(row => row.state)).toEqual(['failed', 'failed'])
  expect(nextReportDeadline(f.db)).toBeNull()
  expect(() => f.claim(joined)).toThrow('changed')
  expect(reportGroup(f.db, subs[1]!)?.subs).toEqual(subs)
  const later = f.publish(second!).delivery
  expect(f.prepare(later)).toBeUndefined()
  expect(f.bus.history(target)[0]?.state).toBe('failed')
  f.bus.unsubscribe(subs[1]!)
  f.setTime(wall('18:00'))
  f.drain()
  expect(reportGroup(f.db, subs[0]!)).toBeUndefined()
  expect(reportGroup(f.db, subs[1]!)).toBeUndefined()
  expect(f.notices()).toEqual([])
  expect(f.db.prepare('SELECT count(*) AS n FROM report_group_inputs').get()?.n).toBe(0)
})

it('validates real ordered subscriptions and rolls back fresh bus edges with approval', () => {
  const f = fixture()
  const { edges, rule } = f.grant()
  const fresh = edges.map(edge => ({ ...edge, id: randomUUID(), target: randomUUID() }))
  expect(() => transaction(f.db, () => {
    fresh.forEach(edge => f.bus.subscribe(edge))
    approveReports(f.db, fresh.map(edge => edge.id), rule, wall('16:00'))
  })).toThrow('approved sources')
  expect(f.bus.subscriptions()).toHaveLength(edges.length)
  expect(reportGroup(f.db, fresh[0]!.id)).toBeUndefined()
})

it('seeks indexed deadlines and processes a bounded batch regardless of future groups', () => {
  const f = fixture()
  for (let i = 0; i < 70; i++) f.grant(1)
  for (let i = 0; i < 100; i++) f.grant(1, { days: [2] })
  const plan = f.db.prepare(`
    EXPLAIN QUERY PLAN SELECT * FROM report_groups WHERE cancelled = 0 AND due <= ? ORDER BY due, id LIMIT ?
  `).all(wall('18:00'), 32)
  expect(plan.map(row => row.detail).join(' ')).toContain('USING INDEX report_group_deadlines')
  const reads = vi.spyOn(StatementSync.prototype, 'all')
  onTestFinished(() => reads.mockRestore())
  f.setTime(wall('18:00'))
  f.drain()
  expect(reads).toHaveBeenCalledTimes(65) // One deadline page, one membership lookup and one callback lookup per group.
  expect(f.notices()).toHaveLength(32)
  expect(nextReportDeadline(f.db)).toBe(wall('18:00'))
  f.drain()
  f.drain()
  expect(f.notices()).toHaveLength(70)
  expect(nextReportDeadline(f.db)).toBe(wall('18:00', TUESDAY))
})

it('preserves fresh receipts while an older occurrence awaits its missed-deadline pass', () => {
  const f = fixture(true)
  const { edges: [edge], subs } = f.grant(1)
  f.reopen()
  f.setTime(wall('16:00', TUESDAY))
  const fresh = f.publish(edge!).delivery
  expect(f.prepare(fresh)).toBeUndefined()
  expect(f.bus.pending()).toEqual([fresh])
  f.drain()
  expect(f.notices()).toEqual([{ sub: subs[0], due: wall('18:00') }])
  f.claim(f.prepare(fresh)!)
})

it('ignores malformed result references and leaves ordinary report subscriptions on the normal bus path', () => {
  const f = fixture()
  const { edges: [member] } = f.grant(1)
  const edge = { ...member!, id: randomUUID(), target: randomUUID() }
  f.bus.subscribe(edge)
  const event = { ...edge, id: randomUUID(), resultRef: '{' }
  expect(f.bus.publish(event)).toBe(2)
  const memberDelivery = f.bus.subscriptionHistory(edge.scope, member!.id)[0]!
  expect(f.prepare(memberDelivery)).toBeUndefined()
  const ordinary = f.bus.subscriptionHistory(edge.scope, edge.id)[0]!
  expect(transaction(f.db, () => f.bus.claim(ordinary, 'normal-attempt'))).toBe(true)
  expect(f.db.prepare('SELECT count(*) AS n FROM report_group_inputs').get()?.n).toBe(0)

  const id = randomUUID()
  f.db.prepare('INSERT INTO managed_attempts VALUES (?, ?, ?, ?)').run(id, member!.source, member!.scope, wall('16:00'))
  expect(f.bus.publish({ ...event, id, resultRef: '{"publishedAt":99999999999999999999}' })).toBe(2)
  expect(f.prepare(f.bus.subscriptionHistory(edge.scope, member!.id)[0]!)).toBeUndefined()
})

it('includes reports from the first occurrence of a repeated local midnight', () => {
  const f = fixture()
  f.setTime(Date.parse('2021-10-28T20:45:00Z'))
  const { edges: [edge] } = f.grant(1, { days: [5], timeZone: 'Asia/Amman' })
  f.setTime(Date.parse('2021-10-28T21:15:00Z'))
  f.claim(f.prepare(f.publish(edge!).delivery)!)
})

it('seeks indexed evidence for at most the eight approved sources and prunes it with the bus receipts', () => {
  const f = fixture()
  const { edges, target } = f.grant(8)
  for (let i = 0; i < 20; i++) f.publish(edges[0]!)
  const deliveries = edges.slice(1).map(edge => f.publish(edge).delivery)
  const plan = f.db.prepare(`
    EXPLAIN QUERY PLAN SELECT row_id FROM report_group_inputs
    WHERE sub = ? AND published_at >= ? AND published_at < ? AND started_at >= ?
    ORDER BY published_at DESC, row_id DESC LIMIT 1
  `).all(edges[0]!.id, wall('16:00'), wall('18:00'), wall('16:00'))
  expect(plan.map(row => row.detail).join(' ')).toContain('USING COVERING INDEX report_group_latest')
  const run = vi.spyOn(StatementSync.prototype, 'get')
  onTestFinished(() => run.mockRestore())
  const rows = f.prepare(deliveries.at(-1)!)!
  expect(run).toHaveBeenCalledTimes(5 + 3 * (edges.length - 1)) // Current receipt and three indexed reads per peer.
  expect(rows.map(row => row.sub)).toEqual(edges.map(edge => edge.id))
  f.claim(rows)
  expect(f.bus.history(target).slice(0, 8).every(row => row.state === 'claimed')).toBe(true)
  for (const old of f.bus.pending()) expect(f.prepare(old)).toBeUndefined()
  f.setTime(wall('16:01', '2027-01-04'))
  expect(f.bus.prune()).toBeGreaterThan(0)
  expect(f.db.prepare('SELECT count(*) AS n FROM report_group_inputs').get()?.n).toBe(0)
})
