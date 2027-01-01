// @vitest-environment node
import { DatabaseSync, StatementSync, type SQLInputValue } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createEventBus, type Subscription } from '../../packages/events'
import { afterCommit, transaction } from '../../src/main/store/sqlite'

const edge: Subscription = { id: 'ab', scope: 'work', source: 'a', topic: 'done', target: 'b' }
const event = { id: 'event-1', scope: 'work', source: 'a', topic: 'done', resultRef: 'result-1' }
let db: DatabaseSync
let bus: ReturnType<typeof createEventBus>
let time: number
const wake = vi.fn()
const openBus = () => createEventBus({ db, transaction, afterCommit, wake, now: () => time, retentionMs: 50 })

beforeEach(() => {
  db = new DatabaseSync(':memory:')
  time = 100
  wake.mockReset()
  bus = openBus()
})

afterEach(() => {
  vi.restoreAllMocks()
  db.close()
})

it('initializes idempotently and leaves the host schema version and data intact', () => {
  db.exec(`PRAGMA user_version = 57;
    CREATE TABLE host_results (id TEXT PRIMARY KEY);
    INSERT INTO host_results VALUES ('result-1');`)
  bus.subscribe(edge)
  bus.publish(event)

  const reopened = openBus()
  expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(57)
  expect(db.prepare('SELECT id FROM host_results').get()?.id).toBe('result-1')
  expect(reopened.subscriptions()).toEqual([edge])
  expect(reopened.pending()).toEqual(bus.pending())
  expect(reopened.publish(event)).toBe(0)
  expect(wake).toHaveBeenCalledTimes(1)
})

it('enforces unique IDs and edges and checks cycles across topics within each scope', () => {
  bus.subscribe(edge)
  expect(() => bus.subscribe(edge)).toThrow()
  expect(() => bus.subscribe({ ...edge, id: 'duplicate' })).toThrow()
  expect(() => bus.subscribe({ ...edge, target: 'c' })).toThrow()
  expect(() => bus.subscribe({ ...edge, id: 'aa', target: 'a' })).toThrow('cycle')
  bus.subscribe({ ...edge, id: 'bc', source: 'b', target: 'c', topic: 'ready' })
  expect(() => bus.subscribe({ ...edge, id: 'ca', source: 'c', target: 'a' })).toThrow('cycle')
  bus.subscribe({ ...edge, id: 'other-ca', source: 'c', target: 'a', scope: 'other' })

  bus.unsubscribe(edge.id)
  bus.subscribe({ ...edge, id: 'ca', source: 'c', target: 'a' })
  expect(bus.subscriptions().map(sub => sub.id)).toEqual(['bc', 'ca', 'other-ca'])
})

it('commits host writes and fanout together and wakes once after the outer commit', () => {
  db.exec('CREATE TABLE host_results (id TEXT PRIMARY KEY)')
  const insert = db.prepare('INSERT INTO host_results VALUES (?)')
  bus.subscribe(edge)
  bus.subscribe({ ...edge, id: 'ac', target: 'c' })
  const observations: unknown[] = []
  wake.mockImplementation(() => {
    observations.push([db.isTransaction, db.prepare('SELECT id FROM host_results').get()?.id, bus.pending().length])
  })
  const publishWithResult = () => transaction(db, () => {
    insert.run(event.resultRef)
    expect(bus.publish(event)).toBe(2)
    expect(bus.publish(event)).toBe(0)
    expect(wake).not.toHaveBeenCalled()
  })

  expect(() => transaction(db, () => {
    publishWithResult()
    throw new Error('rollback publication')
  })).toThrow('rollback publication')
  expect(db.prepare('SELECT id FROM host_results').get()).toBeUndefined()
  expect(bus.pending()).toEqual([])
  expect(bus.nextDue()).toBeNull()
  expect(wake).not.toHaveBeenCalled()

  publishWithResult()
  expect(observations).toEqual([[false, event.resultRef, 2]])
  expect(wake).toHaveBeenCalledTimes(1)
  expect(bus.publish(event)).toBe(0)
  expect(() => bus.publish({ ...event, resultRef: 'conflicting' })).toThrow('Conflicting event ID')
  expect(() => bus.publish({ ...event, scope: 'other' })).toThrow('Conflicting event ID')
  expect(wake).toHaveBeenCalledTimes(1)
})

