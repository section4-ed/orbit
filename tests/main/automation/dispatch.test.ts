// @vitest-environment node
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { EventDelivery } from '../../../src/main/agents/eventDelivery'
import { consume, eventBus, listen, publishPrivate, route } from '../../../src/main/automation/dispatch'
import { localSource } from '../../../src/main/automation/subscriptions'
import { directoryIdentity } from '../../../src/main/paths'
import { openDb, transaction } from '../../../src/main/store/db'
import { openPending, setRunExtraFolders } from '../../../src/main/store/runs'
import { RunSupervisor } from '../../../src/main/supervisor'
import { FakeAdapter } from '../../../src/main/providers/fake'
import { msg } from '../helpers'

function supervisor(db: ReturnType<typeof openDb>) {
  return new RunSupervisor(db, {
    claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'),
    copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot'),
  }, () => {})
}

function fixture() {
  const db = openDb(':memory:')
  onTestFinished(() => db.close())
  return db
}

it('separates private routes and commits the consumer write exactly once, including after rollback', () => {
  const db = fixture()
  const wake = vi.fn()
  listen(db, wake)
  const send = () => publishPrivate(db, 'session.turn.completed', 'fixture', 'ref')
  expect(() => transaction(db, () => { send(); throw Error('rollback') })).toThrow()
  expect(wake).not.toHaveBeenCalled()
  send()
  send()
  expect(wake).toHaveBeenCalledTimes(1)
  const bus = eventBus(db)
  const [row] = bus.pending()
  const write = vi.fn()
  expect(route(row!)).toBe('tasks')
  expect(() => consume(db, row!, 'plan', write)).toThrow(/consumer/)
  expect(() => route({ ...row!, target: 'plan' })).toThrow()
  expect(() => route({ ...row!, topic: 'plugin.cards.changed' })).toThrow()
  consume(db, { ...row!, resultRef: 'swapped' }, 'tasks', write)
  expect(write).not.toHaveBeenCalled()
  expect(() => consume(db, row!, 'tasks', () => { throw Error('disk') })).toThrow('disk')
  expect(bus.pending()).toHaveLength(1)
  consume(db, row!, 'tasks', write)
  consume(db, row!, 'tasks', write)
  expect(write).toHaveBeenCalledExactlyOnceWith(db, 'ref')
  expect(bus.nextDue()).toBeNull()
})

it('publishes only changed session scope and new attention requests without prompts or paths', async () => {
  const db = fixture()
  const root = mkdtempSync(join(tmpdir(), 'orbit-events-'))
  const folder = join(root, 'project')
  mkdirSync(folder)
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const run = await supervisor(db).startRun('claude', msg('Synthetic task'), { folder })
  const bus = eventBus(db)
  const wake = vi.fn()
  listen(db, wake)
  for (const topic of ['session.attention.required', 'project.changed']) {
    for (const scope of [directoryIdentity(folder)!, 'other']) bus.subscribe({
      id: topic + scope, scope, source: 'run:' + run.id, topic, target: 'bell:briefing',
    })
  }
  for (let i = 0; i < 3; i++) {
    setRunExtraFolders(db, run.id, ['/fixture/extra'])
    openPending(db, run.id, { providerRequestId: 'example', kind: 'question', prompt: 'Private question' })
  }
  expect(wake).toHaveBeenCalledTimes(2)
  expect(bus.pending().map(row => row.topic)).toEqual(['project.changed', 'session.attention.required'])
  expect(JSON.stringify(bus.pending())).not.toMatch(/Private question|fixture\/extra/)
  for (const delivery of bus.pending()) {
    expect(route(delivery)).toBe('notification.create')
    expect(() => route({ ...delivery, target: 'agent' })).toThrow()
  }
  const source = 'run:' + run.id
  expect(localSource(db, 'project.changed', source)).toBe(folder)
  renameSync(folder, folder + '-original')
  mkdirSync(folder)
  expect(localSource(db, 'project.changed', source)).toBeUndefined()
  for (const topic of ['session.attention.required', 'project.changed'])
    bus.subscribe({ id: 'replacement' + topic, scope: directoryIdentity(folder)!, source, topic, target: 'bell:briefing' })
  setRunExtraFolders(db, run.id, [])
  openPending(db, run.id, { providerRequestId: 'next', kind: 'question', prompt: 'Private question' })
  expect(wake).toHaveBeenCalledTimes(2)
})

