// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import { StatementSync, type DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import { sessionRefKey } from '../../../src/shared/board'
import { runLink } from '../../../src/shared/orbitLinks'
import { boardProjection } from '../../../src/main/boardProjection'
import { answerStartProposal, managedRequests, onComposerRequests, proposeStart, startProposals, type Pending } from '../../../src/main/managedRequests'
import { mobileAlerts } from '../../../src/main/mobile/alerts'
import { mobileDisplay, mobileSummary } from '../../../src/main/mobile/home'
import { Reminders } from '../../../src/main/reminders'
import { transaction } from '../../../src/main/store/db'
import { appendEvent, createRun, getRun, setGeneratedTitle, setRunStatus } from '../../../src/main/store/runs'
import { addBlocker, clearBlocker, sessionBlockers } from '../../../src/main/store/sessionBlockers'
import { renameInOrbit } from '../../../src/main/store/sessionTitles'
import { pilot } from './host'

const hex = /^[0-9a-f]{64}$/
const registration = { pushToken: 'ab'.repeat(32), pushSubscription: randomUUID().toUpperCase() }

async function setup() {
  const h = await pilot()
  onTestFinished(h.dispose)
  const deps = { ...h.deps, claude: { currentRequest: () => undefined } }
  const alerts = mobileAlerts(deps, 'phone')
  return { ...h, deps, alerts, read: () => JSON.parse(alerts.summary().explore) }
}

it('only adds Copilot to background summaries after the foreground phone offers support and the Mac opts in', async () => {
  const h = await setup()
  let extended = false
  const deps = { ...h.deps, extended: () => extended }
  const display = vi.fn(mobileDisplay(deps))
  const alerts = mobileAlerts(deps, 'phone', display)
  alerts.foreground({ includeCopilot: true })
  extended = true
  alerts.foreground({})
  alerts.summary()
  alerts.foreground({ includeCopilot: true })
  alerts.summary()
  extended = false
  alerts.summary()
  expect(display.mock.calls.map(call => call[1])).toEqual([false, false, false, true, true, false])
})

function reminderFixture(db: DatabaseSync) {
  return db.prepare(`INSERT INTO session_notices (link, title, body, session, created_at, reminder_id)
    VALUES (?, 'Reminder', 'Private reminder body', 'Private session title', ?, ?)`)
}

it('returns only opaque status and keeps foreground links compatible and scoped to the original peer', async () => {
  const h = await setup()
  const [{ session }] = mobileSummary(h.deps)
  const run = getRun(h.deps.db, h.runId)!
  const { explore } = h.alerts.summary()
  const summary = JSON.parse(explore)
  const item = { key: expect.stringMatching(hex), state: 'idle', event: expect.stringMatching(hex),
    at: expect.any(Number) }
  expect(summary).toEqual({
    working: 0, needsYou: 0, completed: 1, failed: 0, agentAttention: 0, items: [item],
    available: false, registeredDevice: false, registeredActivity: false, failedPush: false,
  })
  for (const privateValue of [session, run.id, run.folder, run.nativeRef!, run.title, 'Two checks failed']) {
    expect(explore).not.toContain(privateValue)
  }
  const key = createHash('sha256').update(JSON.stringify(['phone', session])).digest('hex')
  expect(summary.items[0].key).toBe(key)
  const foreground = h.alerts.foreground({ session: key, id: session })
  expect(foreground.session).toBe(session)
  expect(JSON.parse(foreground.explore)).toEqual({ ...summary, viewing: key })
  const other = mobileAlerts(h.deps, 'another phone')
  expect(other.foreground({ session: key }).session).toBeUndefined()
  expect(JSON.parse(other.summary().explore).items[0].key).not.toBe(key)
  expect(mobileAlerts(h.deps, 'phone').summary()).toEqual(h.alerts.summary())
})