it('records unmatched event IDs without waking or backfilling new subscriptions', () => {
  expect(bus.publish(event)).toBe(0)
  bus.subscribe(edge)
  expect(bus.publish(event)).toBe(0)
  expect(() => bus.publish({ ...event, topic: 'conflicting' })).toThrow('Conflicting event ID')
  expect(bus.pending()).toEqual([])
  expect(wake).not.toHaveBeenCalled()

  time += 50
  expect(bus.prune()).toBe(1)
  expect(bus.publish(event)).toBe(1)
  expect(wake).toHaveBeenCalledTimes(1)
})

it('rolls back the claim with the host attempt and atomically commits only one claim', () => {
  db.exec('CREATE TABLE host_attempts (id TEXT PRIMARY KEY)')
  const insert = db.prepare('INSERT INTO host_attempts VALUES (?)')
  bus.subscribe(edge)
  bus.publish(event)
  const [delivery] = bus.pending()
  expect(delivery).toMatchObject({
    event: event.id, sub: edge.id, scope: edge.scope, source: edge.source, topic: edge.topic,
    target: edge.target, resultRef: event.resultRef, state: 'pending', attempt: null, reason: null, due: 100,
  })
  expect(() => bus.claim(delivery, 'outside')).toThrow('caller transaction')
  expect(() => transaction(db, () => {
    expect(bus.claim(delivery, 'rolled-back')).toBe(true)
    insert.run('rolled-back')
    throw new Error('rollback claim')
  })).toThrow('rollback claim')
  expect(bus.pending()).toEqual([delivery])
  expect(db.prepare('SELECT id FROM host_attempts').all()).toEqual([])

  transaction(db, () => {
    expect(bus.claim(delivery, 'committed')).toBe(true)
    insert.run('committed')
    expect(bus.claim(delivery, 'racing')).toBe(false)
  })
  expect(db.prepare('SELECT id FROM host_attempts').all()).toEqual([{ id: 'committed' }])
  expect(bus.nextDue()).toBeNull()
  bus.defer(delivery, 'late', 5)
  bus.fail(delivery, 'late')
  expect(bus.history(edge.target)).toEqual([{ ...delivery, state: 'claimed', attempt: 'committed', finishedAt: 100 }])
  expect(wake).toHaveBeenCalledTimes(1)
})

it('invalidates only the removed edge and preserves queued work when removal rolls back', () => {
  bus.subscribe(edge)
  bus.subscribe({ ...edge, id: 'ac', target: 'c' })
  bus.publish(event)
  const [delivery] = bus.history('b')
  bus.defer(delivery, 'waiting', 10)

  expect(() => transaction(db, () => {
    bus.unsubscribe(edge.id)
    expect(bus.history('b')[0]).toMatchObject({ state: 'failed', reason: 'unsubscribed' })
    throw new Error('rollback removal')
  })).toThrow('rollback removal')
  expect(bus.history('b')[0]).toMatchObject({ state: 'pending', reason: 'waiting' })
  expect(bus.subscriptions()).toContainEqual(edge)

  bus.unsubscribe(edge.id)
  bus.unsubscribe(edge.id)
  bus.subscribe(edge)
  expect(bus.history('b')[0]).toMatchObject({ state: 'failed', reason: 'unsubscribed' })
  expect(bus.pending().map(row => row.sub)).toEqual(['ac'])
  time += 10
  expect(transaction(db, () => bus.claim(delivery, 'obsolete'))).toBe(false)
  expect(bus.publish({ ...event, id: 'next' })).toBe(2)
  expect(bus.history('b', 1)[0]).toMatchObject({ event: 'next', state: 'pending' })
})

