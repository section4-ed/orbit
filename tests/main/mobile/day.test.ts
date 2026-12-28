// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import { StatementSync } from 'node:sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import { mobileHome } from '../../../src/main/mobile/home'
import { mobileSnapshots } from '../../../src/main/mobile/snapshots'
import { mobileDay } from '../../../src/main/mobile/day'
import type { MobileDeps } from '../../../src/main/mobile/run'
import { mobileWork } from '../../../src/main/mobile/work'
import { PortableAgents } from '../../../src/main/portableAgents'
import { sitesHub } from '../../../src/main/sites/index'
import { recordArtifacts } from '../../../src/main/store/claudeArtifacts'
import { stmt } from '../../../src/main/store/db'
import { markDismissed, upsertExternalSession } from '../../../src/main/store/external'
import { linkedWork, linkWork, objectUrl } from '../../../src/main/store/linkedWork'
import { initializePlanDay, readPlanDayText, savePlanDay } from '../../../src/main/store/planDay'
import { createRun, getRun, setRunDone, setRunStopping } from '../../../src/main/store/runs'
import { setSetting } from '../../../src/main/store/settings'
import { addItem, createRun as createShift, setSession } from '../../../src/main/store/shifts'
import { setSitePinned } from '../../../src/main/store/siteGroups'
import { createTodo, listTodos } from '../../../src/main/store/todos'
import { noArtifactFinds } from '../../../src/main/tickets/claudeArtifacts'
import { runLink } from '../../../src/shared/orbitLinks'
import { acceptDaySnapshot, dayAccountKey, parseDaySnapshot } from '../../../src/shared/planDay'
import { defaultSchedule, SCHEDULE_KEY } from '../../../src/shared/schedule'
import { NIGHT_GROUP_ID } from '../../../src/shared/shifts'
import type { Site } from '../../../src/shared/sites'
import type { Run } from '../../../src/shared/types'
import { deferred } from '../../deferred'
import { pilot } from './host'

const date = '2026-12-22'
const zone = 'UTC'
const at = (time: string) => Date.parse(`${date}T${time}:00Z`)
const meeting = 'orbit://meeting/design-review'
const quiet = 'orbit://meeting/private-id'
const inactive = 'orbit://meeting/alternate-id'
const sessionCard = (run: Run) => run.id + ':' + createHash('sha256')
  .update(JSON.stringify([run.provider, run.nativeRef, run.folder])).digest('base64url')

function snapshot(account: string, title: string, partial = false) {
  const event = {
    calendarId: 'synthetic-calendar', eventId: 'synthetic-event', allDay: false, private: false, cancelled: false,
    busy: true, title, start: `${date}T11:00:00Z`, end: `${date}T11:30:00Z`,
    brief: { purpose: 'Internal brief with provider identifiers' },
  }
  return parseDaySnapshot(JSON.stringify({
    version: 1, account: { provider: 'example', id: account, label: 'Internal account label' },
    day: date, zone, capturedAt: `${date}T08:00:00Z`, coverage: partial ? 'partial' : 'complete', evidence: [],
    calendars: [{ id: event.calendarId, title: 'Internal calendar name', visibility: 'included' }],
    occurrences: [event, { ...event, eventId: 'synthetic-private', private: true, title: 'Private appointment title',
      start: `${date}T10:00:00Z`, end: `${date}T10:45:00Z` }],
  }))
}

type Envelope = { status: string; explore?: string }
const unpack = <T>(result: Envelope): T => {
  expect(result.status).toBe('ok')
  return JSON.parse(result.explore!) as T
}
interface Meeting {
  id: string
  address?: string
  title: string
  kind: string
  start: number
  end: number
  allDay: boolean
  generation?: string
}
interface Agenda {
  day: string
  zone: string
  coverage: string
  meetings: Meeting[]
  highlights: Meeting[]
  refreshAt?: number
  blocks: { kind: string; start: number; end: number }[]
  sites: { id: string; title: string; url: string }[]
  more: boolean
}
interface Reminders {
  reminders: { id: string; title: string; dueAt: number; session: string }[]
  next?: string
}