it('uses only sanitized stored titles and reuses them on unchanged foreground and background polls', async () => {
  const h = await setup()
  const { db } = h.deps
  const run = getRun(db, h.runId)!
  renameInOrbit(db, run.provider, run.nativeRef!, '  Weekly\n \u202eReview  ')
  setGeneratedTitle(db, run.id, 'Safe generated title')
  const board = boardProjection(db, () => ({}))
  const deps = { ...h.deps, displayBoard: board }
  const display = mobileDisplay(deps)
  const { run: projected } = display().runs[0]!
  const title = projected.sessionTitle
  const saved = vi.fn(() => title)
  Object.defineProperty(projected, 'sessionTitle', { get: saved, configurable: true })
  const alerts = mobileAlerts(deps, 'phone', display)
  const subscription = registration.pushSubscription
  const enable = { notificationTitles: true, pushSubscription: subscription }
  const read = (reply: { explore: string }) => JSON.parse(reply.explore).items[0]
  const baseline = read(alerts.foreground({ pushSubscription: subscription }))
  expect(baseline).not.toHaveProperty('title')
  expect(read(alerts.foreground({ ...enable, pushSubscription: 'invalid' }))).toEqual(baseline)
  expect(read(alerts.foreground({ ...enable, notificationTitles: 'true' }))).toEqual(baseline)
  expect(saved).not.toHaveBeenCalled()
  const named = { ...baseline, title: 'Weekly Review' }
  expect(read(alerts.foreground(enable))).toEqual(named)
  expect(read(alerts.summary(subscription))).toEqual(named)
  expect(read(alerts.summary(randomUUID()))).toEqual(baseline)
  expect(read(alerts.summary())).toEqual(baseline)
  expect(read(alerts.foreground(enable))).toEqual(named)
  expect(saved).toHaveBeenCalledTimes(1)

  const time = vi.spyOn(Date, 'now')
  onTestFinished(() => time.mockRestore())
  const start = Date.now()
  const hour = 60 * 60 * 1000
  time.mockReturnValue(start + 23 * hour)
  expect(read(alerts.foreground(enable))).toEqual(named)
  time.mockReturnValue(start + 46 * hour)
  expect(read(alerts.summary(subscription))).toEqual(named)
  time.mockReturnValue(start + 47 * hour)
  expect(read(alerts.summary(subscription))).toEqual(baseline)
  expect(saved).toHaveBeenCalledTimes(1)

  renameInOrbit(db, run.provider, run.nativeRef!, '/synthetic/private/project')
  board.changed({ kind: 'sessions', runIds: [run.id] })
  expect(read(alerts.foreground(enable))).toEqual({ ...baseline, title: 'Safe generated title' })
  setGeneratedTitle(db, run.id, 'relative\\private\\file')
  board.changed({ kind: 'sessions', runIds: [run.id] })
  expect(read(alerts.summary(subscription))).toEqual(baseline)
  expect(read(alerts.foreground({ ...enable, notificationTitles: false }))).toEqual(baseline)
  expect(read(alerts.summary(subscription))).toEqual(baseline)
})