it('honors due times, rejects stale snapshots and stops after three reschedules', () => {
  bus.subscribe(edge)
  bus.publish(event)
  const [initial] = bus.pending()
  bus.defer(initial, 'waiting', 10)
  bus.defer(initial, 'stale', 0)
  bus.fail(initial, 'stale')
  const [deferred] = bus.history('b')
  expect(deferred).toMatchObject({ reason: 'waiting', due: 110, retries: 1 })
  expect(bus.pending()).toEqual([])
  expect(bus.nextDue()).toBe(110)
  expect(transaction(db, () => bus.claim(deferred, 'early'))).toBe(false)

  time = 110
  expect(bus.pending(0)).toEqual([])
  expect(bus.pending(1)).toEqual([deferred])
  bus.defer(deferred, 'same due', 0)
  expect(transaction(db, () => bus.claim(deferred, 'stale'))).toBe(false)
  bus.defer(bus.pending()[0], 'third retry', 1)
  expect(bus.nextDue()).toBe(111)
  time = 111
  bus.defer(bus.pending()[0], 'retry exhausted', 1)
  expect(bus.history('b')[0]).toMatchObject({ state: 'failed', reason: 'retry exhausted', retries: 3, finishedAt: 111 })
  expect(bus.nextDue()).toBeNull()

  bus.publish({ ...event, id: 'another' })
  bus.fail(bus.pending()[0], 'blocked')
  expect(bus.history('b', 1)[0]).toMatchObject({ event: 'another', state: 'failed', reason: 'blocked' })
  expect(wake).toHaveBeenCalledTimes(2)
})

it('prunes bounded terminal batches and keeps receipts with live deliveries', () => {
  bus.subscribe(edge)
  bus.subscribe({ ...edge, id: 'ac', topic: 'multi', target: 'c' })
  bus.subscribe({ ...edge, id: 'ab-multi', topic: 'multi' })
  for (let i = 0; i < 105; i++) bus.publish({ ...event, id: `single-${i}` })
  const multi = { ...event, id: 'multi', topic: 'multi' }
  bus.publish(multi)
  const single = bus.pending(1)[0]
  time += 60
  for (const delivery of bus.history('b', 106)) bus.fail(delivery, 'blocked')
  time += 49
  expect(bus.prune()).toBe(0)
  time++
  expect(bus.prune()).toBe(200)
  expect(bus.history('b')).toHaveLength(6)
  expect(bus.prune()).toBe(11)
  expect(bus.history('b')).toEqual([])
  expect(bus.prune()).toBe(0)
  expect(bus.pending()).toMatchObject([{ event: multi.id, target: 'c' }])
  expect(bus.publish(multi)).toBe(0)

  expect(bus.publish({ ...event, id: single.event })).toBe(1)
  expect(transaction(db, () => bus.claim(single, 'old snapshot'))).toBe(false)
  expect(bus.pending()).toHaveLength(2)
  bus.fail(bus.pending()[0], 'blocked')
  time += 50
  expect(bus.prune()).toBe(2)
  expect(bus.publish(multi)).toBe(2)
})

const plan = (statement: StatementSync, args: SQLInputValue[]) => db
  .prepare(`EXPLAIN QUERY PLAN ${statement.sourceSQL}`).all(...args).map(row => row.detail).join('\n')