it('binds a session to the folder actually entered after run creation and refuses a restored lookalike', async () => {
  const db = fixture()
  const root = mkdtempSync(join(tmpdir(), 'orbit-launch-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const folder = join(root, 'project')
  mkdirSync(folder)
  const run = await supervisor(db).startRun('claude', msg('Synthetic task'), { folder, onCreated: created => {
    expect(localSource(db, 'project.changed', 'run:' + created.id)).toBeUndefined()
    renameSync(folder, folder + '-original')
    mkdirSync(folder)
  } })
  const source = 'run:' + run.id
  expect(localSource(db, 'project.changed', source)).toBe(folder)
  renameSync(folder, folder + '-replacement')
  renameSync(folder + '-original', folder)
  expect(localSource(db, 'project.changed', source)).toBeUndefined()
})

it('recovers exhausted local intake once per startup within retention and prunes abandoned private payloads', async () => {
  const db = fixture()
  let now = Date.now()
  const send = vi.fn(async () => true)
  const dispatcher = new EventDelivery(db, () => now, () => false, send, vi.fn(), vi.fn(), vi.fn(), vi.fn())
  onTestFinished(() => dispatcher.stop())
  const bus = dispatcher.bus
  const count = () => db.prepare('SELECT id FROM task_turn_results').all().length
  for (const id of ['ready', 'delayed', 'damaged']) {
    db.prepare('INSERT INTO task_turn_results VALUES (?, ?)').run(id, id === 'ready' ? '{"inputs":[],"queuedAt":1}' : '{')
    publishPrivate(db, 'session.turn.completed', id, id)
  }
  bus.subscribe({ id: 'public', topic: 'agent.run.failed', source: 'a', target: 'b', scope: 'project' })
  bus.publish({ id: 'agent', topic: 'agent.run.failed', source: 'a', resultRef: 'ref', scope: 'project' })
  for (let i = 0; i < 4; i++) {
    for (const row of bus.pending()) bus.defer(row, 'Local intake failed.', 1)
    now++
  }
  expect(bus.nextDue()).toBeNull()
  dispatcher.start()
  await vi.waitFor(() => expect(bus.nextDue()).toBeNull())
  expect(send).not.toHaveBeenCalled()
  expect(count()).toBe(2)
  expect(bus.history('tasks').map(row => [row.state, row.retries])).toEqual([['failed', 4], ['failed', 4], ['claimed', 4]])
  dispatcher.stop()
  now += 4 * 86_400_000
  db.prepare("UPDATE task_turn_results SET payload = ? WHERE id = 'delayed'").run('{"inputs":[],"queuedAt":1}')
  dispatcher.start()
  await vi.waitFor(() => expect(bus.nextDue()).toBeNull())
  expect(bus.history('tasks').map(row => [row.state, row.retries])).toEqual([['failed', 5], ['claimed', 5], ['claimed', 4]])
  expect(count()).toBe(1)
  dispatcher.stop()
  now += 2 * 86_400_000
  dispatcher.start()
  // Simulate a quit after recovery but before the scheduled drain.
  dispatcher.stop()
  expect(bus.pending()).toMatchObject([{ retries: 6 }])
  now += 2 * 86_400_000
  const claim = vi.spyOn(bus, 'claim')
  dispatcher.start()
  await vi.waitFor(() => expect(bus.nextDue()).toBeNull())
  expect(claim).not.toHaveBeenCalled()
  expect(count()).toBe(0)
  expect(send).not.toHaveBeenCalled()
})

it('rejects a recovered claim if a private read crosses the retention deadline', () => {
  const db = fixture()
  let now = Date.now()
  const bus = eventBus(db, () => now)
  publishPrivate(db, 'session.turn.completed', 'example', 'ref')
  for (let i = 0; i < 4; i++) bus.defer(bus.pending()[0]!, 'unavailable', 0)
  expect(bus.recoverUnclaimed('internal:session.turn.completed', 'unavailable')).toBe(1)
  const row = bus.pending()[0]!
  const write = vi.fn()
  now += 7 * 86_400_000
  consume(db, row, 'tasks', write)
  expect(write).not.toHaveBeenCalled()
  expect(bus.history('tasks')[0]).toMatchObject({ state: 'failed', attempt: null })
})

it('does not spend an intake retry when shutdown interrupts preparation', async () => {
  const db = fixture()
  const prepare = vi.fn(async () => { dispatcher.stop(); throw Error('shutdown') })
  const dispatcher: EventDelivery = new EventDelivery(db, Date.now, () => false, vi.fn(), vi.fn(), vi.fn(), vi.fn(), prepare)
  publishPrivate(db, 'calendar.snapshot.ready', 'example', 'ref')
  dispatcher.start()
  await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(1))
  expect(dispatcher.bus.pending()).toMatchObject([{ retries: 0, state: 'pending' }])
})