async function setup() {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(at('09:00'))
  onTestFinished(() => { vi.useRealTimers() })
  const h = await pilot()
  onTestFinished(h.dispose)
  setSetting(h.deps.db, SCHEDULE_KEY, JSON.stringify(defaultSchedule(zone)))
  const one = snapshot('synthetic-account', 'Design review')
  const two = snapshot('alternate-account', 'Other account agenda', true)
  const activeAccount = acceptDaySnapshot(undefined, one, new Set(), () => 'design-review')
  // Give each occurrence its saved desktop identity, including the one banned from detail reads.
  activeAccount.identities = activeAccount.identities.map(([key, value]) => [key, key.includes('synthetic-private') ? 'private-id' : value])
  const otherAccount = acceptDaySnapshot(undefined, two, new Set(), () => 'alternate-id')
  otherAccount.identities = otherAccount.identities.map(([key, value]) => [key, key.includes('synthetic-private') ? 'other-private' : value])
  const state = { active: dayAccountKey(one.account), accounts: [activeAccount, otherAccount], revoked: [], adHoc: [{
    id: 'ad-hoc', title: 'Walk-through', start: at('13:00'), end: at('13:30'), kind: 'adhoc', busy: true, allDay: false, evidence: [],
  }] }
  const plan = vi.fn(async (): Promise<string | null> => JSON.stringify(state))
  const localSites: Site[] = []
  const pinReads = vi.fn(async () => localSites)
  const refresh = vi.fn(async () => ({ ok: true, changed: false }))
  const sites = sitesHub([{ id: 'claude-artifacts', read: pinReads, refresh }], { onChange: vi.fn() })
  const linksChanged = vi.fn()
  const todosChanged = vi.fn()
  const portable = new PortableAgents(() => h.root)
  const mobileDraft = vi.fn((id: string) => portable.get(id))
  const hidden = new Set<string>()
  let active = true
  let controls = true
  let extended = true
  let revision = 1
  const deps = {
    ...h.deps, claude: { currentRequest: () => undefined },
    extended: () => extended, interactive: () => controls, controlRevision: () => revision, providerShown: (provider: string) => !hidden.has(provider),
    work: { day: { plan, sites, linksChanged }, todosChanged, managed: { mobileDraft, mobileList: vi.fn(), mobilePortfolio: vi.fn(), state: vi.fn(), runNow: vi.fn() } },
  }
  const connect = (from: MobileDeps = deps) => mobileDay(from, sessionCard)
  const api = connect()
  const current = () => active
  const connection = () => mobileWork(deps, current, sessionCard, () => ({ projectRuns: () => [], model: () => undefined }), connect())
  const dispatch = mobileWork(deps, current, sessionCard, () => ({ projectRuns: () => [], model: () => undefined }), api)
  const read = (section: string, target?: string, offset?: number) => api.read({
    action: 'work', workSection: section, ...(target !== undefined && { workTarget: target }), ...(offset !== undefined && { offset }),
  }, current)
  const today = async () => unpack<Agenda>(await read('today'))
  const mutate = dispatch
  const run = getRun(deps.db, h.runId)!
  const url = runLink(run)!
  const card = sessionCard(run)
  function pin(key: string, url: string, title = key) {
    localSites.push({ key, title, url, source: 'claude-artifacts', provider: 'claude', session: null, updatedAt: null })
    setSitePinned(deps.db, key, true)
  }
  function remind(id: string, link = url, dueAt = at('15:00'), title = id) {
    stmt(deps.db, 'INSERT INTO reminders(id,link,session,message,due_at,time_zone) VALUES(?,?,?,?,?,?)')
      .run(id, link, 'Saved desktop session title', title, dueAt, zone)
  }
  return { ...h, deps, api, connect, connection, current, dispatch, read, today, mutate, run, card, url, state, plan, sites, pin, pinReads, refresh,
    linksChanged, todosChanged, portable, mobileDraft, remind, hidden, controls(value: boolean) { controls = value; revision++ },
    extend(value: boolean) { extended = value; revision++ },
    revoke() { active = false }, db: deps.db,
  }
}

it('reads each saved view on demand once, preferring edits over late reads', async () => {
  const delayed = deferred<string>()
  const read = vi.fn(async (source: string) => source === 'plan' ? delayed.promise : '[]')
  const views = mobileSnapshots(read)
  expect(read).not.toHaveBeenCalled()
  const first = views.plan()
  const next = views.plan()
  views.update('plan', null)
  delayed.resolve('obsolete')
  expect(await Promise.all([first, next, views.plan()])).toEqual([null, null, null])
  expect(read).toHaveBeenCalledTimes(1)
  await views.ensureGroups()
  const layout = views.agentGroups()
  await views.ensureGroups()
  expect(views.agentGroups()).toBe(layout)
  expect(read).toHaveBeenCalledTimes(2)
  const edited = { rate: 80, minutes: { example: 10 }, useful: {} }
  const pending = views.assumptions()
  views.update('assumptions', JSON.stringify(edited))
  expect(await pending).toEqual(edited)
  expect(await views.assumptions()).toEqual(edited)
  expect(read).toHaveBeenCalledTimes(3)
})

it('reads local Plan hours with the saved day once and respects edits to either value', async () => {
  const h = await setup()
  const hours = { start: '08:15', end: '16:15' }
  const read = vi.fn(async () => ({ plan: 'old', hours: JSON.stringify(hours) }))
  const snapshots = mobileSnapshots(read)
  snapshots.update('plan', JSON.stringify({ accounts: [], adHoc: [] }))
  const api = h.connect({ ...h.deps, work: { ...h.deps.work, day: { ...h.deps.work.day, ...snapshots } } })
  const firstBlock = async () => unpack<Agenda>(await api.read({ action: 'work', workSection: 'today' })).blocks[0]
  expect((await firstBlock())?.start).toBe(at('09:00'))
  // Clearing the schedule also clears its UTC zone. Exercise a meeting-free
  // local day so a busy interval cannot displace the morning block.
  setSetting(h.db, SCHEDULE_KEY, '')
  const local = (time: string) => Date.parse(`${date}T${time}:00`)
  vi.setSystemTime(local('12:00'))
  expect((await firstBlock())?.start).toBe(local('08:15'))
  snapshots.update('hours', JSON.stringify({ ...hours, start: '08:30' }))
  expect((await firstBlock())?.start).toBe(local('08:30'))
  snapshots.update('hours', 'invalid')
  expect((await firstBlock())?.start).toBe(local('09:00'))
  expect(read).toHaveBeenCalledTimes(1)
})