it('uses indexed fanout and pending reads with a fixed statement and row count', () => {
  bus.subscribe(edge)
  bus.subscribe({ ...edge, id: 'ac', target: 'c' })
  bus.subscribe({ ...edge, id: 'different-topic', topic: 'ready' })
  bus.subscribe({ ...edge, id: 'different-scope', scope: 'other' })
  const changes = db.prepare('SELECT total_changes() AS n')

  function countWork(id: string) {
    const before = Number(changes.get()?.n)
    const writes = vi.spyOn(StatementSync.prototype, 'run')
    const gets = vi.spyOn(StatementSync.prototype, 'get')
    const reads = vi.spyOn(StatementSync.prototype, 'all')
    expect(bus.publish({ ...event, id })).toBe(2)
    expect(writes).toHaveBeenCalledTimes(2)
    expect(gets).not.toHaveBeenCalled()
    expect(reads).not.toHaveBeenCalled()
    const due = bus.pending(2)
    expect(due.map(delivery => delivery.event)).toEqual([id, id])
    expect(reads).toHaveBeenCalledTimes(1)
    expect(bus.nextDue()).toBe(100)
    expect(gets).toHaveBeenCalledTimes(1)

    const fanoutPlan = plan(writes.mock.contexts[1] as StatementSync, writes.mock.calls[1] as SQLInputValue[])
    const pendingPlan = plan(reads.mock.contexts[0] as StatementSync, reads.mock.calls[0] as SQLInputValue[])
    const nextDuePlan = plan(gets.mock.contexts[0] as StatementSync, gets.mock.calls[0] as SQLInputValue[])
    expect(fanoutPlan).toMatch(/SEARCH local_event_subscriptions .*\(scope=\? AND source=\? AND topic=\?\)/)
    expect(pendingPlan).toContain('SEARCH d USING INDEX local_event_due (due<?)')
    expect(nextDuePlan).toMatch(/USING (COVERING )?INDEX local_event_due/)
    expect(nextDuePlan).not.toContain('USE TEMP B-TREE')
    expect(pendingPlan).not.toContain('USE TEMP B-TREE')
    expect(Number(changes.get()?.n) - before).toBe(3)
    writes.mockRestore()
    gets.mockRestore()
    reads.mockRestore()
    for (const delivery of due) bus.fail(delivery, 'finished fixture')
  }

  countWork('small')
  db.exec(`WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM n WHERE i < 10000)
    INSERT INTO local_event_subscriptions (id, scope, source, topic, target)
    SELECT 'unrelated-' || i, 'work', 'a', 'topic-' || i, 'b' FROM n;
    WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM n WHERE i < 10000)
    INSERT INTO local_events (id, scope, source, topic, resultRef)
    SELECT 'later-' || i, 'work', 'a', 'ready', 'later' FROM n;
    INSERT INTO local_event_deliveries (event, sub, target, due)
    SELECT id, 'different-topic', 'b', 10000 FROM local_events WHERE id LIKE 'later-%';`)
  countWork('large')
  expect(wake).toHaveBeenCalledTimes(2)
})

it('keeps captured targets fixed when a subscription ID is reused and rejects unsafe deadlines', () => {
  bus.subscribe(edge)
  const audience = bus.subscriptions('a')
  bus.unsubscribe(edge.id)
  bus.subscribe({ ...edge, target: 'c' })
  expect(bus.publish(event, audience)).toBe(0)
  expect(bus.publish({ ...event, id: 'next' }, bus.subscriptions('a'))).toBe(1)
  expect(() => bus.defer(bus.pending()[0], 'busy', Number.MAX_SAFE_INTEGER)).toThrow(/deadline/)
  expect(bus.nextDue()).toBe(time)
})

const held = (target: string) => bus.history(target).reverse()
  .map(({ event, state, reason, due, heldUntil, retries }) => ({ event, state, reason, due, heldUntil, retries }))

it('holds a delivery for a recheck without spending a retry and releases one target in arrival order', () => {
  bus.subscribe(edge)
  bus.subscribe({ ...edge, id: 'ac', target: 'c' })
  bus.publish(event)
  bus.publish({ ...event, id: 'event-2' })
  const fresh = bus.pending()
  expect(fresh.map(row => row.heldUntil)).toEqual([null, null, null, null])
  for (const delivery of fresh) bus.hold(delivery, 'busy', delivery.target === 'b' ? 600 : 800, 50)
  const waiting = { state: 'pending', reason: 'busy', due: 150, heldUntil: 600, retries: 0 }
  expect(held('b')).toEqual([{ event: 'event-1', ...waiting }, { event: 'event-2', ...waiting }])
  expect(bus.pending()).toEqual([])
  expect(bus.nextDue()).toBe(150)
  expect(transaction(db, () => bus.claim(bus.history('b')[0], 'early'))).toBe(false)

  // A recheck that finds the receiver still busy holds again at the same deadline.
  time = 150
  for (const delivery of bus.pending()) bus.hold(delivery, 'busy', delivery.heldUntil!, 50)
  expect(held('b')).toEqual([{ event: 'event-1', ...waiting, due: 200 }, { event: 'event-2', ...waiting, due: 200 }])

  time = 170
  expect(bus.release('b')).toBe(2)
  expect(bus.release('b')).toBe(0)
  expect(held('b')).toEqual([{ event: 'event-1', ...waiting, due: 170 }, { event: 'event-2', ...waiting, due: 170 }])
  expect(held('c').map(row => row.due)).toEqual([200, 200])
  const [first, second] = bus.pending()
  expect([first.event, second.event]).toEqual(['event-1', 'event-2'])
  expect(transaction(db, () => bus.claim(first, 'started'))).toBe(true)
  bus.hold(second, 'busy', second.heldUntil!, 50)
  expect(held('b')[1]).toEqual({ event: 'event-2', ...waiting, due: 200 })

  // The next check never passes the deadline, and a release covers every target.
  time = 580
  bus.hold(bus.pending().find(row => row.target === 'b')!, 'busy', 600, 50)
  expect(held('b')[1]).toEqual({ event: 'event-2', ...waiting, due: 600 })
  expect(bus.release()).toBe(1)
  expect(held('b')[1].due).toBe(580)
  expect(held('c').map(row => row.due)).toEqual([200, 200])
})