function addOlderSessions(db: DatabaseSync, folder: string, at: number) {
  db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 210)
    INSERT INTO runs(id, instruction, provider, native_ref, status, folder, permission_profile, started_at)
    SELECT 'sample-' || i, 'Example', 'codex', 'ref-' || i, 'idle', ?, 'auto', ? - i FROM n`).run(folder, at)
}

it('alerts only for top-level completions while keeping child attention, reminders and Live Activity counts', async () => {
  const h = await setup()
  const { db, supervisor } = h.deps
  const parent = getRun(db, h.runId)!
  const start = (parentRef: string) => supervisor.startRun('codex', { text: 'Review', images: [] }, { folder: h.root, parentRef })
  const child = await start(sessionRefKey(parent.provider, parent.nativeRef!))
  const nested = await start(sessionRefKey(child.provider, child.nativeRef!))
  h.agent.emit(parent.id, { type: 'turn.started' })
  setGeneratedTitle(db, parent.id, 'Weekly review')
  setGeneratedTitle(db, child.id, 'Check totals')
  const board = boardProjection(db, () => ({}))
  let revision = 0
  const alerts = mobileAlerts({ ...h.deps, displayBoard: board }, 'phone', undefined, () => revision)
  const options = { pushSubscription: registration.pushSubscription, notificationTitles: true }
  const initial = JSON.parse(alerts.foreground(options).explore)
  expect(initial.working).toBe(3)
  const read = () => JSON.parse(alerts.summary(options.pushSubscription).explore)

  h.codex.emit(child.id, { type: 'turn.completed' })
  h.codex.emit(nested.id, { type: 'request.opened', kind: 'question', prompt: {}, providerRequestId: 'question' })
  board.changed({ kind: 'sessions', runIds: [child.id, nested.id] })
  const waiting = read()
  expect(waiting).toMatchObject({ working: 1, completed: 1, needsYou: 1 })
  expect(waiting.items.map((item: { state: string }) => item.state).sort()).toEqual(['needsYou', 'working', 'working'])

  h.codex.emit(nested.id, { type: 'request.closed', providerRequestId: 'question' })
  h.codex.emit(nested.id, { type: 'turn.completed' })
  h.agent.emit(parent.id, { type: 'turn.completed' })
  reminderFixture(db).run(runLink(child)!, Date.now(), 'child-reminder')
  revision++
  board.changed({ kind: 'sessions', runIds: [parent.id, nested.id] })
  const finished = read()
  expect(finished).toMatchObject({ working: 0, completed: 3, needsYou: 0 })
  expect(finished.items.filter((item: { state: string }) => item.state !== 'working')).toMatchObject([
    { state: 'idle', title: 'Weekly review' },
  ])
  expect(finished.reminders).toHaveLength(1)
  const session = finished.reminders[0].session
  expect(alerts.foreground({ ...options, session }).session?.split(':')[0]).toBe(child.id)
  expect(JSON.parse(alerts.foreground(options).explore)).toEqual(finished)

  // A follow-up interrupted between polls has no event timestamp. iOS needs the previous key to alert.
  const visible = { key: session, state: 'working', event: expect.stringMatching(hex) }
  expect(finished.items).toContainEqual(visible)
  // A recent side session must keep its place even when older sessions fill the alert limit.
  addOlderSessions(db, h.root, Date.parse(parent.startedAt))
  const busy = h.read()
  expect(busy.items).toHaveLength(200)
  expect(busy.items).toContainEqual(visible)
  setRunStatus(db, child.id, 'running', { allowTerminal: true })
  setRunStatus(db, child.id, 'interrupted')
  expect(h.read().items).toContainEqual({ key: session, state: 'failed', event: expect.stringMatching(hex) })
})

it('advances events across an unseen complete turn and consecutive questions', async () => {
  const h = await setup()
  const initial = h.read().items[0]
  h.agent.emit(h.runId, { type: 'turn.started' })
  h.agent.emit(h.runId, { type: 'turn.completed' })
  const completed = h.read().items[0]
  expect(completed).toMatchObject({ key: initial.key, state: 'idle' })
  expect(completed.event).not.toBe(initial.event)

  const question = (providerRequestId: string) => ({ type: 'request.opened' as const, kind: 'question' as const,
    prompt: { text: 'Private question' }, providerRequestId })
  h.agent.emit(h.runId, question('first-question'))
  const first = h.read().items[0]
  expect(first).toMatchObject({ key: initial.key, state: 'needsYou' })
  h.agent.emit(h.runId, { type: 'request.closed', providerRequestId: 'first-question' })
  h.agent.emit(h.runId, question('second-question'))
  const second = h.read().items[0]
  expect(second).toMatchObject({ key: initial.key, state: 'needsYou' })
  expect(second.event).not.toBe(first.event)
  h.agent.emit(h.runId, { type: 'heartbeat' })
  expect(h.read().items[0]).toEqual(second)
  expect(h.alerts.summary().explore).not.toMatch(/Private question|first-question|second-question/)
})

it('uses the first completion time per turn and distinguishes later turns between samples', async () => {
  const h = await setup()
  const { db } = h.deps
  const clock = vi.spyOn(Date, 'now')
  try {
    clock.mockReturnValue(1_765_000_000_111)
    h.agent.emit(h.runId, { type: 'turn.started' })
    h.agent.emit(h.runId, { type: 'turn.completed' })
    const completed = h.read().items[0]
    expect(completed).toMatchObject({ state: 'idle', at: 1_765_000_000_111 })

    clock.mockReturnValue(1_765_000_000_222)
    h.agent.emit(h.runId, { type: 'turn.completed' })
    expect(h.read().items[0]).toEqual(completed)

    // A new send also identifies a turn if it ends before a provider start is stored.
    clock.mockReturnValue(1_765_000_000_333)
    appendEvent(db, h.runId, { type: 'message', role: 'user', text: 'Private send', final: true })
    h.agent.emit(h.runId, { type: 'turn.completed' })
    h.agent.emit(h.runId, { type: 'turn.started' })
    h.agent.emit(h.runId, { type: 'turn.completed' })
    const later = h.read().items[0]
    expect(later).toMatchObject({ key: completed.key, state: 'idle', at: 1_765_000_000_333 })
    expect(later.event).not.toBe(completed.event)

    appendEvent(db, h.runId, { type: 'message', role: 'user', text: 'Private send again', final: true })
    h.agent.emit(h.runId, { type: 'turn.completed' })
    expect(h.read().items[0]).toMatchObject({ key: completed.key, at: later.at })
    expect(h.read().items[0].event).not.toBe(later.event)
  } finally { clock.mockRestore() }
})

it('reports actual replay times on unseen terminal cards and omits unknown replay times', async () => {
  const h = await setup()
  const actual = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()
  h.agent.emit(h.runId, { type: 'turn.started', replayed: true })
  h.agent.emit(h.runId, { type: 'turn.completed', completedAt: actual, replayed: true })
  expect(h.read().items[0]).toMatchObject({ state: 'idle', at: Date.parse(actual) })
  h.agent.emit(h.runId, { type: 'turn.started', replayed: true })
  h.agent.emit(h.runId, { type: 'turn.completed', replayed: true })
  expect(h.read().items[0]).not.toHaveProperty('at')
  h.agent.emit(h.runId, { type: 'turn.started', replayed: true })
  h.agent.emit(h.runId, { type: 'run.failed', completedAt: actual, message: 'Private failure', replayed: true })
  expect(h.read().items[0]).toMatchObject({ state: 'failed', at: Date.parse(actual) })
  expect(h.alerts.summary().explore).not.toContain('Private failure')

  const { db } = h.deps
  setRunStatus(db, h.runId, 'running', { allowTerminal: true })
  h.agent.emit(h.runId, { type: 'turn.started', replayed: true })
  h.agent.emit(h.runId, { type: 'run.failed', message: 'Private failure without time', replayed: true })
  expect(h.read().items[0]).toMatchObject({ state: 'failed' })
  expect(h.read().items[0]).not.toHaveProperty('at')
  setRunStatus(db, h.runId, 'running', { allowTerminal: true })
  h.agent.emit(h.runId, { type: 'turn.started' })
  setRunStatus(db, h.runId, 'failed')
  expect(h.read().items[0]).toMatchObject({ state: 'failed', at: Date.parse(getRun(db, h.runId)!.endedAt!) })
})

it('advances for a new request or turn without re-alerting when one of two requests closes', async () => {
  const h = await setup()
  const open = (providerRequestId: string) => h.agent.emit(h.runId,
    { type: 'request.opened', kind: 'approval', prompt: {}, providerRequestId })
  const close = (providerRequestId: string) => h.agent.emit(h.runId, { type: 'request.closed', providerRequestId })
  h.agent.emit(h.runId, { type: 'turn.started' })
  open('old')
  const first = h.read().items[0]
  open('transient')
  close('transient')
  expect(h.read().items[0]).toEqual(first)
  open('new')
  const both = h.read().items[0]
  expect(both).toMatchObject({ key: first.key, state: 'needsYou' })
  expect(both.event).not.toBe(first.event)
  open('old')
  expect(h.read().items[0]).toEqual(both)
  close('new')
  expect(h.read().items[0]).toEqual(both)
  h.agent.emit(h.runId, { type: 'turn.started' })
  expect(h.read().items[0]).toMatchObject({ key: first.key, state: 'needsYou' })
  expect(h.read().items[0].event).not.toBe(both.event)
})

it('uses the projected review state and sends a single attention item for outstanding proposals on the same card', async () => {
  const h = await setup()
  const { db } = h.deps
  const projection = boardProjection(db, () => ({}))
  const changed = (id = h.runId) => projection.changed({ kind: 'sessions', runIds: [id] })
  onComposerRequests(db, changed)
  const alerts = mobileAlerts({ ...h.deps, displayBoard: projection }, 'phone')
  const read = () => JSON.parse(alerts.summary().explore)
  h.agent.emit(h.runId, { type: 'turn.started' })
  expect(read()).toMatchObject({ working: 1, needsYou: 0, agentAttention: 0 })

  const abort = new AbortController()
  onTestFinished(() => abort.abort())
  const propose = () => proposeStart(db, h.runId, { provider: 'codex', model: 'fixture model',
    folder: h.root, task: 'Private side-session proposal' }, 60_000, abort.signal)
  const side = propose()
  const sideId = startProposals(db, h.runId)[0]!.id
  expect(projection.home().entries[0]?.row.managedReview).toBe(true)
  const first = read()
  expect(first).toMatchObject({ working: 0, needsYou: 1, agentAttention: 1 })
  expect(first.items).toEqual([{ key: expect.stringMatching(hex), state: 'needsYou', event: expect.stringMatching(hex), agent: true }])
  expect(alerts.foreground({ session: first.items[0].key }).session).toBe(mobileSummary(h.deps)[0]?.session)
  expect(alerts.summary().explore).not.toMatch(/Private side-session proposal|fixture model/)
  expect(alerts.summary().explore).not.toContain(sideId)

  const managed = managedRequests(db)
  managed.set(h.runId, { view: { id: 'fixture-managed-proposal' }, expiresAt: Date.now() + 60_000 } as Pending)
  changed()
  const both = read()
  expect(both).toMatchObject({ working: 0, needsYou: 1, agentAttention: 1 })
  expect(both.items[0]).toMatchObject({ state: 'needsYou', key: first.items[0].key })
  expect(both.items[0].event).not.toBe(first.items[0].event)
  expect(alerts.summary().explore).not.toContain('fixture-managed-proposal')
  expect(answerStartProposal(db, h.runId, sideId, false)).toBe(true)
  expect(await side).toBe('dismissed')
  expect(read()).toEqual(both)
  managed.delete(h.runId)
  changed()
  expect(read()).toMatchObject({ working: 1, needsYou: 0, agentAttention: 0 })

  db.prepare('UPDATE runs SET started_by_managed_agent = 1 WHERE id = ?').run(h.runId)
  h.agent.emit(h.runId, { type: 'request.opened', kind: 'question', prompt: {}, providerRequestId: 'agent-question' })
  changed()
  expect(read()).toMatchObject({ working: 0, needsYou: 1, agentAttention: 1, items: [{ agent: true, state: 'needsYou' }] })
  const hold = vi.spyOn(h.deps.supervisor, 'boardHolders').mockReturnValue({ terminals: new Set([h.runId]), codex: new Set() })
  onTestFinished(() => hold.mockRestore())
  expect(read()).toMatchObject({ working: 0, needsYou: 0, agentAttention: 0, items: [] })
  expect(alerts.foreground({ session: first.items[0].key }).session).toBeUndefined()
})

it('resolves reminders to an eligible session even if a newer run is outside the grant', async () => {
  const h = await setup()
  const { db } = h.deps
  const run = getRun(db, h.runId)!
  const view = mobileDisplay(h.deps)()
  const session = mobileSummary(h.deps)[0]!.session
  const newer = createRun(db, { instruction: 'Review', provider: run.provider, model: 'fixture', effort: null,
    permissionProfile: 'full', folder: h.root, nativeRef: run.nativeRef!, status: 'idle' })
  db.prepare('UPDATE runs SET started_at = ? WHERE id = ?').run(Date.now() + 1000, newer.id)
  reminderFixture(db).run(runLink(run)!, Date.now(), 'fixture-reminder')
  const alerts = mobileAlerts(h.deps, 'phone', () => view, () => 1)
  const [reminder] = JSON.parse(alerts.summary().explore).reminders
  expect(alerts.foreground({ session: reminder.session }).session).toBe(session)
})

it('returns only recent typed reminder deliveries for eligible sessions and reuses the Bell read', async () => {
  const h = await setup()
  const { db } = h.deps
  const projection = boardProjection(db, () => ({}))
  const deps = { ...h.deps, displayBoard: projection }
  let revision: number | undefined
  const alerts = mobileAlerts(deps, 'phone', undefined, () => revision)
  const read = () => JSON.parse(alerts.summary().explore)
  const run = getRun(db, h.runId)!
  const url = runLink(run)!
  const now = Math.floor(Date.now() / 60_000) * 60_000
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now - 60_000)
  const reminders = new Reminders(db, () => {})
  onTestFinished(() => { reminders.stop(); clock.mockRestore() })
  const instant = new Date(now).toISOString()
  const delivered = JSON.parse(reminders.call({ ...run, nativeRef: run.nativeRef! }, {
    action: 'set', date: instant.slice(0, 10), time: instant.slice(11, 16), timeZone: 'UTC', message: 'Private reminder body',
  }))
  clock.mockReturnValue(now)
  reminders.wake()

  const add = reminderFixture(db)
  add.run(url, now - 3_600_001, 'fixture-expired-reminder')
  add.run(url, now, null)
  add.run('orbit://session/claude/another-session', now, 'fixture-out-of-scope-reminder')

  const all = vi.spyOn(StatementSync.prototype, 'all')
  onTestFinished(() => all.mockRestore())
  const reads = () => all.mock.contexts.filter(s => (s as StatementSync).sourceSQL.includes('SELECT reminder_id')).length
  const iterate = vi.spyOn(StatementSync.prototype, 'iterate')
  onTestFinished(() => iterate.mockRestore())
  const owners = () => iterate.mock.contexts.filter(s => (s as StatementSync).sourceSQL.includes('SELECT id FROM runs WHERE provider = ? AND native_ref = ?')).length
  expect(read()).not.toHaveProperty('reminders')
  expect(reads()).toBe(0)
  expect(owners()).toBe(0)
  revision = 1
  const summary = read()
  expect(summary).toMatchObject({ completed: 1, needsYou: 0, reminders: [{
    key: expect.stringMatching(hex), session: summary.items[0].key, at: now,
  }] })
  const [due] = summary.reminders
  expect(due.key).not.toBe(due.session)
  expect(due.key).toBe(createHash('sha256').update(JSON.stringify(['phone', 'reminder', delivered.id])).digest('hex'))
  expect(alerts.summary()).not.toHaveProperty('session')
  expect(alerts.summary().explore).not.toContain(delivered.id)
  expect(alerts.summary().explore).not.toMatch(/Private reminder body|Private session title|orbit:\/\//)
  const target = alerts.foreground({ session: due.session })
  expect(target.session).toBe(mobileSummary(deps)[0]?.session)
  expect(JSON.parse(target.explore)).toEqual(summary)
  expect(read()).toEqual(summary)
  expect(reads()).toBe(1)
  projection.changed({ kind: 'sessions', runIds: [h.runId] })
  expect(read().reminders).toEqual([due])
  expect(reads()).toBe(1)
  expect(owners()).toBe(0)

  const other = mobileAlerts(deps, 'another phone', undefined, () => revision)
  expect(other.foreground({ session: due.session }).session).toBeUndefined()
  const otherDue = JSON.parse(other.summary().explore).reminders[0]
  expect(otherDue.key).not.toBe(due.key)
  expect(otherDue.session).not.toBe(due.session)

  clock.mockReturnValue(now + 3_600_000)
  expect(read().reminders).toEqual([])
  expect(reads()).toBe(2)
  add.run(url, Date.now(), 'fixture-next-reminder')
  revision++
  expect(read().reminders).toEqual([{ key: expect.stringMatching(hex), session: due.session, at: Date.now() }])
  expect(reads()).toBe(3)
  const hold = vi.spyOn(h.deps.supervisor, 'boardHolders').mockReturnValue({ terminals: new Set([h.runId]), codex: new Set() })
  onTestFinished(() => hold.mockRestore())
  expect(read().reminders).toEqual([])
  expect(alerts.foreground({ session: due.session }).session).toBeUndefined()
  expect(reads()).toBe(3)
  revision = undefined
  expect(read()).not.toHaveProperty('reminders')
  expect(reads()).toBe(3)
})

it('caps item count and reply size while counting every eligible card and keeping active cards visible', async () => {
  const h = await setup()
  const { db } = h.deps
  const card = (nativeRef: string, status: 'running' | 'idle' | 'failed') => createRun(db, {
    instruction: 'Private '.repeat(1000), provider: 'claude', model: 'test', effort: null,
    fast: false, permissionProfile: 'auto', folder: h.root, nativeRef, status,
  })
  const busy = transaction(db, () => {
    const busy = card('active', 'running')
    db.prepare('UPDATE runs SET last_event_at = 1 WHERE id = ?').run(busy.id)
    const failed = card('failed', 'failed')
    appendEvent(db, failed.id, { type: 'run.failed', message: 'Private failure' })
    for (let i = 0; i < 201; i++) {
      const ended = card('idle-' + i, 'idle')
      setGeneratedTitle(db, ended.id, '"🧪☃'.repeat(60))
      appendEvent(db, ended.id, { type: 'turn.completed' })
    }
    const reminders = reminderFixture(db)
    const url = runLink(busy)!
    for (let i = 0; i < 50; i++) reminders.run(url, Date.now(), `fixture-reminder-${i}`)
    return busy
  })
  const deps = { ...h.deps, displayBoard: boardProjection(db, () => ({})) }
  const session = mobileSummary(deps).find(card => card.session.startsWith(busy.id + ':'))!.session
  const alerts = mobileAlerts(deps, 'phone', undefined, () => 1)
  const result = alerts.foreground({ id: session })
  const { items, viewing, ...counts } = JSON.parse(result.explore)
  expect(counts).toMatchObject({ working: 1, needsYou: 0, completed: 202, failed: 1 })
  expect(counts.reminders).toHaveLength(50)
  expect(new Set(counts.reminders.map((item: { key: string }) => item.key)).size).toBe(50)
  expect(items).toHaveLength(200)
  expect(items[0]).toMatchObject({ key: viewing, state: 'working' })
  expect(items.slice(1).every((item: { at?: number }) => typeof item.at === 'number')).toBe(true)
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(64 * 1024)
  const address = 'synthetic-address' + '"🧪'.repeat(500)
  const titled = alerts.foreground({ id: session, session: viewing, notificationTitles: true,
    pushSubscription: registration.pushSubscription }, address)
  expect(titled).toMatchObject({ address, session })
  const { items: titledItems, ...titledCounts } = JSON.parse(titled.explore)
  expect(titledCounts).toEqual({ ...counts, viewing })
  expect(titledItems.map(({ title: _title, ...item }: { title?: string }) => item)).toEqual(items)
  const titles = titledItems.flatMap(({ title }: { title?: string }) => title ? [title] : [])
  expect(titles.length).toBeGreaterThan(0)
  expect(titles.length).toBeLessThan(198)
  expect(titles.every((title: string) => Buffer.byteLength(title) <= 120 && !title.includes('\uFFFD'))).toBe(true)
  expect(Buffer.byteLength(JSON.stringify(titled))).toBeLessThan(64 * 1024)
  const background = alerts.summary(registration.pushSubscription)
  expect(JSON.parse(background.explore).items.map(({ title: _title, ...item }: { title?: string }) => item)).toEqual(items)
  expect(Buffer.byteLength(JSON.stringify(background))).toBeLessThan(64 * 1024)
})


it('reads only the changed event or newly selected item across foreground and background samples', async () => {
  const h = await setup()
  const { db } = h.deps
  // The replay below targets the first alert. Keep every filler older even if setup yielded.
  const at = Date.parse(getRun(db, h.runId)!.startedAt)
  addOlderSessions(db, h.root, at)
  const projection = boardProjection(db, () => ({}))
  let revision = 1
  const deps = { ...h.deps, displayBoard: projection, controlRevision: () => revision }
  const alerts = mobileAlerts(deps, 'phone')
  const foreground = JSON.parse(alerts.foreground({}).explore)
  expect(foreground).toMatchObject({ completed: 211 })
  expect(foreground.items).toHaveLength(200)

  const get = vi.spyOn(StatementSync.prototype, 'get')
  const all = vi.spyOn(StatementSync.prototype, 'all')
  onTestFinished(() => { get.mockRestore(); all.mockRestore() })
  const reads = () => {
    const kinds = [...get.mock.contexts, ...all.mock.contexts].map(s => (s as StatementSync).sourceSQL)
    return {
      turns: kinds.filter(sql => sql.includes('AS started FROM events')).length,
      ends: kinds.filter(sql => sql.includes("json_extract(payload, '$.completedAt')")).length,
      requests: kinds.filter(sql => sql.includes("SELECT id, created_at FROM pending_requests")).length,
    }
  }
  const clear = () => { get.mockClear(); all.mockClear() }
  expect(JSON.parse(alerts.summary().explore)).toEqual(foreground)
  expect(reads()).toEqual({ turns: 0, ends: 0, requests: 0 })

  h.agent.emit(h.runId, { type: 'turn.started', replayed: true })
  h.agent.emit(h.runId, { type: 'turn.completed', replayed: true })
  projection.changed({ kind: 'sessions', runIds: [h.runId] })
  clear()
  const replay = JSON.parse(alerts.summary().explore)
  expect(reads()).toEqual({ turns: 1, ends: 1, requests: 0 })
  const completed = replay.items.find((item: { key: string }) => item.key === foreground.items[0].key)
  expect(completed).not.toHaveProperty('at')
  expect(completed.event).not.toBe(foreground.items[0].event)

  setRunStatus(db, h.runId, 'interrupted')
  projection.changed({ kind: 'sessions', runIds: [h.runId] })
  clear()
  const interrupted = JSON.parse(alerts.summary().explore)
  expect(interrupted).toMatchObject({ failed: 1, completed: 210 })
  expect(interrupted.items).toContainEqual({ key: completed.key, state: 'failed', event: expect.stringMatching(hex) })
  expect(reads()).toEqual({ turns: 1, ends: 0, requests: 0 })

  const hold = vi.spyOn(h.deps.supervisor, 'boardHolders').mockReturnValue({ terminals: new Set([h.runId]), codex: new Set() })
  onTestFinished(() => { hold.mockRestore() })
  clear()
  const after = alerts.foreground({ session: completed.key })
  expect(after.session).toBeUndefined()
  const summary = JSON.parse(after.explore)
  expect(summary).toMatchObject({ failed: 0, completed: 210 })
  expect(summary.items).toHaveLength(200)
  expect(summary.items).not.toContainEqual(expect.objectContaining({ key: completed.key }))
  expect(reads()).toEqual({ turns: 1, ends: 1, requests: 0 })
  expect(JSON.parse(mobileAlerts(deps, 'phone').summary().explore)).toEqual(summary)

  revision++
  clear()
  expect(JSON.parse(alerts.summary().explore)).toEqual(summary)
  expect(reads()).toEqual({ turns: 200, ends: 200, requests: 0 })
})

it('checks only named Home candidates and lets one path deliver each new request', async () => {
  const h = await setup()
  const { db } = h.deps
  const board = boardProjection(db, () => ({}))
  const named = vi.spyOn(board, 'homeRuns')
  const home = vi.spyOn(board, 'home')
  const sendPush = vi.fn(async (_message: unknown, _signal: AbortSignal) => 200)
  let shown = true
  let enabled = true
  const alerts = mobileAlerts({ ...h.deps, displayBoard: board, interactive: () => enabled,
    providerShown: () => shown, sendPush }, 'phone')
  onTestFinished(alerts.stopUpdates)
  const ids = [h.runId]
  const change = () => {
    board.changed({ kind: 'sessions', runIds: ids })
    alerts.changed(ids)
  }
  const ask = (id: string) => h.agent.emit(h.runId, { type: 'request.opened', kind: 'question',
    prompt: { text: 'Private question' }, providerRequestId: id })
  ask('baseline')
  change()
  alerts.foreground({ ...registration, pushToken: 'invalid' })
  change()
  expect(named).not.toHaveBeenCalled()
  const initial = JSON.parse(alerts.foreground(registration).explore)
  expect(initial).toMatchObject({ registeredDevice: true, available: true, needsYou: 1 })
  home.mockClear()
  alerts.changed([])
  expect(named).not.toHaveBeenCalled()
  change()
  expect(sendPush).not.toHaveBeenCalled()
  ask('second')
  board.changed({ kind: 'outside', listOnly: true })
  const sql = vi.spyOn(StatementSync.prototype, 'all')
  change()
  const reads = sql.mock.contexts.filter(s => (s as StatementSync).sourceSQL.includes('approval.id AS approval_id'))
  sql.mockRestore()
  expect(reads).toHaveLength(1)
  expect((reads[0] as StatementSync).sourceSQL).toContain('WHERE r.id IN')
  change()
  expect(named.mock.calls).toEqual([[ids], [ids], [ids]])
  expect(home).not.toHaveBeenCalled()
  expect(sendPush).toHaveBeenCalledTimes(1)
  const item = JSON.parse(alerts.summary().explore).items[0]
  expect(item.push).toBe('pending')
  expect(sendPush.mock.calls[0]![0]).toEqual({ token: registration.pushToken, subscription: registration.pushSubscription,
    key: item.key, event: item.event })
  await Promise.resolve()
  expect(JSON.parse(alerts.summary().explore).items[0].push).toBe('sent')
  const restarted = mobileAlerts({ ...h.deps, displayBoard: board, interactive: () => true, sendPush }, 'phone')
  expect(JSON.parse(restarted.foreground({}).explore).items[0].push).toBe('sent')
  restarted.foreground(registration)
  restarted.changed(ids)
  restarted.stopUpdates()
  expect(sendPush).toHaveBeenCalledTimes(1)
  expect(db.prepare("SELECT id, hash FROM mobile_receipts WHERE id LIKE 'push:%'").all())
    .toEqual([{ id: 'push:' + item.event, hash: item.event }])
  h.agent.emit(h.runId, { type: 'request.closed', providerRequestId: 'second' })
  change()
  expect(sendPush).toHaveBeenCalledTimes(1)
  shown = false
  ask('hidden')
  change()
  shown = true
  board.changed({ kind: 'sessions', runIds: ids })
  alerts.summary()
  change()
  expect(sendPush).toHaveBeenCalledTimes(1)
  sendPush.mockResolvedValueOnce(503)
  ask('failed')
  change()
  await Promise.resolve()
  expect(JSON.parse(alerts.summary().explore)).toMatchObject({ failedPush: true })
  expect(JSON.parse(alerts.summary().explore).items[0].push).toBeUndefined()
  expect(sendPush).toHaveBeenCalledTimes(2)
  enabled = false
  named.mockClear()
  change()
  enabled = true
  alerts.foreground({})
  expect(sendPush.mock.calls[0]![1].aborted).toBe(true)
  change()
  expect(named).not.toHaveBeenCalled()
})

it('pushes new blockers once across turns and subset clears, and still announces a provider question', async () => {
  const h = await setup()
  const db = h.deps.db
  const board = boardProjection(db, () => ({}))
  const sendPush = vi.fn(async () => 200)
  const alerts = mobileAlerts({ ...h.deps, displayBoard: board, interactive: () => true, sendPush }, 'peer')
  onTestFinished(alerts.stopUpdates)
  alerts.foreground(registration)
  const change = () => {
    board.changed({ kind: 'sessions', runIds: [h.runId] })
    alerts.changed([h.runId])
  }
  const request = { blocker: 'Private blocker', action: 'Choose edition', ticket: '' }
  addBlocker(db, h.runId, request)
  change()
  h.agent.emit(h.runId, { type: 'turn.started' })
  change()
  h.agent.emit(h.runId, { type: 'turn.completed' })
  change()
  expect(sendPush).toHaveBeenCalledTimes(1)
  addBlocker(db, h.runId, { ...request, action: 'Choose author' })
  change()
  clearBlocker(db, h.runId, sessionBlockers(db, h.runId)[0]!.id)
  change()
  expect(sendPush).toHaveBeenCalledTimes(2)
  h.agent.emit(h.runId, { type: 'request.opened', kind: 'question', prompt: {}, providerRequestId: 'question' })
  change()
  expect(sendPush).toHaveBeenCalledTimes(3)
  h.agent.emit(h.runId, { type: 'request.closed', providerRequestId: 'question' })
  change()
  expect(sendPush).toHaveBeenCalledTimes(3)
  expect(JSON.stringify(sendPush.mock.calls)).not.toContain(request.blocker)
})

it('expires push separately from Live Activity and drops outstanding sends on replacement', async () => {
  const h = await setup()
  const board = boardProjection(h.deps.db, () => ({}))
  const sendPush = vi.fn(async (_message: unknown, _signal: AbortSignal) => 200)
  const alerts = mobileAlerts({ ...h.deps, displayBoard: board, interactive: () => true, sendPush }, 'peer')
  onTestFinished(alerts.stopUpdates)
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  onTestFinished(() => { vi.useRealTimers() })
  setGeneratedTitle(h.deps.db, h.runId, 'Safe push title')
  alerts.foreground({ ...registration, notificationTitles: true })
  const request = (id: string) => {
    h.agent.emit(h.runId, { type: 'request.opened', kind: 'question', prompt: {}, providerRequestId: id })
    board.changed({ kind: 'sessions', runIds: [h.runId] })
    alerts.changed([h.runId])
  }
  request('one')
  expect(sendPush.mock.calls[0]![0]).toMatchObject({ notificationTitle: 'Safe push title' })
  alerts.foreground(registration)
  expect(sendPush.mock.calls[0]![1].aborted).toBe(true)
  request('two')
  expect(sendPush.mock.calls[1]![0]).not.toHaveProperty('notificationTitle')
  alerts.foreground({ ...registration, pushToken: 'cc'.repeat(40) })
  expect(sendPush.mock.calls[1]![1].aborted).toBe(true)
  request('three')
  expect(sendPush.mock.calls[2]![0]).not.toHaveProperty('notificationTitle')
  vi.advanceTimersByTime(24 * 60 * 60 * 1000)
  expect(sendPush.mock.calls[2]![1].aborted).toBe(true)
  request('four')
  expect(sendPush).toHaveBeenCalledTimes(3)
  expect(JSON.parse(alerts.summary().explore).registeredDevice).toBe(false)
})