it('reads a newly committed Plan from the Mac store while the renderer is closed', async () => {
  const h = await setup()
  const prior = initializePlanDay(h.db, JSON.stringify(h.state))
  h.plan.mockImplementation(async () => readPlanDayText(h.db))
  const initial = (await h.today()).meetings.find(item => item.address === meeting)!
  expect(initial.title).toBe('Design review')
  const account = acceptDaySnapshot(prior.data.accounts[0], {
    ...snapshot('synthetic-account', 'Rescheduled design review'), capturedAt: at('08:30'),
  }, new Set(), randomUUID)
  const saved = savePlanDay(h.db, prior.revision, { ...prior.data, accounts: [account, prior.data.accounts[1]!] })
  expect(saved.saved).toBe(true)
  const updated = await h.today()
  expect(updated.meetings.find(item => item.address === meeting)).toMatchObject({ id: initial.id, title: 'Rescheduled design review' })
  expect(JSON.stringify(updated)).not.toMatch(/Other account agenda|Private appointment title|Internal brief|synthetic-account/)
  expect(h.plan).toHaveBeenCalledTimes(2)
})

it('resolves a Mac session group by its typed key only while the group is active', async () => {
  const h = await setup()
  const id = randomUUID()
  stmt(h.db, 'INSERT INTO board_groups(id,label,created_at) VALUES(?,?,?)').run(id, 'Delivery', Date.now())
  const url = objectUrl(h.db, 'group', 'session:' + id)
  expect(unpack(await h.read('resolve', url))).toMatchObject({ item: { kind: 'group', title: 'Delivery' } })
  stmt(h.db, 'UPDATE board_groups SET dissolved_at=? WHERE id=?').run(Date.now(), id)
  expect(await h.read('resolve', url)).toEqual({ status: 'unavailable' })
})

it('starts a linked meeting follow-up once, refusing stale or changed meeting offers before dispatch', async () => {
  const h = await setup()
  const home = mobileHome(h.deps, 'phone', h.current)
  const send = (raw: object) => home('phone', raw)
  const page = await send({ action: 'read' }) as {
    status: string; projects: { id: string }[]; models: { id: string; effort: string }[]; revision: string
  }
  const agenda = unpack<Agenda>(await send({ action: 'work', workSection: 'today' }) as Envelope)
  const item = agenda.meetings.find(m => m.address === meeting)!
  const request = { action: 'start', id: randomUUID(), project: page.projects[0]!.id, text: 'Follow up',
    revision: page.revision, model: page.models[0]!.id, effort: page.models[0]!.effort,
    workTarget: item.address, generation: item.generation }
  expect(await send({ ...request, generation: 'old' })).toEqual({ status: 'stale' })
  expect(await send(request)).toMatchObject({ status: 'accepted', meetingLinked: true })
  expect(await send(request)).toMatchObject({ status: 'accepted', meetingLinked: true })
  expect(await mobileHome(h.deps, 'phone', h.current)('phone', { action: 'receipt', id: request.id }))
    .toMatchObject({ status: 'accepted', meetingLinked: true })
  expect(await send({ ...request, workTarget: quiet })).toEqual({ status: 'conflict' })
  expect(h.linksChanged).toHaveBeenCalledTimes(1)
  expect(await send({ action: 'workReceipt', id: request.id })).toMatchObject({ status: 'missing' })
  h.extend(false)
  expect(await send({ ...request, id: randomUUID() })).toEqual({ status: 'stale' })
})

it('shares desktop work blocks without calendar details or an extra saved view read', async () => {
  const h = await setup()
  expect((await h.today()).blocks).toEqual([
    { kind: 'morning', title: 'Morning work', start: at('09:00'), end: at('10:00') },
    { kind: 'focus', title: 'Focus', start: at('10:45'), end: at('11:00') },
    { kind: 'focus', title: 'Focus', start: at('11:30'), end: at('13:00') },
    { kind: 'focus', title: 'Focus', start: at('13:30'), end: at('17:00') },
    { kind: 'wrap', title: 'Wrap-up', start: at('17:00'), end: at('24:00') },
  ])
  expect(h.plan).toHaveBeenCalledTimes(1)
  h.state.active = h.state.accounts[1]!.key
  expect((await h.today()).blocks.map(block => block.kind)).toEqual(['morning', 'wrap'])
  h.state.accounts[1]!.snapshots[0]!.workingHours = []
  expect((await h.today()).blocks).toEqual([])
  h.extend(false)
  expect(await h.read('today')).toEqual({ status: 'locked' })
  expect(h.plan).toHaveBeenCalledTimes(3)
})

it('keeps Now and Next on the first screen without changing meeting offsets or exposing protected details', async () => {
  const h = await setup()
  const template = h.state.adHoc[0]!
  h.state.adHoc = Array.from({ length: 16 }, (_, i) => ({
    ...template, id: 'early-' + i, start: at('08:00') + i * 60000, end: at('08:01') + i * 60000,
  }))
  vi.setSystemTime(at('10:12'))
  const first = await h.today()
  expect(first.meetings).toHaveLength(16)
  expect(first.refreshAt).toBe(at('10:45'))
  expect(first.more).toBe(true)
  expect(first.highlights).toMatchObject([{ kind: 'protected', title: 'Protected time' }, { kind: 'focus' }])
  expect(JSON.stringify(first)).not.toMatch(/private-id|Private appointment/)
  expect(first.highlights[0]).not.toHaveProperty('address')
  const second = unpack<Agenda>(await h.read('today', undefined, 16))
  expect(second.meetings[0]).toEqual(first.highlights[0])
  expect(second.highlights).toEqual([])
  expect(second.more).toBe(false)
  vi.setSystemTime(at('10:45'))
  expect((await h.today()).highlights).toMatchObject([{ kind: 'focus' }, { address: meeting }])
})