it('checks deliveries held at different times together so the earliest enqueued goes first', () => {
  bus.subscribe(edge)
  bus.publish(event)
  bus.hold(bus.pending()[0], 'busy', 9000, 50)
  time = 120
  bus.publish({ ...event, id: 'event-2' })
  // A check of its own at 170 would let the later delivery pass the earlier one, rechecked at 150 and 200.
  bus.hold(bus.pending()[0], 'busy', 9000, 50)
  expect(held('b').map(row => row.due)).toEqual([150, 150])
  time = 150
  expect(bus.pending().map(row => row.event)).toEqual(['event-1', 'event-2'])
  for (const delivery of bus.pending()) bus.hold(delivery, 'busy', delivery.heldUntil!, 50)
  expect(held('b').map(row => row.due)).toEqual([200, 200])
  expect(() => bus.hold(bus.history('b')[0], 'busy', 9000, 0)).toThrow(RangeError)
})

it('leaves a delivery past its deadline due for the host and fails it once', () => {
  bus.subscribe(edge)
  bus.publish(event)
  bus.hold(bus.pending()[0], 'busy', 600, 1000)
  expect(held('b')[0].due).toBe(600)
  time = 600
  expect(bus.release()).toBe(0)
  const [expired] = bus.pending()
  expect(expired).toMatchObject({ reason: 'busy', due: 600, heldUntil: 600 })
  expect(bus.fail(expired, 'stayed busy')).toBe(true)
  expect(bus.fail(expired, 'stayed busy')).toBe(false)
  expect(held('b')).toEqual([{ event: 'event-1', state: 'failed', reason: 'stayed busy', due: 600, heldUntil: 600, retries: 0 }])

  bus.publish({ ...event, id: 'event-2' })
  bus.hold(bus.pending()[0], 'busy', 900, 50)
  bus.unsubscribe(edge.id)
  expect(held('b')[1]).toMatchObject({ state: 'failed', reason: 'unsubscribed' })
  expect(bus.release()).toBe(0)
})