it('rechecks the first page when an overlapping item on the next page takes over', async () => {
  const h = await setup()
  const template = h.state.adHoc[0]!
  h.state.adHoc = Array.from({ length: 16 }, (_, i) => ({
    ...template, id: 'overlap-' + i, start: at('09:00'), end: at('10:15'),
  }))
  vi.setSystemTime(at('10:12'))
  expect(await h.today()).toMatchObject({ highlights: [{ kind: 'focus' }], refreshAt: at('10:15') })
  vi.setSystemTime(at('10:15'))
  expect((await h.today()).highlights[0]).toMatchObject({ kind: 'protected' })
})

it('reads only the active local agenda, protects private events and filters pinned shortcuts', async () => {
  const h = await setup()
  h.pin('safe', 'https://example.test/site', 'Pinned site')
  h.pin('plaintext', 'http://example.test/site')
  h.pin('credential', 'https://user:secret@example.test/')
  h.pin('backslash', 'https://example.test\\@unsafe.test/')
  h.pin('local', 'https://127.0.0.1/')
  h.pin('file', 'file:///private/synthetic.html')
  const [first, same] = await Promise.all([h.today(), h.today()])
  expect(first).toEqual(same)
  expect(first).toMatchObject({ day: date, zone, coverage: 'complete', more: false, meetings: [
    { title: 'Protected time', kind: 'protected', start: at('10:00'), end: at('10:45'), allDay: false },
    { title: 'Design review', address: meeting, kind: 'meeting', generation: expect.any(String) },
    { title: 'Walk-through', address: 'orbit://meeting/ad-hoc', kind: 'adhoc' },
  ], sites: [{ title: 'Pinned site', url: 'https://example.test/site' }] })
  expect(first.meetings[0]).not.toHaveProperty('address')
  expect(first.meetings[0]).not.toHaveProperty('generation')
  expect(JSON.stringify(first)).not.toMatch(/synthetic-(?:account|calendar|event)|Internal|private-id|Private appointment|Alternate|credential|secret|127\.0\.0\.1/)
  expect(h.plan).toHaveBeenCalledTimes(1)
  expect(h.pinReads).toHaveBeenCalledTimes(1)
  expect(h.refresh).not.toHaveBeenCalled()
  expect(await h.read('resolve', quiet)).toEqual({ status: 'unavailable' })
  expect(await h.read('resolve', inactive)).toEqual({ status: 'unavailable' })
  h.state.active = h.state.accounts[1]!.key
  expect(await h.today()).toMatchObject({ coverage: 'partial', meetings: [
    { title: 'Protected time' }, { title: 'Other account agenda' }, { title: 'Walk-through' },
  ] })
  expect(await h.read('resolve', meeting)).toEqual({ status: 'unavailable' })
})

it('omits excluded meeting details and keeps the pin list useful when Plan is unavailable', async () => {
  const h = await setup()
  h.state.accounts[0]!.excluded.push('synthetic-calendar')
  expect((await h.today()).meetings.map(item => item.title)).toEqual(['Protected time', 'Protected time', 'Walk-through'])
  expect(await h.read('resolve', meeting)).toEqual({ status: 'unavailable' })
  h.pin('known-site', 'https://example.test/')
  h.plan.mockRejectedValueOnce(new Error('storage unavailable'))
  expect(await h.today()).toMatchObject({ coverage: 'unavailable', meetings: [], sites: [{ url: 'https://example.test/' }] })
})

it('lists only upcoming reminders for sessions the phone can open', async () => {
  const h = await setup()
  const run = (provider: Run['provider'], nativeRef: string) => createRun(h.db, { provider, nativeRef, folder: h.root,
    instruction: nativeRef, permissionProfile: 'auto', model: 'fixture', effort: null, status: 'idle' })
  const hidden = run('codex', 'hidden-fixture')
  h.hidden.add(hidden.provider)
  const dismissed = run('claude', 'dismissed-fixture')
  const outside = upsertExternalSession(h.db, { provider: dismissed.provider, nativeRef: dismissed.nativeRef!, title: dismissed.title,
    folder: h.root, firstMessage: '', lastActivityAt: Date.now() })
  expect(markDismissed(h.db, outside.id)).toBe(true)
  const stopping = run('claude', 'stopping-fixture')
  setRunStopping(h.db, stopping.id, true)
  const copilot = run('copilot', 'copilot-fixture')
  h.remind('copilot', runLink(copilot)!, at('11:00'))
  h.remind('hidden', runLink(hidden)!, at('12:00'))
  h.remind('dismissed', runLink(dismissed)!, at('12:10'))
  h.remind('stopping', runLink(stopping)!, at('12:20'))
  h.remind('missing', 'orbit://session/claude/missing-fixture', at('12:30'))
  h.remind('meeting', meeting, at('12:40'))
  h.remind('due-now', h.url, Date.now())
  h.remind('expired', h.url, Date.now() - 1)
  h.remind('check-chart', h.url, at('15:00'), 'Check /private/fixture/chart\u202e')
  const expected = { id: 'check-chart', title: 'Check [local path]', dueAt: at('15:00'), session: h.card }

  const home = mobileHome(h.deps, 'phone', h.current)
  const request = { action: 'work', workSection: 'reminders' }
  const read = async (includeCopilot = false) => unpack<Reminders>(await home('phone', {
    ...request, ...(includeCopilot && { includeCopilot }),
  }) as Envelope)
  expect(await read()).toEqual({ reminders: [expected] })
  expect(await read(true)).toEqual({ reminders: [
    { id: 'copilot', title: 'copilot', dueAt: at('11:00'), session: sessionCard(copilot) }, expected,
  ] })
  h.hidden.add('copilot')
  expect(await read(true)).toEqual({ reminders: [expected] })
  h.hidden.add('claude')
  expect(await read()).toEqual({ reminders: [] })
  expect(h.plan).not.toHaveBeenCalled()
  expect(h.pinReads).not.toHaveBeenCalled()
})

it('requires the Today grants and validates reminder read fields before querying', async () => {
  const h = await setup()
  const request = { action: 'work', workSection: 'reminders' }
  const iterate = vi.spyOn(StatementSync.prototype, 'iterate')
  onTestFinished(() => iterate.mockRestore())
  for (const fields of [{ offset: 0 }, { offset: 16 }, { workTarget: h.url }, { workTarget: 42 }, { text: 'extra' }]) {
    expect(await h.dispatch({ ...request, ...fields })).toEqual({ status: 'invalid' })
  }
  h.extend(false)
  expect(await h.dispatch(request)).toEqual({ status: 'locked' })
  h.extend(true)
  h.controls(false)
  expect(await h.dispatch(request)).toEqual({ status: 'locked' })
  h.controls(true)
  h.revoke()
  expect(await h.dispatch(request)).toEqual({ status: 'locked' })
  expect(iterate).not.toHaveBeenCalled()
})

it('seeks past the prior reminder page and stops at eligible lookahead', async () => {
  const h = await setup()
  const missing = 'orbit://session/claude/missing-fixture'
  h.remind('hidden-one', missing, at('14:00'))
  h.remind('hidden-two', missing, at('14:00'))
  for (let index = 0; index < 34; index++) {
    const dueAt = at(index < 9 ? '14:00' : index < 26 ? '15:00' : '16:00')
    h.remind(`example-${index}`, h.url, dueAt)
  }
  h.remind('due-now', h.url, Date.now())

  let visited = 0
  const original = StatementSync.prototype.iterate
  const iterate = vi.spyOn(StatementSync.prototype, 'iterate').mockImplementation(function* (this: StatementSync, ...args) {
    for (const row of original.call(this, ...args)) {
      if (this.sourceSQL.includes('FROM reminders')) visited++
      yield row
    }
    return undefined
  })
  const get = vi.spyOn(StatementSync.prototype, 'get')
  onTestFinished(() => { iterate.mockRestore(); get.mockRestore() })
  const reads = (sql: string) => get.mock.contexts.filter(s => (s as StatementSync).sourceSQL.includes(sql)).length
  const changes = () => stmt(h.db, 'SELECT total_changes() AS count').get()?.count
  const before = changes()
  const page = async (workTarget?: string) => unpack<Reminders>(await h.dispatch({ action: 'work', workSection: 'reminders', workTarget }))
  const first = await page()
  expect(first.reminders.map(({ id }) => id)).toEqual(Array.from({ length: 16 }, (_, index) => `example-${index}`))
  expect(first.next).toEqual(expect.any(String))
  expect(first).not.toHaveProperty('more')
  expect(visited).toBe(19) // Two ineligible rows, 16 displayed and one eligible lookahead.
  expect(reads('SELECT message FROM reminders')).toBe(16)
  expect(reads('r.native_ref = ? ORDER BY')).toBe(2)

  const second = await page(first.next)
  expect(second.reminders.map(({ id }) => id)).toEqual(Array.from({ length: 16 }, (_, index) => `example-${index + 16}`))
  expect(second.next).toEqual(expect.any(String))
  expect(visited).toBe(19 + 17) // Only the second page and its lookahead, including ties from page one.
  expect(reads('SELECT message FROM reminders')).toBe(32)
  expect(reads('r.native_ref = ? ORDER BY')).toBe(3)

  const last = await page(second.next)
  expect(last.reminders.map(({ id }) => id)).toEqual(['example-32', 'example-33'])
  expect(last).not.toHaveProperty('next')
  expect(visited).toBe(19 + 17 + 2)
  expect(reads('SELECT message FROM reminders')).toBe(34)
  expect(changes()).toBe(before)
})

it('rejects reminder cursors after tampering, grant changes, reconnect or expiry', async () => {
  const h = await setup()
  for (let index = 0; index < 17; index++) h.remind(`example-${index}`)
  const request = { action: 'work', workSection: 'reminders' }
  const first = async () => unpack<Reminders>(await h.dispatch(request)).next!
  const workTarget = await first()
  const tampered = workTarget.replace(/.$/, workTarget.endsWith('a') ? 'b' : 'a')
  expect(await h.dispatch({ ...request, workTarget: tampered })).toEqual({ status: 'stale' })
  expect(await h.connection()({ ...request, workTarget })).toEqual({ status: 'stale' })
  h.extend(false)
  h.extend(true)
  expect(await h.dispatch({ ...request, workTarget })).toEqual({ status: 'stale' })

  const fresh = await first()
  vi.setSystemTime(at('15:00'))
  expect(await h.dispatch({ ...request, workTarget: fresh })).toEqual({ status: 'stale' })
  expect(unpack<Reminders>(await h.dispatch(request))).toEqual({ reminders: [] })
})