it('adds the hold deadline to a delivery table created by an earlier version', () => {
  db.close()
  db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE local_events (id TEXT PRIMARY KEY NOT NULL, scope TEXT NOT NULL, source TEXT NOT NULL,
      topic TEXT NOT NULL, resultRef TEXT NOT NULL, orphanedAt INTEGER);
    CREATE TABLE local_event_deliveries (
      rowId INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL REFERENCES local_events(id), sub TEXT NOT NULL,
      target TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'claimed', 'failed')),
      attempt TEXT, reason TEXT, due INTEGER NOT NULL, retries INTEGER NOT NULL DEFAULT 0, finishedAt INTEGER,
      UNIQUE (event, sub));
    INSERT INTO local_events (id, scope, source, topic, resultRef) VALUES ('event-1', 'work', 'a', 'done', 'result-1');
    INSERT INTO local_event_deliveries (event, sub, target, reason, due, retries) VALUES ('event-1', 'ab', 'b', 'busy', 160, 1);`)
  bus = openBus()
  bus = openBus()
  bus.subscribe(edge)
  // An earlier backoff is an ordinary retry. Only a hold sets a deadline.
  expect(bus.release()).toBe(0)
  time = 160
  const [earlier] = bus.pending()
  expect(earlier).toMatchObject({ reason: 'busy', due: 160, retries: 1, heldUntil: null })
  bus.hold(earlier, 'busy', 900, 50)
  expect(held('b')).toEqual([{ event: 'event-1', state: 'pending', reason: 'busy', due: 200, heldUntil: 900, retries: 1 }])
})

it('keeps held deliveries out of due reads, holds by row and releases one target through its pending index', () => {
  bus.subscribe(edge)
  bus.subscribe({ ...edge, id: 'ac', target: 'c' })
  db.exec(`WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM n WHERE i < 10000)
    INSERT INTO local_events (id, scope, source, topic, resultRef)
    SELECT 'held-' || i, 'work', 'a', 'done', 'held' FROM n;
    INSERT INTO local_event_deliveries (event, sub, target, reason, due, heldUntil)
    SELECT id, 'ac', 'c', 'busy', 400, 100000 FROM local_events WHERE id LIKE 'held-%';`)
  bus.publish(event)
  const changes = db.prepare('SELECT total_changes() AS n')
  const writes = vi.spyOn(StatementSync.prototype, 'run')
  const gets = vi.spyOn(StatementSync.prototype, 'get')
  const reads = vi.spyOn(StatementSync.prototype, 'all')
  // Before their next check the drain reads only what is due.
  const due = bus.pending(16)
  expect(due.map(row => [row.event, row.target])).toEqual([[event.id, 'b'], [event.id, 'c']])
  expect(bus.nextDue()).toBe(100)
  expect(reads).toHaveBeenCalledTimes(1)
  expect(gets).toHaveBeenCalledTimes(1)
  expect(writes).not.toHaveBeenCalled()

  let before = Number(changes.get()?.n)
  bus.hold(due[0], 'busy', 90000, 500)
  bus.hold(due[1], 'busy', 90000, 500)
  expect(writes).toHaveBeenCalledTimes(2)
  expect(Number(changes.get()?.n) - before).toBe(2)
  expect(held('b').map(row => row.due)).toEqual([500])
  expect(bus.history('c', 1)[0].due).toBe(500)

  time = 200
  before = Number(changes.get()?.n)
  expect(bus.release('b')).toBe(1)
  expect(bus.release('b')).toBe(0)
  expect(writes).toHaveBeenCalledTimes(4)
  expect(Number(changes.get()?.n) - before).toBe(1)
  expect(plan(reads.mock.contexts[0] as StatementSync, reads.mock.calls[0] as SQLInputValue[]))
    .toContain('SEARCH d USING INDEX local_event_due (due<?)')
  expect(plan(writes.mock.contexts[0] as StatementSync, writes.mock.calls[0] as SQLInputValue[]))
    .toBe('SEARCH local_event_deliveries USING INTEGER PRIMARY KEY (rowid=?)')
  const released = plan(writes.mock.contexts[2] as StatementSync, writes.mock.calls[2] as SQLInputValue[])
  expect(released).toContain('USING INDEX local_event_pending_sub (sub=?)')
  expect(released).toMatch(/SEARCH local_event_subscriptions USING (COVERING )?INDEX local_event_target \(target=\?\)/)
  expect(released).not.toMatch(/SCAN /)

  // One read tells a delivery whether an earlier one to its target is held for a reason.
  const asked = gets.mock.calls.length
  expect(bus.heldBefore(due[1], 'busy')).toBe(true)
  expect(bus.heldBefore(due[1], 'source')).toBe(false)
  expect(bus.heldBefore(due[0], 'busy')).toBe(false)
  expect(gets).toHaveBeenCalledTimes(asked + 3)
  expect(writes).toHaveBeenCalledTimes(4)
  const earlier = plan(gets.mock.contexts[asked] as StatementSync, gets.mock.calls[asked] as SQLInputValue[])
  expect(earlier).toContain('USING INDEX local_event_pending_sub (sub=? AND rowid<?)')
  expect(earlier).toMatch(/SEARCH local_event_subscriptions USING (COVERING )?INDEX local_event_target \(target=\?\)/)
  expect(earlier).not.toMatch(/SCAN /)
  expect(db.prepare("SELECT count(*) AS n FROM local_event_deliveries WHERE sub = 'ac' AND due = 400").get()?.n).toBe(10000)
})