it('reads indexed session neighbors and returns only safe, live previews', async () => {
  const h = await setup()
  const todo = createTodo(h.db, { text: 'Review /private/fixture/report', dueOn: date, by: 'chad', origin: 'session',
    source: { provider: h.run.provider, nativeRef: h.run.nativeRef! } })
  const reminder = 'reminder-fixture'
  stmt(h.db, 'INSERT INTO reminders(id,link,session,task_id,message,due_at,time_zone) VALUES(?,?,?,?,?,?,?)')
    .run(reminder, h.url, h.run.title, todo.id, 'Check the updated chart', at('15:00'), zone)
  const artifact = 'https://claude.ai/artifact/synthetic-example'
  recordArtifacts(h.db, { ...noArtifactFinds(), published: [{ url: artifact, by: h.run.nativeRef, title: 'Published report', at: 1 }] })
  const shiftItem = addItem(h.db, { task: 'Shift fixture', folder: h.root, groupId: NIGHT_GROUP_ID, model: null,
    effort: null, check: 'internal command', sourceRunId: null })
  createShift(h.db, NIGHT_GROUP_ID, null)
  setSession(h.db, shiftItem.id, h.run.id)
  const agent = h.portable.save({ schemaVersion: 2, name: 'Archive reviewer', instructions: 'Private agent instructions' })
  stmt(h.db, 'INSERT INTO managed_runs(agent_id,binding) VALUES(?,?)').run(agent.id, JSON.stringify({ runId: h.run.id }))
  const held = createRun(h.db, { provider: 'codex', nativeRef: 'held', folder: h.root, instruction: 'Hidden work',
    permissionProfile: 'auto', model: 'fixture', effort: null, status: 'idle' })
  h.hidden.add('codex')
  linkWork(h.db, h.url, runLink(held)!, 'manual')

  const response = await h.read('links', h.card)
  const details = unpack<{ items: unknown[]; more: boolean }>(response)
  expect(details.more).toBe(false)
  expect(details.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'task', title: 'Review [local path]', label: 'Created', dueOn: date, state: 'open' }),
    expect.objectContaining({ kind: 'reminder', title: 'Check the updated chart', dueAt: at('15:00') }),
    expect.objectContaining({ kind: 'site', title: 'Published report', label: 'Published' }),
    expect.objectContaining({ kind: 'shift', state: 'active', label: 'Ran in' }),
    expect.objectContaining({ kind: 'agent', title: 'Archive reviewer', label: 'Managed by' }),
  ]))
  expect(details.items).toHaveLength(5)
  expect(JSON.stringify(response)).not.toMatch(/internal command|Private agent instructions|artifact\/synthetic-example|Hidden work/)
  expect(h.plan).not.toHaveBeenCalled()
  expect(h.pinReads).not.toHaveBeenCalled()
  expect(h.mobileDraft).toHaveBeenCalledTimes(1)
  expect(unpack(await h.read('resolve', h.url))).toEqual({ item: { kind: 'session', title: h.run.title, session: h.card } })
  h.hidden.add('claude')
  expect(await h.read('links', h.card)).toEqual({ status: 'unavailable' })
  expect(await h.read('resolve', h.url)).toEqual({ status: 'unavailable' })
  expect(await h.read('resolve', `orbit://reminder/${reminder}`)).toEqual({ status: 'unavailable' })
})

it('resolves only eligible Home sessions without reading linked work or expanding access', async () => {
  const h = await setup()
  const ensureGroups = vi.fn(async () => {})
  const home = mobileHome({ ...h.deps, work: { ...h.deps.work, ensureGroups } }, 'phone', h.current)
  const resolve = (workTarget: string, extra = {}) =>
    home('phone', { action: 'work', workSection: 'resolve', workTarget, includeCopilot: true, ...extra })
  const unavailable = { status: 'unavailable' }
  const codex = createRun(h.db, { provider: 'codex', nativeRef: 'parent-ref', folder: h.root, instruction: 'Second session',
    permissionProfile: 'auto', model: 'fixture', effort: null, status: 'idle' })
  h.controls(false)
  h.extend(false)
  const held = vi.spyOn(h.deps.supervisor, 'terminalHolds')
  expect(unpack(await resolve(runLink(codex)!))).toEqual({ item: { kind: 'session', session: sessionCard(codex), title: codex.title } })
  expect(held).toHaveBeenCalledTimes(1)
  held.mockReturnValueOnce(true)
  expect(await resolve(runLink(codex)!)).toEqual(unavailable)
  held.mockRestore()
  for (const kind of ['task', 'meeting', 'site', 'reminder', 'shift', 'agent', 'group']) {
    expect(await resolve(`orbit://${kind}/design-review`)).toEqual(unavailable)
  }
  expect(await resolve(h.url, { offset: 0 })).toEqual({ status: 'invalid' })
  expect(await resolve(h.url, { text: 'extra' })).toEqual({ status: 'invalid' })
  expect(await resolve(h.url + '/extra')).toEqual(unavailable)
  expect(await resolve('orbit://project/reserved')).toEqual(unavailable)
  expect(await resolve('orbit://session/codex/missing')).toEqual(unavailable)
  h.hidden.add('codex')
  expect(await resolve(runLink(codex)!)).toEqual(unavailable)
  setRunDone(h.db, h.run.id, true)
  expect(await resolve(h.url)).toEqual(unavailable)
  h.controls(true)
  h.extend(true)
  h.hidden.clear()
  expect(unpack(await resolve(runLink(codex)!))).toMatchObject({ item: { session: sessionCard(codex) } })
  expect(ensureGroups).not.toHaveBeenCalled()
  expect(h.plan).not.toHaveBeenCalled()
  expect(h.mobileDraft).not.toHaveBeenCalled()
  expect(h.pinReads).not.toHaveBeenCalled()
  expect(unpack(await resolve(meeting))).toMatchObject({ item: { kind: 'meeting', title: 'Design review' } })
  h.revoke()
  expect(await resolve(h.url)).toEqual({ status: 'denied' })
})

it('rechecks linked work access after loading groups for a preview or its neighbors', async () => {
  const h = await setup()
  const id = randomUUID()
  const workTarget = objectUrl(h.db, 'group', 'agent:' + id)
  const agentGroups = vi.fn(() => [{ id, label: 'Reviews' }])
  const ensureGroups = vi.fn(async () => {})
  const home = mobileHome({ ...h.deps, work: { ...h.deps.work, ensureGroups, agentGroups } }, 'phone', h.current)
  const read = (workSection: string) => home('phone', { action: 'work', workSection, workTarget })
  expect(unpack(await read('resolve'))).toMatchObject({ item: { kind: 'group', title: 'Reviews' } })
  for (const section of ['resolve', 'links']) {
    const pending = read(section)
    h.extend(false)
    h.extend(true)
    expect(await pending).toEqual({ status: 'unavailable' })
  }
  expect(ensureGroups).toHaveBeenCalledTimes(3)
  expect(agentGroups).toHaveBeenCalledTimes(1)
})

it('checks current card identity, ownership, permission, Done support and literal Orbit addresses', async () => {
  const h = await setup()
  const oldMac = h.connect({ ...h.deps, work: { ...h.deps.work, day: undefined } })
  expect(await oldMac.read({ action: 'work', workSection: 'today' })).toEqual({ status: 'unsupported' })
  for (const workTarget of [h.url + '/extra', h.url + '?query', 'https://example.test/', 'orbit://project/fake', 'orbit://task/../fake']) {
    expect(await h.read('resolve', workTarget)).toEqual({ status: 'invalid' })
  }
  expect(await h.read('links', h.card.replace(/.$/, h.card.endsWith('a') ? 'b' : 'a'))).toEqual({ status: 'unavailable' })
  expect(await h.api.read({ action: 'work', workSection: 'today', text: 'extra' })).toEqual({ status: 'invalid' })
  expect(await h.read('today', undefined, -1)).toEqual({ status: 'invalid' })
  setRunDone(h.db, h.run.id, true)
  expect(await h.read('resolve', h.url)).toEqual({ status: 'unavailable' })
  const done = h.connect({ ...h.deps, saveSessionDone: vi.fn() })
  expect(unpack(await done.read({ action: 'work', workSection: 'resolve', workTarget: h.url }))).toMatchObject({ item: { session: h.card } })
  setRunDone(h.db, h.run.id, false)
  setRunStopping(h.db, h.run.id, true)
  expect(await h.read('resolve', h.url)).toEqual({ status: 'unavailable' })
  setRunStopping(h.db, h.run.id, false)
  const detached = createRun(h.db, { provider: 'claude', nativeRef: 'dismissed-ref', folder: h.root, instruction: 'Dismissed fixture',
    permissionProfile: 'auto', model: 'fixture', effort: null, status: 'idle' })
  const outside = upsertExternalSession(h.db, { provider: 'claude', nativeRef: detached.nativeRef!, title: 'Dismissed fixture',
    folder: h.root, firstMessage: '', lastActivityAt: Date.now() })
  expect(markDismissed(h.db, outside.id)).toBe(true)
  expect(await h.read('links', sessionCard(detached))).toEqual({ status: 'unavailable' })
  expect(await h.read('resolve', runLink(detached)!)).toEqual({ status: 'unavailable' })
  const copilot = createRun(h.db, { provider: 'copilot', nativeRef: 'copilot-ref', folder: h.root, instruction: 'Copilot fixture',
    permissionProfile: 'auto', model: 'fixture', effort: null, status: 'idle' })
  const resolve = { action: 'work', workSection: 'resolve', workTarget: runLink(copilot) }
  expect(await h.api.read(resolve)).toEqual({ status: 'unavailable' })
  const home = mobileHome(h.deps, 'phone', h.current)
  expect(unpack(await home('phone', { ...resolve, includeCopilot: true }) as Envelope)).toMatchObject({
    item: { session: sessionCard(copilot) },
  })
  const modern = h.connect({ ...h.deps, copilotHome: () => true })
  expect(unpack(await modern.read(resolve))).toMatchObject({ item: { session: sessionCard(copilot) } })
  expect(h.plan).not.toHaveBeenCalled()
})

it('does not offer another page when the last publication is already a manual link', async () => {
  const h = await setup()
  const url = 'https://claude.ai/artifact/duplicate'
  recordArtifacts(h.db, { ...noArtifactFinds(), published: [{ url, by: h.run.nativeRef, title: 'Published', at: 1 }] })
  linkWork(h.db, h.url, objectUrl(h.db, 'site', 'claude-artifacts:' + url), 'manual')
  for (let i = 0; i < 15; i++) {
    const todo = createTodo(h.db, { text: 'Task ' + i, by: 'chad', origin: 'manual' })
    linkWork(h.db, h.url, objectUrl(h.db, 'task', todo.id), 'manual')
  }
  const page = unpack<{ items: unknown[]; more: boolean }>(await h.read('links', h.card))
  expect(page.items).toHaveLength(16)
  expect(page.more).toBe(false)
})

it('allocates addresses for the displayed publication page only', async () => {
  const h = await setup()
  const published = Array.from({ length: 19 }, (_, index) => ({
    url: 'https://claude.ai/artifact/synthetic-' + index, by: h.run.nativeRef, title: 'Published ' + index, at: index + 1,
  }))
  recordArtifacts(h.db, { ...noArtifactFinds(), published })
  const count = () => stmt(h.db, "SELECT count(*) AS n FROM orbit_object_ids WHERE kind='site'").get()?.n
  expect(count()).toBe(0)
  const second = unpack<{ items: unknown[]; more: boolean }>(await h.read('links', h.card, 16))
  expect(second.items).toHaveLength(3)
  expect(second.more).toBe(false)
  expect(count()).toBe(3)
  const first = unpack<{ items: unknown[]; more: boolean }>(await h.read('links', h.card))
  expect(first.items).toHaveLength(16)
  expect(first.more).toBe(true)
  expect(count()).toBe(19)
})

it('paginates and visits only the requested page of related detail records', async () => {
  const h = await setup()
  for (let index = 0; index < 18; index++) {
    const draft = h.portable.save({ schemaVersion: 2, name: `Example ${index}`, instructions: 'Fixture' })
    linkWork(h.db, h.url, objectUrl(h.db, 'agent', draft.id), 'manual')
  }
  expect(unpack(await h.read('links', h.card))).toMatchObject({ items: expect.any(Array), more: true })
  expect(h.mobileDraft).toHaveBeenCalledTimes(16)
  const page = unpack<{ items: unknown[]; more: boolean }>(await h.read('links', h.card, 16))
  expect(page.items).toHaveLength(2)
  expect(page.more).toBe(false)
  expect(h.mobileDraft).toHaveBeenCalledTimes(18)
  expect(h.plan).not.toHaveBeenCalled()
})

it('atomically links one new task across retries and rejects arbitrary session links', async () => {
  const h = await setup()
  const generation = unpack<Agenda>(await h.dispatch({ action: 'work', workSection: 'today' })).meetings[1]!.generation
  const add = { action: 'workMeetingTaskAdd', id: randomUUID(), workTarget: meeting, generation, text: '  Check the schedule  ' }
  expect(await Promise.all([h.dispatch(add), h.dispatch(add)])).toEqual([{ status: 'accepted' }, { status: 'accepted' }])
  expect(await h.connection()(add)).toEqual({ status: 'accepted' })
  expect(await h.dispatch({ action: 'workReceipt', id: add.id })).toEqual({ status: 'accepted' })
  expect(await h.dispatch({ ...add, text: 'Another task' })).toEqual({ status: 'conflict' })
  const { todos } = listTodos(h.db, Date.now(), [])
  expect(todos).toHaveLength(1)
  expect(todos[0]?.text).toBe('Check the schedule')
  const task = objectUrl(h.db, 'task', todos[0]!.id)
  expect(h.todosChanged).toHaveBeenCalledTimes(1)
  expect(h.linksChanged.mock.calls).toEqual([[meeting, task]])
  const follow = { action: 'workMeetingFollowUp', id: randomUUID(), workTarget: meeting, generation, session: h.card }
  expect(await h.dispatch(follow)).toEqual({ status: 'invalid' })
  expect(linkedWork(h.db, meeting)).toEqual([{ url: task, source: 'manual' }])
  expect(unpack(await h.read('links', meeting))).toMatchObject({ items: [
    { kind: 'task', title: 'Check the schedule', address: task },
  ] })

})

it('checks the live grant and the reviewed meeting after waiting for Plan', async () => {
  const h = await setup()
  const generation = (await h.today()).meetings[1]!.generation
  const request = { action: 'workMeetingTaskAdd', id: randomUUID(), workTarget: meeting, generation, text: 'Review results' }
  h.extend(false)
  expect(await h.mutate(request)).toEqual({ status: 'locked' })
  expect(await h.read('today')).toEqual({ status: 'locked' })
  h.extend(true)
  h.controls(false)
  expect(await h.mutate(request)).toEqual({ status: 'locked' })
  expect(await h.read('today')).toEqual({ status: 'locked' })
  expect(h.plan).toHaveBeenCalledTimes(1)
  h.controls(true)
  expect(await h.mutate(request)).toEqual({ status: 'stale' })
  const next = (await h.today()).meetings[1]!.generation
  const loading = deferred<string | null>()
  h.plan.mockReturnValueOnce(loading.promise)
  const write = h.mutate({ ...request, generation: next })
  h.controls(false)
  h.controls(true)
  loading.resolve(JSON.stringify(h.state))
  expect(await write).toEqual({ status: 'locked' })
  h.state.active = h.state.accounts[1]!.key
  expect(await h.mutate({ ...request, generation: next })).toEqual({ status: 'stale' })
  expect(listTodos(h.db, Date.now(), []).todos).toEqual([])
  expect(h.linksChanged).not.toHaveBeenCalled()
  h.revoke()
  expect(await h.read('today')).toEqual({ status: 'locked' })
})

it('rolls back the linked task if the link cannot be saved', async () => {
  const h = await setup()
  const generation = (await h.today()).meetings[1]!.generation
  const request = { action: 'workMeetingTaskAdd', id: randomUUID(), workTarget: meeting, generation, text: 'Check the report' }
  h.db.exec(`CREATE TRIGGER simulated_link_failure BEFORE INSERT ON linked_work
    BEGIN SELECT RAISE(ABORT, 'Fixture failure'); END`)
  expect(await h.mutate(request)).toEqual({ status: 'failed' })
  expect(listTodos(h.db, Date.now(), []).todos).toEqual([])
  expect(stmt(h.db, 'SELECT 1 FROM mobile_receipts').get()).toBeUndefined()
  expect(h.linksChanged).not.toHaveBeenCalled()
  expect(h.todosChanged).not.toHaveBeenCalled()
  h.db.exec('DROP TRIGGER simulated_link_failure')
  expect(await h.mutate(request)).toEqual({ status: 'accepted' })
})
