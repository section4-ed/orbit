// @vitest-environment node
import { StatementSync } from 'node:sqlite'
import { mkdir, readFile, realpath, rename, symlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { deferred } from '../../deferred'
import { saveAttachments } from '../../../src/main/attachments'
import * as localImages from '../../../src/main/localImages'
import * as fileBoundary from '../../../src/shared/attachments'
import * as atomic from '../../../src/main/fsAtomic'
import * as tickets from '../../../src/main/store/tickets'
import * as reviews from '../../../src/main/managedRequests'
import { trackOrbitSession } from '../../../src/main/store/external'
import { setSetting } from '../../../src/main/store/settings'
import { APPEARANCE_KEY, mobileColors, WINDOW_GROUND_KEY } from '../../../src/shared/themes'
import { threadTickets } from '../../../src/main/mobile/tickets'
import { mobileAlerts } from '../../../src/main/mobile/alerts'
import { boardProjection } from '../../../src/main/boardProjection'
import { boardRows } from '../../../src/main/outside/file'
import { mobileHome, mobileSummary } from '../../../src/main/mobile/home'
import * as mobileMessages from '../../../src/main/mobile/message'
import { mobileRun, targetOf } from '../../../src/main/mobile/run'
import * as sessions from '../../../src/main/sessions'
import * as sharedBoard from '../../../src/shared/board'
import { boardLayout, makeGroup, setPinned, ungroup } from '../../../src/main/store/board'
import { transaction } from '../../../src/main/store/db'
import { createTodo, setSessionDone } from '../../../src/main/store/todos'
import { appendEvent, createRun, getRun, listBoardRuns, markOutputSeen, runDoneMark, setManagedResult, setNativeRef, setRunDone, setRunModel, setRunStatus, setWaitsOnYou } from '../../../src/main/store/runs'
import { renameInOrbit } from '../../../src/main/store/sessionTitles'
import { choiceForModel, listedModels } from '../../../src/shared/models'
import { arrangeBoard, boardFamilies, childPinKey, groupCardKey, sessionRefKey } from '../../../src/shared/board'
import { PREVIOUS_MS, RECENT_MS } from '../../../src/shared/outside'
import { pinnedTabs } from '../../../src/renderer/tabs/pinnedTabs'
import type { CliProvider } from '../../../src/shared/types'
import { sessionToolHandlers } from '../../../src/main/sessionTools/tools'
import { TurnWaits } from '../../../src/main/sessionTools/waits'
import { currentComposerRequest } from '../../../src/main/sessionTools/directedChild'
import { pilot } from './host'

type Board = {
  theme: { id: string }
  status: string
  models: { id: string; effort: string; label: string; provider?: CliProvider }[]
  projects: { id: string; label: string }[]
  cards: {
    session: string
    title: string
    section: string
    pinned: boolean
    completion?: { generation: string; done: boolean; family?: { generation: string; sideCount: number } }
    pin?: { generation: string; pinned: boolean; group?: string }
    group?: string
    parent?: string
    parentTitle?: string
    sideSession?: boolean
    differentFolder?: boolean
    provider?: CliProvider | 'openrouter'
    startedByManagedAgent?: true
    priorityRequest?: boolean
    unseen?: boolean
    activeAt: number
    workingSince?: number
  }[]
  revision: string
  boardDigest?: string
  prefixDigest?: string
  prefixUnchanged?: boolean
  prefixMore?: boolean
  more: boolean
}

async function setup(provider: CliProvider = 'claude') {
  const h = await pilot()
  onTestFinished(h.dispose)
  let active = true
  let interactive = false
  let extended = false
  let controlRevision = 0
  const boardChanged = vi.fn()
  const mobileOutputSeen = vi.fn()
  const hidden = new Set<string>()
  const model = listedModels(provider, {}).find(m => !m.route)!
  const deps = { ...h.deps, claude: { currentRequest: () => undefined }, providerShown: (p: string) => !hidden.has(p),
    homeCopilotGrant: () => extended ? 'fixture-' + controlRevision : undefined,
    startingChoice: () => choiceForModel(model.id, false, undefined, provider),
    interactive: () => interactive, extended: () => extended, controlRevision: () => controlRevision, boardChanged, mobileOutputSeen }
  const connect = () => mobileHome(deps, 'phone', () => active)
  const handle = connect()
  const send = (value: object) => handle('phone', value)
  const board = async () => await send({ action: 'read' }) as Board
  const page = await board()
  const start = { action: 'start', project: page.projects[0]!.id, text: 'Start a test', revision: page.revision,
    model: page.models[0]!.id, effort: page.models[0]!.effort, id: 'first' }
  return { ...h, deps, start, hidden, connect, handle, send, board, page, revoke: () => { active = false },
    controls: (enabled: boolean, grantExtended = enabled) => {
      interactive = enabled
      extended = grantExtended
      controlRevision++
    }, boardChanged }
}

it('shares only verified linked issue IDs and states with each card and thread, rereading just changed sessions', async () => {
  const h = await setup()
  const { db } = h.deps
  const parent = getRun(db, h.runId)!
  const child = await h.deps.supervisor.startRun('codex', { text: 'Review', images: [] }, {
    folder: h.root, parentRef: sessionRefKey(parent.provider, parent.nativeRef!),
  })
  const projection = boardProjection(db, () => ({}))
  const home = mobileHome({ ...h.deps, displayBoard: projection }, 'phone', () => true)
  const read = async () => await home('phone', { action: 'read', trackBoard: true }) as Board
  const load = vi.spyOn(tickets, 'ticketsBySession')
  onTestFinished(() => { load.mockRestore() })
  const before = await read()
  expect(load).toHaveBeenCalledTimes(1)
  expect(before.cards).toHaveLength(2)
  const issue = (id: string, url: string | null = `https://linear.app/sample/issue/${id}/private-title?extra=secret`) => ({
    at: 1, createdAt: 1, ticket: { id, url, title: 'Private title', description: 'Private details',
      status: 'Done', statusType: null, updatedAt: null },
  })
  tickets.recordTickets(db, child.provider, child.nativeRef!, {
    created: [issue('APP-1'), issue('APP-2'), issue('APP-3', null), issue('APP-4', 'https://linear.app/sample/issue/APP-40'),
      issue('APP-5', 'https://other.example/sample/issue/APP-5')],
    seen: [issue('APP-6')],
  }, 1)
  projection.changed({ kind: 'sessions', runIds: [child.id] })
  const after = await read()
  expect(after.boardDigest).not.toBe(before.boardDigest)
  const side = after.cards.find(card => card.parent)!
  const items = ['APP-1', 'APP-2'].map(id => ({ id, workspace: 'sample', state: 'completed' }))
  const expected = { items, total: 2, done: 2, working: false }
  expect(side).toHaveProperty('tickets', expected)
  expect(after.cards.find(card => !card.parent)).not.toHaveProperty('tickets', expect.anything())
  expect(await home('phone', { action: 'read', session: side.session })).toHaveProperty('tickets', expected)
  projection.changed({ kind: 'sessions', runIds: [], heartbeatIds: [child.id] })
  expect(await read()).toEqual(after)
  expect(await home('phone', { action: 'read', session: side.session })).toHaveProperty('tickets', expected)
  expect(load).toHaveBeenCalledTimes(2)
  expect(load).toHaveBeenLastCalledWith(db, [{ provider: child.provider, nativeRef: child.nativeRef }])

  tickets.applyTicketStates(db, ['APP-1'], [{ id: 'APP-1', status: 'Done', statusType: 'started' }], 2)
  projection.changed({ kind: 'sessions', runIds: [child.id] })
  const refreshed = await read()
  expect(refreshed.boardDigest).not.toBe(after.boardDigest)
  expect(refreshed.cards.find(card => card.parent)).toHaveProperty('tickets.items.0.state', 'started')
  expect(await h.board()).toHaveProperty('cards', refreshed.cards)
})

it('keeps the conversation badge when only the exact message framing leaves room', async () => {
  const h = await setup()
  const { db } = h.deps
  const run = getRun(db, h.runId)!
  tickets.recordTickets(db, run.provider, run.nativeRef!, {
    created: [{ at: 1, createdAt: 1, ticket: { id: 'APP-1', url: 'https://linear.app/sample/issue/APP-1',
      title: 'Example', status: null, statusType: null, updatedAt: null, description: null } }], seen: [],
  }, 1)
  const badge = threadTickets(db, run, {}, 64_000)
  expect(badge?.items[0]?.id).toBe('APP-1')
  const space = 64_000 - Buffer.byteLength(JSON.stringify({ messages: [''], tickets: badge }))
  const page = { messages: ['x'.repeat(space)] }
  expect(threadTickets(db, run, page, 30)).toEqual(badge)
  expect(threadTickets(db, run, { messages: ['x'.repeat(space + 1)] }, 30)).toBeUndefined()
})

it('keeps the full progress count for bulk ticket creation without crowding out messages', async () => {
  const h = await setup()
  const { db } = h.deps
  const run = getRun(db, h.runId)!
  const created = Array.from({ length: 200 }, (_, i) => ({
    at: 1, createdAt: i, ticket: { id: `APP-${i}`, url: `https://linear.app/sample/issue/APP-${i}`,
      title: 'Example', status: i === 198 ? 'In Progress' : i % 2 ? 'Done' : 'Todo', statusType: null, updatedAt: null, description: null },
  }))
  for (let i = 0; i < 4; i++) appendEvent(db, run.id, { type: 'message', role: 'user', text: '界'.repeat(4800), final: true })
  const before = await h.send({ action: 'read', session: h.page.cards[0]!.session }) as { status: string; messages: string[] }
  tickets.recordTickets(db, run.provider, run.nativeRef!, { created, seen: [] }, 1)
  const page = await h.send({ action: 'read', session: h.page.cards[0]!.session }) as {
    status: string; tickets: { total: number; done: number; items: unknown[] }; messages: string[]
  }
  expect(page.tickets).toMatchObject({ total: 200, done: 100, working: true })
  expect(page.tickets.items.length).toBeLessThan(200)
  expect(page.tickets.items[0]).toMatchObject({ id: 'APP-0' })
  expect(page.messages).toEqual(before.messages)
  expect(page.messages.length).toBeGreaterThanOrEqual(4)
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(64_000)
})

it('follows only the Mac color choice on board, open conversation and reconnect reads', async () => {
  const h = await setup()
  const { db } = h.deps
  const read = { action: 'read', session: h.page.cards[0]!.session }
  expect(h.page).toMatchObject({ theme: { id: 'default' } })
  setSetting(db, APPEARANCE_KEY, '{"color":"nord","text":"paper","icon":"seti"}')
  expect((await h.board()).theme).toEqual({ id: 'nord' })
  setSetting(db, APPEARANCE_KEY, '{"color":"light"}')
  expect(await h.send(read)).toMatchObject({ theme: { id: 'light' } })
  expect(await h.connect()('phone', { action: 'read' })).toMatchObject({ theme: { id: 'light' } })
  for (const value of ['broken', '{"color":"bad id"}', '{}']) {
    setSetting(db, APPEARANCE_KEY, value)
    expect(await h.send(read)).toMatchObject({ status: 'ok', theme: { id: 'default' } })
  }
})

it('sends only bounded resolved colors for the active file theme', async () => {
  const h = await setup()
  const colors = mobileColors(() => [255, 255, 255, 255])!
  const customTheme = { id: 'custom', colors: { ...colors, extra: 'private' }, file: 'private.json' }
  const { db } = h.deps
  setSetting(db, WINDOW_GROUND_KEY, JSON.stringify({ kind: 'light', background: '#fff', customTheme }))
  setSetting(db, APPEARANCE_KEY, '{"color":"custom"}')
  expect((await h.board()).theme).toEqual({ id: 'custom', light: true, colors })
  setSetting(db, APPEARANCE_KEY, '{"color":"slate"}')
  expect((await h.board()).theme).toEqual({ id: 'slate' })
})

it('sends unseen only for a recent row with output the Mac has not seen', async () => {
  const h = await setup()
  const { db } = h.deps
  const run = getRun(db, h.runId)!
  expect(h.page.cards[0]).toMatchObject({ section: 'Recent · Idle', unseen: true })
  expect(h.page.cards[0]?.workingSince).toBeUndefined()

  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(run.lastEventAt!) + RECENT_MS)
  onTestFinished(() => { clock.mockRestore() })
  const older = (await h.board()).cards[0]!
  expect(older).toMatchObject({ section: 'Previous work' })
  expect(older.unseen).toBeUndefined()

  setPinned(db, sessionRefKey(run.provider, run.nativeRef!), true)
  expect((await h.board()).cards[0]).toMatchObject({ section: 'Recent · Idle', unseen: true })
  expect(markOutputSeen(db, run.id)).toBe(true)
  expect((await h.board()).cards[0]!.unseen).toBeUndefined()
})

it('orders Recent by the newest unread result in each family, then viewed pins', async () => {
  const h = await setup()
  const { db } = h.deps
  const now = Date.now()
  const seed = (title: string, age: number, { parentRef, unread = false, pinned = false }: {
    parentRef?: string; unread?: boolean; pinned?: boolean
  } = {}) => {
    const run = createRun(db, { provider: 'codex', folder: h.root, nativeRef: title, instruction: title,
      model: 'gpt-5.5', effort: null, status: 'idle', permissionProfile: 'auto', parentRef })
    db.prepare('UPDATE runs SET last_event_at = ?, has_output = ? WHERE id = ?').run(now - age, Number(unread), run.id)
    if (pinned) setPinned(db, sessionRefKey(run.provider, title), true)
    return run
  }
  db.prepare("UPDATE runs SET permission_profile = 'full' WHERE id = ?").run(h.runId)
  const family = seed('Viewed root', 4000, { pinned: true })
  const side = seed('Newest side result', 2000, { unread: true, parentRef: sessionRefKey(family.provider, family.nativeRef!) })
  seed('Earlier unread pin', 3000, { unread: true, pinned: true })
  seed('Viewed pin', 1000, { pinned: true })
  seed('Viewed', 500)
  const projection = boardProjection(db, () => ({}))
  const home = mobileHome({ ...h.deps, displayBoard: projection }, 'phone', () => true)
  const read = async (pinnedOnly = false) => (await home('phone', { action: 'read', pinnedOnly, trackBoard: true }) as Board).cards
  const first = await read()
  expect(first.map(card => card.title)).toEqual(['Newest side result', 'Viewed root', 'Earlier unread pin', 'Viewed pin', 'Viewed'])
  expect(first[0]).toMatchObject({ parent: first[1]!.session, unseen: true, activeAt: now - 2000 })
  expect(first[1]?.activeAt).toBe(now - 4000)
  expect((await read(true)).map(card => card.title)).toEqual(['Earlier unread pin', 'Viewed pin', 'Viewed root'])
  markOutputSeen(db, side.id)
  projection.changed({ kind: 'sessions', runIds: [side.id] })
  expect((await read()).map(card => card.title)).toEqual(['Earlier unread pin', 'Viewed pin', 'Viewed root', 'Newest side result', 'Viewed'])
})

it('acknowledges only a current displayed result and refreshes that run on the board', async () => {
  const h = await setup()
  const { db, mobileOutputSeen } = h.deps
  const projection = boardProjection(db, () => ({}))
  mobileOutputSeen.mockImplementation(runId => projection.changed({ kind: 'sessions', runIds: [runId] }))
  const home = mobileHome({ ...h.deps, displayBoard: projection }, 'phone', () => true)
  const send = (request: object) => home('phone', request)
  const gets = vi.spyOn(StatementSync.prototype, 'get')
  onTestFinished(() => gets.mockRestore())
  const stampReads = () => gets.mock.contexts.filter(context =>
    (context as StatementSync).sourceSQL.includes("json_extract(m.payload, '$.final')")).length
  const session = h.page.cards[0]!.session
  const read = { action: 'read', session, trackTranscript: true, trackResultSeen: true }
  const ack = (generation: string, target = session) => ({ action: 'resultSeen', session: target, generation })
  const full = async (extra = {}) => await send({ ...read, ...extra }) as {
    status: string; resultSeenToken?: string; transcriptDigest: string; transcriptUnchanged?: boolean
  }
  expect((await full()).resultSeenToken).toBeUndefined()
  h.controls(true, false)
  expect((await full()).resultSeenToken).toBeUndefined()
  h.controls(true)
  expect(await send({ ...read, trackResultSeen: undefined })).not.toHaveProperty('resultSeenToken')
  expect(stampReads()).toBe(0)
  const original = await full()
  expect(original.resultSeenToken).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(stampReads()).toBe(0)
  expect(await full({ transcriptDigest: original.transcriptDigest })).toMatchObject({
    transcriptUnchanged: true, resultSeenToken: original.resultSeenToken,
  })
  expect(getRun(db, h.runId)?.outputSeenAt).toBeNull()
  expect(mobileOutputSeen).not.toHaveBeenCalled()
  expect(await home('other', ack(original.resultSeenToken!))).toEqual({ status: 'denied' })
  expect(await send(ack(original.resultSeenToken!, session.replace(/^[^:]+/, 'another-run')))).toEqual({ status: 'stale' })
  expect(await h.connect()('phone', ack(original.resultSeenToken!))).toEqual({ status: 'stale' })

  h.agent.emit(h.runId, { type: 'turn.started' })
  h.agent.emit(h.runId, { type: 'message', role: 'assistant', text: 'The newer result', final: true })
  h.agent.emit(h.runId, { type: 'turn.completed' })
  projection.changed({ kind: 'sessions', runIds: [h.runId] })
  expect(await send(ack(original.resultSeenToken!))).toEqual({ status: 'stale' })
  const latest = await full()
  expect(latest.resultSeenToken).toBeDefined()
  expect(latest.resultSeenToken).not.toBe(original.resultSeenToken)
  const boardRead = { action: 'read' }
  expect((await send(boardRead) as Board).cards[0]?.unseen).toBe(true)
  expect(stampReads()).toBe(1)
  expect(await send(ack(latest.resultSeenToken!))).toEqual({ status: 'stale' })
  expect(stampReads()).toBe(1)
  const beforeGrantChange = await full()
  h.controls(false)
  expect(await send(ack(beforeGrantChange.resultSeenToken!))).toEqual({ status: 'denied' })
  h.controls(true)
  expect(await send(ack(beforeGrantChange.resultSeenToken!))).toEqual({ status: 'stale' })
  expect(getRun(db, h.runId)?.outputSeenAt).toBeNull()
  expect(mobileOutputSeen).not.toHaveBeenCalled()

  const displayed = await full()
  expect(await send(ack(displayed.resultSeenToken!))).toEqual({ status: 'ok' })
  expect(stampReads()).toBe(3)
  expect(await send(ack(displayed.resultSeenToken!))).toEqual({ status: 'stale' })
  expect(mobileOutputSeen).toHaveBeenCalledExactlyOnceWith(h.runId)
  expect((await send(boardRead) as Board).cards[0]?.unseen).toBeUndefined()
  const acknowledged = stampReads()
  expect((await full()).resultSeenToken).toBeUndefined()
  expect(stampReads()).toBe(acknowledged)
})

it('keeps a visible answer readable and acknowledges it after a window of withheld replies', async () => {
  const h = await setup()
  h.controls(true)
  const { db } = h.deps
  const session = h.page.cards[0]!.session
  const read = { action: 'read', session, trackTranscript: true, trackResultSeen: true }
  const before = await h.send(read) as { status: string; messages: string[]; resultSeenToken: string }
  expect(before.resultSeenToken).toBeDefined()
  for (let i = 0; i < 12; i++) {
    const messageSeq = appendEvent(db, h.runId, { type: 'message', role: 'user', text: 'Withheld', final: true })
    appendEvent(db, h.runId, { type: 'delivery.uncertain', resend: 'none', messageSeq, text: 'Withheld' })
    appendEvent(db, h.runId, { type: 'delivery.resolved', withheldMessageSeq: messageSeq })
  }
  const page = await h.send(read) as typeof before
  expect(page.messages).toEqual(before.messages)
  expect(await h.connect()('phone', read)).toMatchObject({ messages: before.messages })
  expect(page.resultSeenToken).toBeDefined()
  expect(page.resultSeenToken).not.toBe(before.resultSeenToken)
  expect(await h.send({ action: 'resultSeen', session, generation: page.resultSeenToken })).toEqual({ status: 'ok' })
})

it('reuses clipped messages and unread answer metadata across polls, controls and appends', async () => {
  const h = await setup()
  h.controls(true)
  const { db } = h.deps
  const run = getRun(db, h.runId)!
  for (let i = 0; i < 11; i++) appendEvent(db, run.id, {
    type: 'message', role: 'user', text: `${i}`.padEnd(2600, 'x'), final: true,
    ...(i === 10 ? { images: [{ mediaType: 'text/plain', name: 'notes.txt', path: join(h.root, 'notes.txt') },
      { mediaType: 'image/png', path: join(h.root, 'sample.png') }] } : {}),
  })
  const cluster = '👩🏽‍💻'
  const ending = '\n```\n\n**Ready**'
  const answer = '## Long result\n\n```txt\n' + cluster.repeat(4) + 'x'.repeat(5980 - ending.length) + ending
  appendEvent(db, run.id, { type: 'message', role: 'assistant', text: answer, final: true })

  const all = vi.spyOn(StatementSync.prototype, 'all')
  const gets = vi.spyOn(StatementSync.prototype, 'get')
  const details = vi.spyOn(mobileMessages, 'messageDetail')
  onTestFinished(() => { all.mockRestore(); gets.mockRestore(); details.mockRestore() })
  const counts = () => {
    const payloads = all.mock.results.flatMap((result, i) => result.type === 'return' &&
      (all.mock.contexts[i] as StatementSync).sourceSQL.startsWith('SELECT seq, payload, CASE WHEN seq = 1')
      ? (result.value as { payload: string }[]) : [])
    return { rows: payloads.length, bytes: payloads.reduce((sum, row) => sum + Buffer.byteLength(row.payload), 0),
      details: details.mock.calls.length, stamps: gets.mock.contexts.filter(context =>
        (context as StatementSync).sourceSQL.includes("json_extract(m.payload, '$.final')")).length }
  }
  type Thread = { messages: string[]; details: unknown[]; messageKeys: string[]; transcriptDigest: string; resultSeenToken?: string }
  const session = h.page.cards[0]!.session
  const read = { action: 'read', session, trackTranscript: true, trackResultSeen: true }
  const full = async (send: (value: typeof read) => Promise<unknown> = h.send) => await send(read) as Thread
  const fresh = () => full(value => h.connect()('phone', value))
  const body = ({ transcriptDigest: _digest, resultSeenToken: _token, ...wire }: Thread) => wire
  const original = await full()
  expect(original.messageKeys).toHaveLength(12)
  expect(original.messages.at(-1)?.startsWith('…\n\n' + cluster.repeat(2))).toBe(true)
  expect(original.details.at(-2)).toEqual({ files: ['notes.txt'], images: 1 })
  expect(original.details.at(-1)).toMatchObject({ markdown: expect.arrayContaining([
    expect.objectContaining({ t: 'code', v: expect.stringMatching(`^${cluster}`) }),
  ]) })
  expect(original.resultSeenToken).toMatch(/^[A-Za-z0-9_-]{43}$/)
  const warm = counts()
  expect(warm).toMatchObject({ rows: 12, details: 12, stamps: 0 })
  expect(warm.bytes).toBeGreaterThan(12 * 2600)
  const refresh = { ...read, transcriptDigest: original.transcriptDigest }
  for (let i = 0; i < 10; i++) expect(await h.send(refresh)).toMatchObject({
    transcriptUnchanged: true, resultSeenToken: original.resultSeenToken,
  })

  setSetting(db, APPEARANCE_KEY, '{"color":"light"}')
  tickets.recordTickets(db, run.provider, run.nativeRef!, {
    created: [{ at: 1, createdAt: 1, ticket: { id: 'APP-8', url: 'https://linear.app/sample/issue/APP-8',
      title: 'Fixture', status: 'Done', statusType: null, updatedAt: null, description: null } }], seen: [],
  }, 1)
  expect(await h.send(refresh)).toMatchObject({ transcriptUnchanged: true, resultSeenToken: original.resultSeenToken,
    theme: { id: 'light' }, tickets: { items: [{ id: 'APP-8', state: 'completed' }] } })
  expect(counts()).toEqual(warm)

  const event = { type: 'message', role: 'assistant', text: '## Next result', final: true } as const
  const seq = appendEvent(db, run.id, event)
  const updated = await full()
  expect(updated.messageKeys).toEqual([...original.messageKeys.slice(1), String(seq)])
  expect(updated.resultSeenToken).not.toBe(original.resultSeenToken)
  expect(counts()).toEqual({ rows: 13, bytes: warm.bytes + Buffer.byteLength(JSON.stringify(event)), details: 13, stamps: 0 })
  expect(body(updated)).toEqual(body(await fresh()))
  expect(Buffer.byteLength(JSON.stringify(updated))).toBeLessThanOrEqual(64_000)

  const ack = (generation: string) => h.send({ action: 'resultSeen', session, generation })
  const beforeGrant = counts()
  h.controls(false)
  const standard = await h.send({ ...read, transcriptDigest: updated.transcriptDigest })
  expect(standard).not.toHaveProperty('resultSeenToken')
  expect(standard).not.toHaveProperty('transcriptUnchanged')
  h.controls(true)
  expect(await ack(updated.resultSeenToken!)).toEqual({ status: 'stale' })
  const replaced = await full()
  expect(replaced.transcriptDigest).not.toBe(updated.transcriptDigest)
  expect(replaced.resultSeenToken).not.toBe(updated.resultSeenToken)
  expect(counts()).toMatchObject({ rows: beforeGrant.rows + 24, details: beforeGrant.details + 24, stamps: beforeGrant.stamps })
  expect(body(replaced)).toEqual(body(await fresh()))

  // A non-message event fences the prior offer without decoding that answer again.
  const beforeTail = counts()
  appendEvent(db, run.id, { type: 'turn.completed' })
  expect(await ack(replaced.resultSeenToken!)).toEqual({ status: 'stale' })
  const offered = await full()
  expect(offered.resultSeenToken).not.toBe(replaced.resultSeenToken)
  expect(offered.transcriptDigest).toBe(replaced.transcriptDigest)
  expect(counts()).toEqual({ ...beforeTail, stamps: beforeTail.stamps + 1 })
  expect(await ack(offered.resultSeenToken!)).toEqual({ status: 'ok' })
  expect(await ack(offered.resultSeenToken!)).toEqual({ status: 'stale' })
  expect((await full()).resultSeenToken).toBeUndefined()
  expect((await fresh()).resultSeenToken).toBeUndefined()
})

it('drops cached excerpts when the session loses access or is replaced at the same event sequence', async () => {
  const h = await setup()
  const { db } = h.deps
  const details = vi.spyOn(mobileMessages, 'messageDetail')
  onTestFinished(() => details.mockRestore())
  const session = h.page.cards[0]!.session
  const read = { action: 'read', session, trackTranscript: true }
  const first = await h.send(read)
  if (!('transcriptDigest' in first)) throw new Error('Missing transcript')
  expect(details).toHaveBeenCalledTimes(2)
  const refresh = { ...read, transcriptDigest: first.transcriptDigest }
  h.hidden.add('claude')
  expect(await h.send(refresh)).toEqual({ status: 'unavailable' })
  expect(details).toHaveBeenCalledTimes(2)
  h.hidden.delete('claude')
  const restored = await h.send(refresh)
  expect(restored).toMatchObject({ messages: ['Check the checkout totals', 'Two checks failed. Should I rerun them?'] })
  expect(details).toHaveBeenCalledTimes(4)
  expect(restored).not.toHaveProperty('transcriptUnchanged')

  setNativeRef(db, h.runId, 'replacement-fixture')
  const replacement = (await h.board()).cards[0]!.session
  expect(replacement).not.toBe(session)
  const page = await h.send({ ...refresh, session: replacement })
  expect(page).toMatchObject({ session: replacement, messageKeys: expect.any(Array) })
  expect(page).not.toHaveProperty('transcriptUnchanged')
  expect(details).toHaveBeenCalledTimes(6)
  expect(await h.send(read)).toEqual({ status: 'unavailable' })
})

it('issues no seen token when the final answer is absent from the displayed tail', async () => {
  const h = await setup()
  h.controls(true)
  const read = { action: 'read', session: h.page.cards[0]!.session, trackTranscript: true, trackResultSeen: true }
  appendEvent(h.deps.db, h.runId, { type: 'message', role: 'assistant', text: 'Unfinished reply', final: false })
  expect(await h.send(read)).not.toHaveProperty('resultSeenToken')
  expect(getRun(h.deps.db, h.runId)?.outputSeenAt).toBeNull()
  expect(h.deps.mobileOutputSeen).not.toHaveBeenCalled()
})

async function workingBoard() {
  const h = await setup()
  const { db } = h.deps
  let now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => ++now)
  onTestFinished(() => { clock.mockRestore() })
  const start = (name: string, parentRef?: string) => createRun(db, {
    instruction: name, provider: 'codex', model: 'default', effort: null, folder: h.root, status: 'running',
    nativeRef: name, permissionProfile: 'auto', parentRef,
  })
  const read = async (offset = 0, pinnedOnly = false) => await h.send({ action: 'read', trackBoard: true, offset, pinnedOnly }) as Board
  return { db, start, read, connect: h.connect }
}

it('fits ticket-heavy Home pages to the wire limit without dropping a session between pages', async () => {
  const { db, start, read } = await workingBoard()
  const ids = Array.from({ length: 10 }, (_, i) => {
    const run = start('Batch ' + i)
    const created = Array.from({ length: 100 }, (_, n) => {
      const id = `APP-${1000 + i * 100 + n}`
      return { at: 1, createdAt: n, ticket: { id, url: `https://linear.app/example-workspace/issue/${id}`,
        title: 'Example', status: 'In Progress', statusType: null, updatedAt: null, description: null } }
    })
    tickets.recordTickets(db, run.provider, run.nativeRef!, { created, seen: [] }, 1)
    return run.id
  })
  const first = await read()
  expect(first).toHaveProperty('more', true)
  const last = await read(first.cards.length)
  expect(last).toHaveProperty('more', false)
  expect(last.boardDigest).toEqual(first.boardDigest)
  for (const page of [first, last]) expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(64_000)
  const working = [...first.cards, ...last.cards].filter(card => card.section === 'Working')
  expect(working.map(card => card.session.split(':')[0])).toEqual(ids.reverse())
})

it('holds Working cards and their side sessions through activity, but admits arrivals and pin changes first', async () => {
  const { db, start, read, connect } = await workingBoard()
  const a = start('Alpha')
  const key = sessionRefKey(a.provider, a.nativeRef!)
  const one = start('One', key)
  const two = start('Two', key)
  const b = start('Bravo')
  const working = (page: Board) => page.cards.filter(c => c.section === 'Working').map(c => c.title)
  const first = await read()
  expect(working(first)).toEqual(['Bravo', 'Alpha', 'Two', 'One'])
  appendEvent(db, one.id, { type: 'tool.started', name: 'Read', summary: 'Read a file' })
  const updated = await read()
  expect(working(updated)).toEqual(working(first))
  expect(updated.boardDigest).toBe(first.boardDigest)
  // A fresh connection still starts in newest-activity order.
  expect(working(await connect()('phone', { action: 'read' }) as Board)).toEqual(['Alpha', 'One', 'Two', 'Bravo'])

  setRunStatus(db, two.id, 'idle')
  expect(working(await read())).toEqual(['Bravo', 'Alpha', 'One'])
  setRunStatus(db, a.id, 'idle')
  expect(working(await read())).toEqual(['Bravo', 'One'])
  setRunStatus(db, one.id, 'idle')
  expect(working(await read())).toEqual(['Bravo'])
  appendEvent(db, b.id, { type: 'tool.started', name: 'Read', summary: 'Review' })
  setRunStatus(db, a.id, 'running')
  expect(working(await read())).toEqual(['Alpha', 'Bravo'])
  setPinned(db, sessionRefKey(b.provider, b.nativeRef!), true)
  expect(working(await read())).toEqual(['Bravo', 'Alpha'])
  start('Charlie')
  expect(working(await read())).toEqual(['Bravo', 'Charlie', 'Alpha'])
  setPinned(db, sessionRefKey(b.provider, b.nativeRef!), false)
  expect(working(await read())).toEqual(['Bravo', 'Charlie', 'Alpha'])
})

it('keeps a working session on its page when its tool call lands between page reads', async () => {
  const { db, start, read } = await workingBoard()
  const runs = Array.from({ length: 31 }, (_, i) => start('Review ' + i))
  const first = await read(0)
  expect(first.cards).toHaveLength(30)
  expect(first.cards[0]!.title).toBe('Review 30')
  appendEvent(db, runs[0]!.id, { type: 'tool.started', name: 'Read', summary: 'Review' })
  const next = await read(30)
  expect(next.boardDigest).toBe(first.boardDigest)
  expect(next.cards[0]!.title).toBe('Review 0')
  expect(new Set([...first.cards, ...next.cards].map(c => c.session)).size).toBe(32)
})

it('treats a family returning from Needs you and a directly pinned sibling as arrivals', async () => {
  const { db, start, read } = await workingBoard()
  const parent = start('Parent')
  const key = sessionRefKey(parent.provider, parent.nativeRef!)
  const one = start('One', key)
  const two = start('Two', key)
  start('Other')
  const titles = async () => (await read()).cards.map(c => c.title)
  expect((await titles()).slice(0, 2)).toEqual(['Other', 'Parent'])
  setRunStatus(db, one.id, 'idle')
  setWaitsOnYou(db, one.id, true)
  expect((await read()).cards[0]).toMatchObject({ section: 'Needs you', title: 'One' })
  setWaitsOnYou(db, one.id, false)
  setRunStatus(db, one.id, 'running')
  expect((await titles()).slice(0, 4)).toEqual(['Parent', 'Two', 'One', 'Other'])
  setPinned(db, childPinKey(sessionRefKey(two.provider, two.nativeRef!)), true)
  expect((await titles())[0]).toBe('Two')
  setPinned(db, childPinKey(sessionRefKey(one.provider, one.nativeRef!)), true)
  expect((await titles()).slice(0, 2)).toEqual(['One', 'Two'])
})

it('does not move a pinned working parent for a request hidden by the Pinned filter', async () => {
  const { db, start, read } = await workingBoard()
  const parent = start('Parent')
  const key = sessionRefKey(parent.provider, parent.nativeRef!)
  const child = start('Child', key)
  const other = start('Other')
  setPinned(db, key, true)
  setPinned(db, sessionRefKey(other.provider, other.nativeRef!), true)
  const pinned = async () => (await read(0, true)).cards.map(c => c.title)
  expect(await pinned()).toEqual(['Other', 'Parent'])
  setRunStatus(db, child.id, 'idle')
  setWaitsOnYou(db, child.id, true)
  expect((await read()).cards[0]).toMatchObject({ section: 'Needs you', title: 'Child' })
  expect(await pinned()).toEqual(['Other', 'Parent'])
})

it.each([0, RECENT_MS + 1])('holds idle parents aged %i ms on their page during child activity', async age => {
  const { db, start, read } = await workingBoard()
  const family = (name: string) => {
    const root = start(name)
    setRunStatus(db, root.id, 'idle')
    db.prepare('UPDATE runs SET last_event_at = last_event_at - ? WHERE id = ?').run(age, root.id)
    return start(name + ' worker', sessionRefKey(root.provider, root.nativeRef!))
  }
  const older = family('First')
  family('Second')
  for (let i = 0; i < (age ? 26 : 27); i++) start('Other ' + i)
  const first = await read()
  expect(first.cards[29]!.title).toBe('Second')
  appendEvent(db, older.id, { type: 'tool.started', name: 'Read', summary: 'Review' })
  const last = await read(30)
  expect(last.boardDigest).toBe(first.boardDigest)
  expect(last.cards[0]!.title).toBe('First')
})

it('sends the desktop host and turn start for the live row without its step details', async () => {
  const h = await setup()
  const { db } = h.deps
  const parent = getRun(db, h.runId)!
  const sentAt = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(sentAt)
  onTestFinished(() => { clock.mockRestore() })
  const child = await h.deps.supervisor.startRun('codex', { text: 'Review the checkout', images: [] }, {
    folder: h.root, parentRef: sessionRefKey(parent.provider, parent.nativeRef!), model: 'openrouter/auto-code',
  })
  clock.mockReturnValue(sentAt + 1200)
  h.codex.emit(child.id, { type: 'turn.started' })
  h.codex.emit(child.id, { type: 'tool.started', name: 'Read', summary: 'private-step.txt' })
  const untimed = createRun(db, {
    instruction: 'Untimed run', provider: 'gemini', model: 'gemini-4-hydrogen', effort: null, folder: h.root,
    status: 'running', nativeRef: 'untimed-run', permissionProfile: 'auto',
  })

  db.prepare('UPDATE runs SET started_by_managed_agent = 1 WHERE id = ?').run(parent.id)
  const cardFor = (cards: Board['cards'], id: string) => cards.find(card => card.session.startsWith(id + ':'))!
  const { cards } = await h.board()
  const live = cardFor(cards, child.id)
  expect(live).toMatchObject({ section: 'Working', provider: 'openrouter', workingSince: sentAt })
  expect(live.startedByManagedAgent).toBeUndefined()
  expect(live.unseen).toBeUndefined()
  expect(JSON.stringify(live)).not.toMatch(/private-step\.txt|openrouter\/auto-code/)
  expect(cardFor(cards, parent.id)).toMatchObject({ section: 'Recent · Idle', provider: 'claude', startedByManagedAgent: true, unseen: true })
  expect(cardFor(cards, parent.id).workingSince).toBeUndefined()
  const withoutStart = cardFor(cards, untimed.id)
  expect(withoutStart).toMatchObject({ section: 'Working', provider: 'gemini' })
  expect(withoutStart.workingSince).toBeUndefined()

  h.codex.emit(child.id, { type: 'request.opened', providerRequestId: 'test', kind: 'approval', prompt: {} })
  const waiting = cardFor((await h.board()).cards, child.id)
  expect(waiting).toMatchObject({ section: 'Needs you', provider: 'openrouter', priorityRequest: true })
  expect(waiting.workingSince).toBeUndefined()
  expect(waiting.unseen).toBeUndefined()
})

it('starts a desktop agent interview once and keeps definition review and ordinary starts separate', async () => {
  const h = await setup('claude')
  expect(h.page).toMatchObject({ interviews: true })
  const interview = { ...h.start, action: 'startInterview' }
  const starts = () => h.agent.callsOf('start')
  const before = starts().length
  expect(await h.send({ ...interview, text: '{"schemaVersion":2,"name":"Example"}' })).toEqual({ status: 'reviewOnMac' })
  expect(await h.send({ ...interview, workTarget: 'meeting' })).toEqual({ status: 'invalid' })
  expect(starts()).toHaveLength(before)
  const result = await h.send(interview)
  expect(result).toMatchObject({ status: 'accepted' })
  expect(await h.send(interview)).toEqual(result)
  expect(await h.send(h.start)).toEqual({ status: 'conflict' })
  expect(starts()).toHaveLength(before + 1)
  expect(starts().at(-1)!.firstMessage).toContain('Orbit agent interview.')
  expect(starts().at(-1)!.firstMessage).toContain('Do not perform that work.')
  expect(await h.send({ ...h.start, id: 'plan' })).toMatchObject({ status: 'accepted' })
  expect(starts().at(-1)!.firstMessage).toBe(h.start.text)
})

it('saves one video file across iPhone retries and returns only its name', async () => {
  const h = await setup('codex')
  const clip = { mediaType: 'video/mp4', name: 'Video.mp4', data: Buffer.from('synthetic movie bytes').toString('base64') }
  const request = { ...h.start, text: '', images: [clip] }
  const result = await h.send(request)
  if (!('session' in result) || typeof result.session !== 'string') throw new Error('Missing session')
  expect(await h.connect()('phone', request)).toEqual(result)
  const stored = h.codex.callsOf('start').at(-1)!.images![0]!
  expect(stored).toMatchObject({ name: clip.name, mediaType: clip.mediaType })
  expect(stored.path).toMatch(/\.mp4$/)
  expect(await readFile(stored.path, 'base64')).toBe(clip.data)
  const read = await h.send({ action: 'read', session: result.session })
  expect(read).toMatchObject({ details: [{ files: [clip.name], images: 0 }] })
  expect(JSON.stringify(read)).not.toContain(stored.path)
})

it.each(['claude', 'codex', 'gemini'] as const)('starts and continues one %s card across reconnects', async provider => {
  const h = await setup(provider)
  const bytes = Buffer.alloc(24_000, 42)
  const file = { mediaType: 'text/plain', name: 'input.txt', data: bytes.toString('base64') }
  const initial = { ...h.start, text: '', images: [file] }
  const parsed = vi.spyOn(fileBoundary, 'parseMessage')
  const writes = vi.spyOn(atomic, 'writeFileAtomic')
  onTestFinished(() => { parsed.mockRestore(); writes.mockRestore() })
  const created = await h.send(initial)
  expect(parsed).toHaveBeenCalledTimes(1)
  const filesWritten = () => writes.mock.calls.filter(([, value]) => Buffer.isBuffer(value) && value.equals(bytes))
  expect(filesWritten()).toHaveLength(1)
  expect(created).toMatchObject({ status: 'accepted', session: expect.any(String) })
  const again = h.connect()
  expect(await again('phone', initial)).toEqual(created)
  expect(filesWritten()).toHaveLength(1)
  expect(await again('phone', { action: 'receipt', id: 'first' })).toEqual(created)
  expect(await h.send({ ...initial, images: [{ ...file, data: 'Zm9v' }] })).toEqual({ status: 'conflict' })
  if (!('session' in created) || typeof created.session !== 'string') throw new Error('Missing card')
  const { session } = created
  const agent = provider === 'claude' ? h.agent : h[provider]
  const first = agent.callsOf('start').at(-1)!
  const id = first.cfg.runId
  expect(first.firstMessage).toBe('')
  const stored = first.images![0]!
  expect(stored).toMatchObject({ mediaType: 'text/plain', name: 'input.txt' })
  expect(await readFile(stored.path)).toEqual(bytes)
  expect(listBoardRuns(h.deps.db)).toHaveLength(2)
  expect(getRun(h.deps.db, id)).toMatchObject({ provider, folder: h.root, permissionProfile: 'auto' })
  expect((await h.board()).cards.find(c => c.session === session)).toMatchObject({ provider })
  const read = { action: 'read', session }
  const page = await h.send(read)
  expect(page).toMatchObject({ status: 'ok', session, attachments: true, messages: [''],
    details: [{ files: ['input.txt'], images: 0 }] })
  expect(JSON.stringify(page)).not.toContain(stored.path)
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/q0cAAAAASUVORK5CYII='
  const reply = { action: 'reply', text: 'one more', session, id: 'second', images: [{ mediaType: 'image/png', data: png }] }
  expect(await h.send(reply)).toEqual({ status: 'busy' })
  agent.emit(id, { type: 'turn.completed' })
  expect(await h.send(reply)).toEqual({ status: 'accepted' })
  expect(await again('phone', reply)).toEqual({ status: 'accepted' })
  expect(agent.callsOf('send')).toHaveLength(1)
  const sent = agent.callsOf('send')[0]!
  expect(sent).toMatchObject({ runId: id, text: 'one more', images: [{ mediaType: 'image/png' }] })
  expect(await readFile(sent.images![0]!.path, 'base64')).toBe(png)
  expect(await h.send({ action: 'receipt', session: h.page.cards[0]!.session, id: 'second' })).toEqual({ status: 'missing' })
  agent.emit(id, { type: 'request.opened', providerRequestId: 'q', kind: 'approval', prompt: {} })
  expect(await h.send(read)).toMatchObject({ blocked: 'Review this request on your Mac.' })
  expect(await h.send({ action: 'allow', session, generation: 'q', id: 'three' })).toEqual({ status: 'stale' })
  setNativeRef(h.deps.db, id, 'other')
  expect(await h.send(read)).toEqual({ status: 'unavailable' })
})

it('negotiates eligible Copilot search directly after reconnect without a Home read', async () => {
  const h = await setup()
  const run = createRun(h.deps.db, { provider: 'copilot', folder: h.root, nativeRef: 'sample-report', instruction: 'Sample report',
    model: 'copilot-default', effort: null, status: 'idle', permissionProfile: 'auto' })
  const search = { action: 'search', text: 'Sample report', includeCopilot: true, includeDone: true }
  const send = () => h.connect()('phone', search)
  expect(await send()).toEqual({ status: 'locked' })
  h.controls(true, false)
  expect(JSON.stringify(await send())).not.toContain(run.id)
  h.controls(true)
  expect(await send()).toMatchObject({ status: 'ok', explore: expect.stringContaining(run.id) })
  h.hidden.add('copilot')
  expect(JSON.stringify(await send())).not.toContain(run.id)
})

it('offers Copilot only to opted-in interactive Home clients and starts in an eligible Copilot project', async () => {
  const h = await setup()
  const { db, supervisor } = h.deps
  const folder = join(h.root, 'copilot-project')
  await mkdir(folder)
  const witness = createRun(db, { provider: 'copilot', folder, nativeRef: 'copilot-project', instruction: 'Copilot project',
    model: 'copilot-default', effort: null, status: 'idle', permissionProfile: 'auto' })
  const blocked = createRun(db, { provider: 'copilot', folder, nativeRef: 'full', instruction: 'Copilot Full',
    model: 'copilot-default', effort: null, status: 'idle', permissionProfile: 'full' })
  const held = createRun(db, { provider: 'copilot', folder, nativeRef: 'held', instruction: 'Copilot terminal',
    model: 'copilot-default', effort: null, status: 'idle', permissionProfile: 'auto' })
  const terminal = vi.spyOn(supervisor, 'terminalHolds').mockImplementation(id => id === held.id)
  onTestFinished(() => terminal.mockRestore())
  const opted = { action: 'read', includeCopilot: true, trackBoard: true }
  const board = async (request = opted) => await h.send(request) as Board
  const expectLegacy = (page: Board) => {
    expect(page.cards.every(card => card.provider !== 'copilot')).toBe(true)
    expect(page.models.every(model => model.provider !== 'copilot')).toBe(true)
    expect(page.projects.every(project => project.label !== '~/copilot-project')).toBe(true)
  }
  expectLegacy(await board())
  h.controls(true, false)
  expectLegacy(await board())
  h.controls(true)
  expectLegacy(await h.board())
  expectLegacy(await board({ ...opted, includeCopilot: false }))
  const page = await board()
  const copilot = page.cards.find(card => card.provider === 'copilot')!
  expect(copilot.session).toMatch(new RegExp('^' + witness.id + ':'))
  expect(page.cards.some(card => card.session.startsWith(blocked.id + ':') || card.session.startsWith(held.id + ':'))).toBe(false)
  const model = page.models.find(model => model.provider === 'copilot')!
  expect(model.label).toContain('GitHub Copilot')
  const project = page.projects.find(project => project.label === '~/copilot-project')!
  const read = { ...opted, session: copilot.session }
  expect(await h.send({ ...read, includeCopilot: undefined })).toEqual({ status: 'unavailable' })
  expect(await h.send(read)).toMatchObject({ status: 'ok', title: 'Copilot project' })
  expect(targetOf(witness)).toBeUndefined()
  expect(targetOf(witness, true)).toBeUndefined()
  expect(await mobileRun(h.deps, { id: witness.id, folder, nativeRef: witness.nativeRef! }, 'phone', () => true)
    ('phone', read)).toEqual({ status: 'denied' })

  const start = { ...h.start, project: project.id, model: model.id, effort: model.effort, revision: page.revision }
  expect(await h.send(start)).toEqual({ status: 'stale' })
  h.controls(false)
  expect(await h.send(read)).toEqual({ status: 'unavailable' })
  expect(await h.send({ ...start, includeCopilot: true })).toEqual({ status: 'stale' })
  h.controls(true)
  expect(await h.send({ ...start, includeCopilot: true })).toEqual({ status: 'stale' })
  const refreshed = await board()
  expect(refreshed.revision).toBe(page.revision)
  const result = await h.send({ ...start, includeCopilot: true })
  expect(result).toMatchObject({ status: 'accepted', session: expect.any(String) })
  if (!('session' in result) || typeof result.session !== 'string') throw new Error('Missing Copilot card')
  expect(getRun(db, result.session.split(':')[0]!)).toMatchObject({ provider: 'copilot', folder,
    permissionProfile: 'auto', extraFolders: [] })
  expect(db.prepare(`SELECT json_extract(payload, '$.homeCopilotGrant') AS access
    FROM events WHERE run_id = ? AND type = 'message' ORDER BY seq LIMIT 1`).get(result.session.split(':')[0]!))
    .toEqual({ access: h.deps.homeCopilotGrant() })
  expect((await board()).cards).toContainEqual(expect.objectContaining({ session: result.session, provider: 'copilot' }))
  const reconnect = h.connect()
  expect(await reconnect('phone', { action: 'receipt', id: start.id })).toEqual(result)
  expect(await reconnect('phone', { ...read, session: result.session })).toMatchObject({ status: 'ok' })
  h.hidden.add('copilot')
  expectLegacy(await board())
  expect(await h.send(read)).toEqual({ status: 'unavailable' })
})

it('rejects foreign devices, stale choices, arbitrary paths and hidden sessions', async () => {
  const h = await setup()
  const session = h.page.cards[0]!.session
  expect(await h.handle('other', { action: 'read' })).toEqual({ status: 'denied' })
  expect(await h.handle('other', h.start)).toEqual({ status: 'denied' })
  for (const change of [{ project: '/' }, { revision: 'old' }, { effort: 'other' }, { model: 'other' }]) {
    expect(await h.send({ ...h.start, ...change })).toEqual({ status: 'stale' })
  }
  expect(await h.send({ ...h.start, text: ' !whoami' })).toEqual({ status: 'invalid' })
  h.hidden.add('claude')
  expect((await h.board()).cards).toEqual([])
  expect(await h.send({ action: 'read', session })).toEqual({ status: 'unavailable' })
  h.revoke()
  expect(await h.send({ action: 'read' })).toEqual({ status: 'denied' })
  expect(listBoardRuns(h.deps.db)).toHaveLength(1)
})

it('cancels a revoked Start during provider preparation before the first write', async () => {
  const h = await setup()
  const entered = deferred<AbortSignal>()
  const release = deferred()
  const start = h.agent.start.bind(h.agent)
  h.agent.start = async (cfg, message, signal) => {
    entered.resolve(signal!)
    await release.promise
    signal!.throwIfAborted()
    return start(cfg, message, signal)
  }
  const request = h.send(h.start)
  const signal = await entered.promise
  expect(signal.aborted).toBe(false)
  h.revoke()
  h.connect()
  release.resolve()
  expect(await request).toEqual({ status: 'denied' })
  expect(signal.aborted).toBe(true)
  expect(h.agent.callsOf('start').filter(call => call.firstMessage === h.start.text)).toHaveLength(0)
})

it('honors revocation while checking a model, before creating the run', async () => {
  const h = await setup()
  h.agent.checkModel = async () => h.revoke()
  expect(await h.send(h.start)).toEqual({ status: 'denied' })
  expect(listBoardRuns(h.deps.db)).toHaveLength(1)
})

it('distinguishes an inferred follow-up from a question or approval on the same session', async () => {
  const h = await setup()
  setWaitsOnYou(h.deps.db, h.runId, true)
  expect((await h.board()).cards).toMatchObject([{ section: 'Needs you', detail: 'Follow-up' }])
  h.agent.emit(h.runId, { type: 'request.opened', providerRequestId: 'ask', kind: 'question', prompt: {} })
  expect((await h.board()).cards).toMatchObject([{ section: 'Needs you', detail: 'Question' }])
  h.agent.emit(h.runId, { type: 'request.opened', providerRequestId: 'approve', kind: 'approval', prompt: {} })
  expect((await h.board()).cards).toMatchObject([{ section: 'Needs you', detail: 'Approval' }])
})

it('directs managed approvals to the Mac without offering a phone decision', async () => {
  const h = await setup()
  const review = vi.spyOn(reviews, 'hasManagedReview').mockImplementation((db, id) => db === h.deps.db && id === h.runId)
  try {
    expect((await h.board()).cards).toMatchObject([{ section: 'Needs you', detail: 'Review on Mac', priorityRequest: true }])
  } finally {
    review.mockRestore()
  }
})

it('reflects desktop group pins and opens a new Scratch thread without exposing it as a project', async () => {
  const h = await setup('codex')
  await h.send({ ...h.start, project: h.page.projects.find(p => p.label === 'Scratch')!.id })
  h.agent.emit(h.runId, { type: 'request.opened', providerRequestId: 'test', kind: 'approval', prompt: {} })
  const keys = listBoardRuns(h.deps.db).map(({ run }) => sessionRefKey(run.provider, run.nativeRef!))
  const group = makeGroup(h.deps.db, keys, 'One project')
  setPinned(h.deps.db, groupCardKey(group.id), true)
  const { cards, projects } = await h.board()
  expect(cards).toHaveLength(2)
  expect(cards.every(c => c.group === 'One project' && c.pinned)).toBe(true)
  expect(cards).toMatchObject([{ section: 'Needs you', detail: 'Approval' }, { section: 'Working', detail: '' }])
  expect(projects).toHaveLength(2)
})

function pinRequest(card: Board['cards'][number], pinned = !card.pin!.pinned) {
  return { action: 'pin', session: card.session, generation: card.pin!.generation, pinned }
}

it('keeps a late background job readable and pinnable after automatic completion', async () => {
  const h = await setup()
  const { db } = h.deps
  h.controls(true)
  setManagedResult(db, h.runId, 'done')
  expect((await h.board()).cards).toEqual([])
  trackOrbitSession(db, h.runId)
  const jobs = [{ id: 'job', kind: 'shell', name: 'Check', startedAt: null, activity: null }]
  db.prepare('UPDATE external_sessions SET record_activity_at = ?, background_job_list = ? WHERE run_id = ?')
    .run(Date.parse(getRun(db, h.runId)!.lastEventAt!), JSON.stringify(jobs), h.runId)
  const [card] = (await h.board()).cards
  expect(card).toMatchObject({ section: 'Working' })
  expect(runDoneMark(db, getRun(db, h.runId)!)?.doneAt).toBeNull()
  expect(await h.send(pinRequest(card!))).toEqual({ status: 'ok' })
})

it('writes canonical pins, broadcasts once, and rejects replay even after desktop returns to the original state', async () => {
  const h = await setup()
  const { db } = h.deps
  const run = getRun(db, h.runId)!
  const key = sessionRefKey(run.provider, run.nativeRef!)
  h.controls(true)
  const pin = pinRequest((await h.board()).cards[0]!)
  expect(await h.send({ ...pin, pinned: false })).toEqual({ status: 'ok' })
  expect(h.boardChanged).not.toHaveBeenCalled()
  expect(await h.send(pin)).toEqual({ status: 'ok' })
  expect(boardLayout(db).pinned).toEqual([key])
  expect(await h.connect()('phone', pin)).toEqual({ status: 'stale' })
  expect(h.boardChanged).toHaveBeenCalledTimes(1)
  const unpin = pinRequest((await h.board()).cards[0]!)
  expect(unpin.pinned).toBe(false)
  setPinned(db, key, false)
  expect((await h.board()).cards[0]).toMatchObject({ pinned: false, pin: { pinned: false } })
  expect(await h.connect()('phone', pin)).toEqual({ status: 'stale' })
  expect(boardLayout(db).pinned).toEqual([])
  setPinned(db, key, true)
  expect(await h.send(unpin)).toEqual({ status: 'stale' })
  expect(await h.send(pinRequest((await h.board()).cards[0]!))).toEqual({ status: 'ok' })
  expect(boardLayout(db).pinned).toEqual([])
  expect(h.boardChanged).toHaveBeenCalledTimes(2)
})

it('scopes pin writes to the current Home grant and eligible card', async () => {
  const h = await setup()
  expect(h.page.cards[0]!.pin).toBeUndefined()
  h.controls(true)
  const pin = pinRequest((await h.board()).cards[0]!)
  expect(await h.handle('other', pin)).toEqual({ status: 'denied' })
  expect(await h.send({ ...pin, pinned: 'true' })).toEqual({ status: 'denied' })
  expect(await h.send({ ...pin, cardKey: 'group:anywhere' })).toEqual({ status: 'denied' })
  h.controls(false)
  expect(await h.send(pin)).toEqual({ status: 'denied' })
  h.controls(true)
  expect(await h.send(pin)).toEqual({ status: 'stale' })
  const current = pinRequest((await h.board()).cards[0]!)
  h.hidden.add('claude')
  expect(await h.send(current)).toEqual({ status: 'unavailable' })
  h.hidden.clear()
  setRunDone(h.deps.db, h.runId, true)
  expect(await h.send(current)).toEqual({ status: 'unavailable' })
  setRunDone(h.deps.db, h.runId, false)
  setNativeRef(h.deps.db, h.runId, 'replacement')
  expect(await h.send(current)).toEqual({ status: 'unavailable' })
  h.revoke()
  expect(await h.send(current)).toEqual({ status: 'denied' })
  expect(boardLayout(h.deps.db).pinned).toEqual([])
  expect(h.boardChanged).not.toHaveBeenCalled()
})

it('writes group and direct side-session pins independently and lists each matching session once', async () => {
  const h = await setup()
  const { db } = h.deps
  const parent = getRun(db, h.runId)!
  const parentKey = sessionRefKey(parent.provider, parent.nativeRef!)
  const start = (text: string, parentRef?: string) => h.deps.supervisor.startRun('codex',
    { text, images: [] }, { folder: h.root, parentRef })
  const child = await start('Side session', parentKey)
  const sibling = await start('Other side session', parentKey)
  const other = await start('Other group member')
  const group = makeGroup(db, [parentKey, sessionRefKey(other.provider, other.nativeRef!)], 'Review')
  const childKey = childPinKey(sessionRefKey(child.provider, child.nativeRef!))
  const groupKey = groupCardKey(group.id)
  const find = async (id: string) => (await h.board()).cards.find(card => card.session.startsWith(id + ':'))!
  h.controls(true)
  const parentCard = await find(parent.id)
  expect(parentCard.pin).toMatchObject({ group: 'Review', pinned: false })
  expect(await h.send(pinRequest(parentCard))).toEqual({ status: 'ok' })
  const side = await find(child.id)
  expect(side).toMatchObject({ pinned: true, parent: parentCard.session, pin: { pinned: false } })
  expect(await h.send(pinRequest(side))).toEqual({ status: 'ok' })
  expect(boardLayout(db).pinned).toEqual([groupKey, childKey])

  const filtered = await h.send({ action: 'read', pinnedOnly: true }) as Board
  const ids = filtered.cards.map(card => card.session.split(':')[0])
  expect(ids).toHaveLength(3)
  expect(ids).toEqual(expect.arrayContaining([parent.id, other.id, child.id]))
  expect(ids).not.toContain(sibling.id)
  expect(await h.send(pinRequest(await find(child.id)))).toEqual({ status: 'ok' })
  expect(boardLayout(db).pinned).toEqual([groupKey])

  const staleGroup = pinRequest(await find(parent.id))
  ungroup(db, group.id)
  expect(await h.send(staleGroup)).toEqual({ status: 'stale' })
  expect(boardLayout(db).pinned).toEqual([])
})

it('uses one pin across desktop and iPhone as a side session gains and loses its parent card', async () => {
  const h = await setup()
  const { db } = h.deps
  const parent = getRun(db, h.runId)!
  const parentKey = sessionRefKey(parent.provider, parent.nativeRef!)
  const child = await h.deps.supervisor.startRun('codex', { text: 'Side session', images: [] }, { folder: h.root, parentRef: parentKey })
  const key = sessionRefKey(child.provider, child.nativeRef!)
  const direct = childPinKey(key)
  const find = async () => (await h.board()).cards.find(card => card.session.startsWith(child.id + ':'))!
  const desktop = () => {
    const layout = boardLayout(db)
    const families = boardFamilies(boardRows(db, [], { home: h.root }), layout, Date.now())
    return { cards: arrangeBoard(families, layout), tabs: pinnedTabs(families, layout).map(tab => tab.card.key) }
  }
  const parentTime = (at: number) => db.prepare('UPDATE runs SET last_event_at = ? WHERE id = ?').run(at, parent.id)
  h.controls(true)

  h.hidden.add('claude')
  const hiddenParent = await find()
  expect(hiddenParent.parent).toBeUndefined()
  expect(await h.send(pinRequest(hiddenParent))).toEqual({ status: 'ok' })
  expect(desktop().tabs).toEqual([direct])

  parentTime(Date.now() - PREVIOUS_MS - 1)
  expect(desktop().cards).toMatchObject([{ key, pinned: true }])
  setPinned(db, key, true)
  expect(desktop().tabs).toEqual([direct])
  setPinned(db, key, false)
  expect(desktop().tabs).toEqual([])

  expect(await h.send(pinRequest(await find()))).toEqual({ status: 'ok' })
  expect(desktop().tabs).toEqual([direct])
  parentTime(Date.now())
  h.hidden.clear()
  expect((await find()).parent).toBe(h.page.cards[0]!.session)
  setPinned(db, direct, true)
  expect(desktop().tabs).toEqual([direct])
  expect(await h.send(pinRequest(await find()))).toEqual({ status: 'ok' })
  expect(desktop().tabs).toEqual([])
  expect((await find()).parent).toBe(h.page.cards[0]!.session)

  db.prepare('INSERT INTO board_cards (card_key, pinned_at, pin_position) VALUES (?, 5, 1)').run(key)
  expect(desktop().tabs).toEqual([direct])
  expect((await find()).pin?.pinned).toBe(true)
  expect(await h.send(pinRequest(await find()))).toEqual({ status: 'ok' })
  expect(desktop().tabs).toEqual([])

  parentTime(Date.now() - PREVIOUS_MS - 1)
  setPinned(db, key, true)
  const other = await h.deps.supervisor.startRun('codex', { text: 'Group member', images: [] }, { folder: h.root })
  const group = makeGroup(db, [key, sessionRefKey(other.provider, other.nativeRef!)], 'Review')
  expect(desktop().tabs).toEqual([groupCardKey(group.id)])
  const grandchild = await h.deps.supervisor.startRun('codex', { text: 'Nested', images: [] }, { folder: h.root, parentRef: key })
  parentTime(Date.now())
  h.hidden.add('claude')
  const nested = (await h.board()).cards.find(card => card.session.startsWith(grandchild.id + ':'))!
  expect(nested.pinned).toBe(false)
  expect(nested.group).not.toBe('Review')
  setPinned(db, groupCardKey(group.id), false)
  const beforeAging = await find()
  expect(beforeAging.pin?.group).toBeUndefined()
  parentTime(Date.now() - PREVIOUS_MS - 1)
  expect(await h.send(pinRequest(beforeAging))).toEqual({ status: 'stale' })
  const afterAging = await find()
  expect(afterAging.pin?.group).toBe('Review')
  expect(await h.send(pinRequest(afterAging))).toEqual({ status: 'ok' })
  expect(desktop().tabs).toEqual([groupCardKey(group.id)])
})

it('reads a running child’s tall prompt and Markdown independently of its parent', async () => {
  const h = await setup()
  const parent = getRun(h.deps.db, h.runId)!
  const prompt = 'Review the child checkout\n' + 'Check the next line\n'.repeat(160)
  const child = await h.deps.supervisor.startRun('codex', { text: prompt, images: [] },
    { folder: h.root, parentRef: sessionRefKey(parent.provider, parent.nativeRef!) })
  const { cards } = await h.board()
  const parentSession = h.page.cards[0]!.session
  const card = cards.find(c => c.session.startsWith(child.id + ':'))!
  expect(card.parent).toBe(parentSession)

  const read = { action: 'read', session: card.session }
  const initial = await h.send(read)
  const waiting = 'Waiting for the Mac to finish.'
  expect(initial).toMatchObject({ status: 'ok', session: card.session, folder: h.root,
    blocked: waiting, messages: [prompt], roles: ['user'], lastMessage: expect.any(String) })
  expect(await h.send({ action: 'reply', id: 'while-running', session: card.session, text: 'Wait' })).toEqual({ status: 'busy' })

  const code = 'console.log("Child output")\n'.repeat(140)
  const answer = '## Child result\n\n```ts\n' + code + '```'
  h.codex.emit(child.id, { type: 'message', role: 'assistant', text: answer, final: true })
  const updated = await h.send(read)
  expect(updated).toMatchObject({ status: 'ok', session: card.session, messages: [prompt, answer],
    roles: ['user', 'assistant'], details: [null, { markdown: [
      expect.objectContaining({ t: 'h' }), expect.objectContaining({ t: 'code', lang: 'ts', v: code.trimEnd() }),
    ] }], lastMessage: expect.any(String) })
  if ('lastMessage' in initial && 'lastMessage' in updated) expect(updated.lastMessage).not.toBe(initial.lastMessage)
  expect(await h.send({ ...read, session: parentSession })).toMatchObject({
    session: parentSession, messages: ['Check the checkout totals', 'Two checks failed. Should I rerun them?'],
  })
})

it('links pinned side sessions to their eligible family root across providers and named groups', async () => {
  const h = await setup()
  const parent = getRun(h.deps.db, h.runId)!
  const parentKey = sessionRefKey(parent.provider, parent.nativeRef!)
  const start = (text: string, parentRef?: string) => h.deps.supervisor.startRun('codex',
    { text, images: [] }, { folder: h.root, parentRef })
  const sameTitle = await start(h.page.cards[0]!.title)
  const child = await start('Review authentication', parentKey)
  const grandchild = await start('Review errors', sessionRefKey(child.provider, child.nativeRef!))
  const childKey = sessionRefKey(child.provider, child.nativeRef!)
  setPinned(h.deps.db, childPinKey(childKey), true)
  makeGroup(h.deps.db, [parentKey, sessionRefKey(sameTitle.provider, sameTitle.nativeRef!)], 'Release reviews')

  h.codex.emit(child.id, { type: 'request.opened', providerRequestId: 'q', kind: 'approval', prompt: {} })
  const { cards } = await h.board()
  const parentSession = h.page.cards[0]!.session
  const review = cards.find(c => c.title === 'Review authentication')!
  expect(cards).toHaveLength(4)
  expect(cards.filter(c => c.parent === undefined)).toHaveLength(2)
  expect(cards.filter(c => c.parent === parentSession)).toMatchObject([
    { title: 'Review authentication', pinned: true, section: 'Needs you', detail: 'Approval' },
    { title: 'Review errors', pinned: false, section: 'Working' },
  ])
  expect(cards.every(c => c.group === 'Release reviews')).toBe(true)
  expect(cards.filter(c => c.sideSession).map(c => c.parentTitle)).toEqual([h.page.cards[0]!.title, h.page.cards[0]!.title])
  expect(await h.send({ action: 'read', session: review.session })).toMatchObject({
    status: 'ok', session: review.session, messages: ['Review authentication'],
  })

  h.hidden.add('claude')
  const filtered = await h.board()
  expect(filtered.cards.map(c => c.session.split(':')[0])).toEqual([child.id, grandchild.id, sameTitle.id])
  expect(filtered.cards[0]).toMatchObject({ session: review.session, section: 'Needs you', pinned: true, sideSession: true })
  expect(filtered.cards[0]!.parent).toBeUndefined()
  expect(filtered.cards[0]!.parentTitle).toBeUndefined()
  expect(filtered.cards[0]!.group).toBeUndefined()
  expect(filtered.cards[1]?.parent).toBe(review.session)
  expect(JSON.stringify(filtered.cards)).not.toContain(parentSession)
  expect(filtered.cards[0]!.differentFolder).toBeUndefined()
  expect(await h.send({ action: 'read', session: parentSession })).toEqual({ status: 'unavailable' })
  expect(await h.send({ action: 'read', session: review.session })).toMatchObject({ status: 'ok' })
})

it('does not send unavailable parent metadata for a side session of a Full session', async () => {
  const h = await setup('codex')
  const privateFolder = join(h.root, 'Private project')
  await mkdir(privateFolder)
  const parent = await h.deps.supervisor.startRun('codex',
    { text: 'Private parent', images: [] }, { folder: privateFolder, permissionProfile: 'full' })
  await h.deps.supervisor.startRun('codex', { text: 'Shareable child', images: [] },
    { folder: h.root, parentRef: sessionRefKey(parent.provider, parent.nativeRef!) })
  const board = await h.board()
  expect(JSON.stringify(board)).not.toMatch(/Private parent|Private project/)
  const { cards } = board
  expect(cards.every(c => c.parent === undefined && c.parentTitle === undefined && c.group === undefined)).toBe(true)
  const child = cards.find(c => c.title === 'Shareable child')!
  expect(child.sideSession).toBe(true)
  expect(child.differentFolder).toBeUndefined()
  expect(await h.send({ action: 'read', session: child.session })).toMatchObject({ status: 'ok' })
})

it('bounds parent titles for compatibility and distinguishes folders with equal labels', async () => {
  const h = await setup()
  const parent = getRun(h.deps.db, h.runId)!
  const title = 'Release overview ' + 'x'.repeat(76) + ' Searchable suffix'
  renameInOrbit(h.deps.db, parent.provider, parent.nativeRef!, title)
  const folder = join(h.root, basename(h.root))
  await mkdir(folder)
  await h.deps.supervisor.startRun('codex', { text: 'Independent review', images: [] },
    { folder, parentRef: sessionRefKey(parent.provider, parent.nativeRef!) })
  const readChild = async () => (await h.board()).cards.find(c => c.title === 'Independent review')
  expect(await readChild()).toMatchObject({
    parent: h.page.cards[0]!.session, parentTitle: title, group: title.slice(0, 80), sideSession: true,
    folder: basename(h.root), differentFolder: true,
  })

  const unicodeTitle = 'x'.repeat(79) + '🔍' + 'y'.repeat(58) + '🚀'
  renameInOrbit(h.deps.db, parent.provider, parent.nativeRef!, unicodeTitle)
  expect(await readChild()).toMatchObject({ parentTitle: unicodeTitle.slice(0, 139), group: unicodeTitle.slice(0, 79) })
})

it('removes a terminal-held card and its folder, even if a start was already being checked', async () => {
  const h = await setup()
  const held = vi.spyOn(h.deps.supervisor, 'terminalHolds').mockReturnValue(false)
  h.agent.checkModel = async () => { held.mockReturnValue(true) }
  expect(await h.send(h.start)).toEqual({ status: 'failed' })
  expect(await h.board()).toMatchObject({ cards: [], projects: [{ label: 'Scratch' }] })
  expect(await h.send({ action: 'read', session: h.page.cards[0]!.session })).toEqual({ status: 'unavailable' })
  expect(listBoardRuns(h.deps.db)).toHaveLength(1)
})

it.each(['project', 'Scratch'])('allows one parent handoff per direct Home start or reply in %s', async place => {
  const h = await setup()
  // The fixture normally uses its project as Orbit's data directory, which cannot host handoffs.
  process.env.ORBIT_HOME = join(h.root, 'data')
  const { db, supervisor } = h.deps
  const waits = TurnWaits.forSupervisor(db, () => supervisor)
  onTestFinished(() => waits.close())
  const tools = sessionToolHandlers({ ...h.deps, home: dirname(h.root) }, async () => {}, waits)
  const text = 'Start a new parent session.'
  const project = place === 'Scratch' ? h.page.projects.find(p => p.label === 'Scratch')!.id : h.start.project
  const request = { ...h.start, project, text }
  expect(await h.handle('stranger', request)).toEqual({ status: 'denied' })
  const started = await h.send(request)
  expect(started.status).toBe('accepted')
  const id = h.agent.callsOf('start').at(-1)!.cfg.runId
  const session = (await h.board()).cards.find(c => c.session.startsWith(id + ':'))!.session
  const handoff = (caller = id) => tools.start(caller, { prompt: 'Review totals' }, undefined, 'parent')
  for (const action of ['start', 'reply']) {
    if (action === 'reply') {
      h.agent.emit(id, { type: 'turn.completed' })
      expect(await h.send({ action, session, id: 'reply', text })).toEqual({ status: 'accepted' })
    }
    h.agent.emit(id, { type: 'turn.started' })
    expect(currentComposerRequest(db, getRun(db, id)!)).toBeUndefined()
    if (place === 'Scratch' && action === 'start') {
      const folder = sessions.newScratchFolder()
      await expect(tools.start(id, { prompt: 'Review totals', folder }, undefined, 'parent')).rejects.toThrow('own data')
    }
    await expect(handoff()).resolves.toContain('Started parent session')
    await expect(handoff()).rejects.toThrow('already started')
    const lead = h.agent.callsOf('start').at(-1)!.cfg.runId
    h.agent.emit(lead, { type: 'turn.started' })
    expect(getRun(db, lead)!.folder).toBe(await realpath(getRun(db, id)!.folder))
    await expect(handoff(lead)).rejects.toThrow('direct request')
  }
  expect(h.agent.callsOf('start')).toHaveLength(4)
})

it('rejects a start when the requested provider disappears during the check', async () => {
  const h = await setup('gemini')
  h.gemini.checkModel = async () => { h.hidden.add('gemini') }
  expect(await h.send(h.start)).toEqual({ status: 'failed' })
  expect(h.gemini.callsOf('start')).toHaveLength(0)
})

it.each([[1, 0], [10, 0], [100, 0], [1_000, 0], [1, 999], [1_000, 1_000]])(
  'checks one live Start member per boundary with %i same-folder and %i unrelated rows', async (membersHere, membersElsewhere) => {
  const h = await setup()
  const { db } = h.deps
  const other = join(h.root, 'other')
  await mkdir(other)
  const seed = db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < ?)
    INSERT INTO runs (id, provider, folder, permission_profile, instruction, native_ref, status, started_at, last_event_at)
    SELECT ?2 || n.i, 'codex', ?2, 'auto', 'Example', ?2 || n.i, 'idle', 1, 1 FROM n`)
  seed.run(membersHere, h.root)
  if (membersElsewhere) seed.run(membersElsewhere, other)
  const page = await h.board()
  const rows = vi.spyOn(StatementSync.prototype, 'all')
  const reads = vi.spyOn(StatementSync.prototype, 'get')
  const members = () => reads.mock.calls.filter((args, index) => (args as unknown[])[0] === h.runId &&
    (reads.mock.contexts[index] as StatementSync).sourceSQL.includes('WHERE r.id = ?')).length
  onTestFinished(() => { rows.mockRestore(); reads.mockRestore() })
  const stages: number[] = []
  const start = h.agent.start.bind(h.agent)
  h.agent.start = (cfg, message, signal) => {
    stages.push(members())
    return start(cfg, { ...message, beforeCreate: () => { message.beforeCreate?.(); stages.push(members()) },
      beforeWrite: () => { message.beforeWrite?.(); stages.push(members()) } }, signal)
  }
  const result = await h.send(h.start)
  expect(result.status).toBe('accepted')
  expect(await h.send(h.start)).toEqual(result)
  expect(members()).toBe(5)
  expect(stages).toEqual([3, 4, 5])
  const scratch = page.projects.find(p => p.label === 'Scratch')!
  expect(await h.send({ ...h.start, id: 'scratch', project: scratch.id })).toMatchObject({ status: 'accepted' })
  expect(stages).toEqual([3, 4, 5, 5, 5, 5])
  expect(rows.mock.contexts.map(context => (context as StatementSync).sourceSQL)).not.toEqual(
    expect.arrayContaining([expect.stringContaining('approval.id AS approval_id')]))
  expect(h.agent.callsOf('start')).toHaveLength(3) // One fixture run and one per distinct Start.
})

it('checks an alternative member when the offered session is no longer eligible', async () => {
  const h = await setup()
  const { db } = h.deps
  const replacement = createRun(db, { instruction: 'Example', provider: 'codex', folder: h.root,
    model: listedModels('codex', {})[0]!.id, nativeRef: 'alternative', status: 'idle', permissionProfile: 'auto', effort: null })
  db.prepare("UPDATE runs SET permission_profile = 'full' WHERE id = ?").run(h.runId)
  const seek = vi.spyOn(StatementSync.prototype, 'iterate')
  onTestFinished(() => seek.mockRestore())
  expect(await h.send(h.start)).toMatchObject({ status: 'accepted' })
  const finds = seek.mock.contexts.filter(context => (context as StatementSync).sourceSQL.includes('SELECT r.id FROM runs r WHERE r.folder'))
  expect(finds).toHaveLength(1)
  expect(getRun(db, replacement.id)?.folder).toBe(h.root)
})

it.each(['grant', 'project', 'model', 'visibility', 'folder', 'stop'] as const)('refuses the first native write after a change to %s', async change => {
  const h = await setup()
  const { db } = h.deps
  const folder = join(h.root, 'project')
  await mkdir(folder)
  db.prepare('UPDATE runs SET folder=? WHERE id=?').run(folder, h.runId)
  const page = await h.board()
  const project = page.projects.find(p => p.label === '~/project')!
  const write = vi.fn()
  const start = h.agent.start.bind(h.agent)
  h.agent.start = async (cfg, message, signal) => {
    message.beforeCreate?.()
    if (change === 'grant') h.controls(true)
    else if (change === 'project') {
      // Even a native reference assigned to the new run cannot make it its own eligible member.
      setNativeRef(db, cfg.runId, 'new-native-ref')
      setRunDone(db, h.runId, true)
    } else if (change === 'model') setRunModel(db, cfg.runId, 'different-model')
    else if (change === 'visibility') h.hidden.add('claude')
    else if (change === 'folder') {
      await rename(folder, join(h.root, 'moved'))
      await mkdir(folder)
    } else db.prepare('UPDATE runs SET stopping_at = 1 WHERE id = ?').run(cfg.runId)
    message.beforeWrite?.()
    write()
    return start(cfg, { ...message, beforeCreate: undefined, beforeWrite: undefined }, signal)
  }
  expect(await h.send({ ...h.start, project: project.id, pendingReceipt: true })).toEqual({ status: 'failed' })
  expect(write).not.toHaveBeenCalled()
})

it('keeps Full sessions off Home and preserves card identities across pages', async () => {
  const h = await setup()
  const start = (permissionProfile: 'auto' | 'full', parentRef?: string) => h.deps.supervisor.startRun('codex',
    { text: 'Another thread', images: [] }, { folder: h.root, permissionProfile, parentRef })
  await start('full')
  expect((await h.board()).cards).toHaveLength(1)
  const parent = getRun(h.deps.db, h.runId)!
  const child = await start('auto', sessionRefKey(parent.provider, parent.nativeRef!))
  for (let i = 1; i < 30; i++) await start('auto')
  const first = await h.send({ action: 'read', trackBoard: true }) as Board
  expect(first).toMatchObject({ more: true })
  expect(first.cards).toHaveLength(30)
  expect(first.boardDigest).toEqual(expect.any(String))
  expect((await h.board()).boardDigest).toBeUndefined()
  const last = await h.send({ action: 'read', offset: 30, trackBoard: true }) as Board
  expect(last).toMatchObject({ more: false, boardDigest: first.boardDigest })
  expect(last.cards).toHaveLength(1)
  expect(new Set([...first.cards, ...last.cards].map(c => c.session)).size).toBe(31)
  expect(last.cards[0]!.session).toBe(h.page.cards[0]!.session)
  const side = first.cards.find(c => c.parent === last.cards[0]!.session)!
  expect(side.session.split(':')[0]).toBe(child.id)
  expect(side).toMatchObject({ parentTitle: last.cards[0]!.title, sideSession: true })
  expect(await h.send({ action: 'read', session: side.session })).toMatchObject({ status: 'ok' })
  renameInOrbit(h.deps.db, parent.provider, parent.nativeRef!, 'Renamed between reads')
  const changed = await h.send({ action: 'read', offset: 30, trackBoard: true }) as Board
  expect(changed.cards[0]!.title).toBe('Renamed between reads')
  expect(changed.boardDigest).not.toBe(first.boardDigest)

  // This idle card sits behind 30 working sessions even after desktop pins it.
  setPinned(h.deps.db, sessionRefKey(parent.provider, parent.nativeRef!), true)
  const all = await h.send({ action: 'read', trackBoard: true }) as Board
  expect(all.cards.some(card => card.session === last.cards[0]!.session)).toBe(false)
  const pinned = await h.send({ action: 'read', trackBoard: true, pinnedOnly: true }) as Board
  expect(pinned).toMatchObject({ pinnedOnly: true, more: false, cards: [{ session: last.cards[0]!.session, pinned: true }] })
  expect(pinned.cards).toHaveLength(1)

  for (const { run } of listBoardRuns(h.deps.db)) {
    const key = sessionRefKey(run.provider, run.nativeRef!)
    setPinned(h.deps.db, run.id === child.id ? childPinKey(key) : key, true)
  }
  const pinnedFirst = await h.send({ action: 'read', trackBoard: true, pinnedOnly: true }) as Board
  const pinnedLast = await h.send({ action: 'read', trackBoard: true, pinnedOnly: true, offset: 30 }) as Board
  expect(pinnedFirst).toMatchObject({ more: true })
  expect(pinnedLast).toMatchObject({ more: false, boardDigest: pinnedFirst.boardDigest })
  expect(new Set([...pinnedFirst.cards, ...pinnedLast.cards].map(card => card.session)).size).toBe(31)
})

it('resolves and marks viewing only for a card still eligible for Home', async () => {
  const h = await setup()
  const id = h.page.cards[0]!.session
  const alerts = mobileAlerts(h.deps, 'phone')
  const key = JSON.parse(alerts.summary().explore).items[0].key
  const request = { session: key, id }
  expect(alerts.foreground(request).session).toBe(id)
  expect(JSON.parse(alerts.foreground(request).explore).viewing).toBe(key)

  const expectUnavailable = () => {
    const result = alerts.foreground(request)
    expect(result.session).toBeUndefined()
    expect(JSON.parse(result.explore).viewing).toBeUndefined()
    expect(JSON.parse(result.explore).items).not.toContainEqual(expect.objectContaining({ key }))
  }
  h.hidden.add('claude')
  expectUnavailable()
  h.hidden.delete('claude')
  setRunDone(h.deps.db, h.runId, true)
  expectUnavailable()
  setRunDone(h.deps.db, h.runId, false)
  setNativeRef(h.deps.db, h.runId, 'replacement')
  expectUnavailable()
})

async function completionSetup() {
  const h = await setup()
  const { db } = h.deps
  const projection = boardProjection(db, () => ({}))
  const save = vi.fn<NonNullable<Parameters<typeof mobileHome>[0]['saveSessionDone']>>((refs, done) => {
    transaction(db, () => {
      for (const ref of refs) {
        if (setSessionDone(db, ref, done) === null) throw new Error('Unknown session')
      }
    })
    projection.changed({ kind: 'sessions', runIds: refs.map(ref => ref.id) })
  })
  const deps = { ...h.deps, displayBoard: projection, saveSessionDone: save }
  const connect = () => mobileHome(deps, 'phone', () => active)
  let active = true
  const handle = connect()
  const send = (input: object) => handle('phone', input)
  const card = async (id: string, pinnedOnly = false) => (await send({ action: 'read', includeDone: true, pinnedOnly }) as Board)
    .cards.find(card => card.session.startsWith(id + ':'))!
  const state = (id: string) => runDoneMark(db, getRun(db, id)!)
  return { ...h, db, deps, connect, handle, send, card, state, save, projection, revoke: () => { active = false } }
}

function completionRequest(card: Board['cards'][number], choice: 'mark' | 'reopen' | 'family') {
  const completion = card.completion!
  return { action: 'sessionDone', session: card.session, completionChoice: choice,
    generation: choice === 'family' ? completion.family!.generation : completion.generation }
}

it('keeps a done pinned session and its transcript reachable, then reopens its linked checks', async () => {
  const h = await completionSetup()
  const run = getRun(h.db, h.runId)!
  const key = sessionRefKey(run.provider, run.nativeRef!)
  setPinned(h.db, key, true)
  const check = createTodo(h.db, { text: 'Review totals', by: 'for_you', origin: 'session', kind: 'check',
    source: { provider: run.provider, nativeRef: run.nativeRef! } })
  const checkState = () => h.db.prepare('SELECT state FROM todos WHERE id = ?').get(check.id)?.state
  expect((await h.card(run.id, true)).completion).toBeUndefined()
  h.controls(true)
  const card = await h.card(run.id, true)
  const read = { action: 'read', includeDone: true, session: card.session }
  const thread = await h.send(read)
  expect(thread).toMatchObject({ status: 'ok', completion: card.completion, messages: expect.any(Array) })
  const before = h.state(run.id)!.doneRevision
  const mark = completionRequest(card, 'mark')
  expect(await h.send(mark)).toEqual({ status: 'ok' })
  const done = await h.card(run.id, true)
  expect(done).toMatchObject({ session: card.session, pinned: true, section: 'Recent · Idle', completion: { done: true } })
  expect(checkState()).toBe('done')
  const legacy = await h.send({ action: 'read', pinnedOnly: true }) as Board
  expect(legacy.cards).toEqual([])
  expect(await h.send({ action: 'read', session: card.session })).toEqual({ status: 'unavailable' })
  const oldSearch = await h.send({ action: 'search', text: 'Check the checkout totals' }) as { status: string; explore: string }
  expect(oldSearch.status).toBe('ok')
  expect(JSON.parse(oldSearch.explore).items).toEqual([])
  expect(mobileSummary(h.deps)).toEqual([])
  const search = await h.send({ action: 'search', includeDone: true, text: 'Check the checkout totals' }) as { status: string; explore: string }
  expect(JSON.parse(search.explore).items).toContainEqual(expect.objectContaining({ kind: 'session', session: card.session }))
  expect(await h.send({ action: 'explore', includeDone: true, session: card.session, text: 'history' })).toMatchObject({ status: 'ok' })
  const completed = await h.send(read)
  expect(completed).toMatchObject({ status: 'ok', completion: done.completion })
  expect(completed).not.toHaveProperty('blocked')
  expect(completed).not.toHaveProperty('controls')
  expect(completed).not.toHaveProperty('command')
  expect(await h.send(completionRequest(done, 'reopen'))).toEqual({ status: 'ok' })
  expect(checkState()).toBe('open')
  expect(h.state(run.id)).toEqual({ doneAt: null, doneRevision: before + 2 })
  expect(await h.send(mark)).toEqual({ status: 'stale' })
  expect(h.save).toHaveBeenCalledTimes(2)
  expect(boardLayout(h.db).pinned).toEqual([key])
})

it('sends once from a completed thread without reopening its linked checks', async () => {
  const h = await completionSetup()
  h.controls(true)
  const run = getRun(h.db, h.runId)!
  const check = createTodo(h.db, { text: 'Review totals', by: 'for_you', origin: 'session', kind: 'check',
    source: { provider: run.provider, nativeRef: run.nativeRef! } })
  const card = await h.card(run.id)
  const read = { action: 'read', includeDone: true, session: card.session }
  const reply = { action: 'reply', session: card.session, id: 'follow-up', text: 'Review again', pendingReceipt: true }
  expect(await h.send(completionRequest(card, 'mark'))).toEqual({ status: 'ok' })
  expect(await h.send(reply)).toEqual({ status: 'unavailable' })
  const page = await h.send(read)
  expect(page).toMatchObject({ status: 'ok', completion: { done: true } })
  expect(page).not.toHaveProperty('blocked')
  expect(await h.connect()('phone', reply)).toEqual({ status: 'unavailable' })
  expect(await h.handle('other', reply)).toEqual({ status: 'denied' })
  expect(await h.send({ ...reply, text: '' })).toEqual({ status: 'invalid' })
  expect(h.agent.callsOf('send')).toHaveLength(0)
  // Activity must be newer than the mark, even on a fast test machine.
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(h.state(run.id)!.doneAt!) + 1)
  onTestFinished(() => { now.mockRestore() })
  expect(await h.send(reply)).toEqual({ status: 'accepted' })
  expect(await h.send(reply)).toEqual({ status: 'accepted' })
  expect(h.agent.callsOf('send')).toEqual([expect.objectContaining({ runId: run.id, text: reply.text })])
  expect(await h.send(read)).toMatchObject({ status: 'ok', completion: { done: false } })
  expect(h.db.prepare('SELECT state FROM todos WHERE id = ?').get(check.id)?.state).toBe('done')
  expect(h.save).toHaveBeenCalledTimes(1)
})

it('checks the current completion and controls grant before sending to a done thread', async () => {
  const h = await completionSetup()
  h.controls(true)
  const { session } = await h.card(h.runId)
  const read = { action: 'read', includeDone: true, session }
  const reply = { action: 'reply', session, id: 'follow-up', text: 'Review again' }
  setRunDone(h.db, h.runId, true)
  await h.send(read)
  setRunDone(h.db, h.runId, false)
  setRunDone(h.db, h.runId, true)
  expect(await h.send(reply)).toEqual({ status: 'stale' })
  await h.send(read)
  h.controls(false)
  expect(await h.send(reply)).toEqual({ status: 'stale' })
  h.controls(true)
  expect(await h.send(reply)).toEqual({ status: 'stale' })
  await h.send(read)
  h.hidden.add('claude')
  expect(await h.send(reply)).toEqual({ status: 'stale' })
  h.hidden.clear()
  h.db.prepare("UPDATE runs SET permission_profile = 'full' WHERE id = ?").run(h.runId)
  expect(await h.send(reply)).toEqual({ status: 'stale' })
  expect(h.agent.callsOf('send')).toHaveLength(0)
})

it('rejects an old phone confirmation after a new turn returns to idle', async () => {
  const h = await completionSetup()
  h.controls(true)
  const mark = completionRequest(await h.card(h.runId), 'mark')
  h.agent.emit(h.runId, { type: 'turn.started' })
  h.agent.emit(h.runId, { type: 'turn.completed' })
  const run = getRun(h.db, h.runId)!
  expect(run.status).toBe('idle')
  const check = createTodo(h.db, { text: 'Check the new result', by: 'for_you', origin: 'session', kind: 'check',
    source: { provider: run.provider, nativeRef: run.nativeRef! } })
  expect(await h.send(mark)).toEqual({ status: 'stale' })
  expect(h.save).not.toHaveBeenCalled()
  expect(h.db.prepare('SELECT state FROM todos WHERE id = ?').get(check.id)?.state).toBe('open')
  h.projection.changed({ kind: 'sessions', runIds: [h.runId] })
  expect(await h.send(completionRequest(await h.card(h.runId), 'mark'))).toEqual({ status: 'ok' })
})

it('rejects malformed, foreign, replayed, stale, disabled and revoked completion requests without writing', async () => {
  const h = await completionSetup()
  h.controls(true)
  const card = await h.card(h.runId)
  const mark = completionRequest(card, 'mark')
  expect(await h.handle('other', mark)).toEqual({ status: 'denied' })
  for (const patch of [{ id: 'extra' }, { generation: 'fake' }, { generation: '/'.repeat(43) }, { session: 'path' },
    { completionChoice: 'toggle' }, { completionChoice: null }, { refs: [{ type: 'run', id: h.runId }] }]) {
    expect(await h.send({ ...mark, ...patch })).toEqual({ status: 'denied' })
  }
  expect(await h.connect()('phone', mark)).toEqual({ status: 'stale' })
  h.hidden.add('claude')
  expect(await h.send(mark)).toEqual({ status: 'unavailable' })
  h.hidden.clear()
  setRunDone(h.db, h.runId, true)
  setRunDone(h.db, h.runId, false)
  expect(await h.send(mark)).toEqual({ status: 'stale' })
  const run = getRun(h.db, h.runId)!
  const fresh = { ...mark, generation: (await h.send({ action: 'read', includeDone: true, session: card.session }) as
    { completion: { generation: string } }).completion.generation }
  h.controls(false)
  expect(await h.send(fresh)).toEqual({ status: 'denied' })
  expect(await h.send({ action: 'sessionDoneOptions', session: card.session })).toEqual({ status: 'denied' })
  h.controls(true)
  expect(await h.send(fresh)).toEqual({ status: 'stale' })
  setNativeRef(h.db, run.id, 'replacement')
  expect(await h.send(fresh)).toEqual({ status: 'unavailable' })
  h.revoke()
  expect(await h.send(fresh)).toEqual({ status: 'denied' })
  expect(h.save).not.toHaveBeenCalled()
})

it('supports parent-only, side-only and exact family completion without stopping live work or changing unrelated sessions', async () => {
  const h = await completionSetup()
  h.controls(true)
  const parent = getRun(h.db, h.runId)!
  const parentRef = sessionRefKey(parent.provider, parent.nativeRef!)
  const add = (nativeRef: string, provider: CliProvider, family = true) => createRun(h.db, {
    instruction: nativeRef, nativeRef, provider, folder: h.root, status: 'running', permissionProfile: 'auto',
    model: 'fixture', effort: null, parentRef: family ? parentRef : null,
  })
  const side = await h.deps.supervisor.startRun('codex', { text: 'Running side session', images: [] }, { folder: h.root, parentRef })
  const hidden = add('hidden-side', 'gemini')
  const other = add('group-neighbor', 'codex', false)
  setPinned(h.db, childPinKey(sessionRefKey(side.provider, side.nativeRef!)), true)
  const group = makeGroup(h.db, [parentRef, sessionRefKey(other.provider, other.nativeRef!)], 'Fixture group')
  setPinned(h.db, groupCardKey(group.id), true)
  h.hidden.add('gemini')
  const parentCard = await h.card(parent.id, true)
  expect(await h.send({ action: 'sessionDoneOptions', session: parentCard.session })).toEqual({
    status: 'ok', completion: parentCard.completion,
  })
  expect(parentCard.completion?.family?.sideCount).toBe(1)
  expect(await h.send(completionRequest(parentCard, 'mark'))).toEqual({ status: 'ok' })
  expect(h.state(parent.id)?.doneAt).not.toBeNull()
  expect(h.state(side.id)?.doneAt).toBeNull()
  expect((await h.card(side.id, true)).parent).toBe(parentCard.session)
  expect(await h.send(completionRequest(parentCard, 'family'))).toEqual({ status: 'stale' })

  const doneParent = await h.card(parent.id, true)
  const pinnedSide = await h.card(side.id, true)
  expect(pinnedSide.completion?.family).toBeUndefined()
  expect(await h.send(completionRequest(pinnedSide, 'mark'))).toEqual({ status: 'ok' })
  expect(getRun(h.db, side.id)?.status).toBe('running')
  expect(await h.send(completionRequest(doneParent, 'family'))).toEqual({ status: 'stale' })
  expect(await h.send(completionRequest(await h.card(side.id, true), 'reopen'))).toEqual({ status: 'ok' })
  const review = completionRequest(await h.card(parent.id, true), 'family')
  const arrival = add('arriving-side', 'codex')
  h.projection.changed({ kind: 'sessions', runIds: [arrival.id] })
  expect(await h.send(review)).toEqual({ status: 'stale' })
  expect(h.state(side.id)?.doneAt).toBeNull()

  const updated = await h.card(parent.id, true)
  expect(updated.completion?.family?.sideCount).toBe(2)
  expect(await h.send(completionRequest(updated, 'family'))).toEqual({ status: 'ok' })
  expect(h.save.mock.lastCall?.[0].map(ref => ref.id).sort()).toEqual([side.id, arrival.id].sort())
  expect(h.save.mock.lastCall?.[1]).toBe(true)
  expect(h.state(hidden.id)?.doneAt).toBeNull()
  expect(h.state(other.id)?.doneAt).toBeNull()
  expect(getRun(h.db, arrival.id)?.status).toBe('running')
  expect(h.codex.callsOf('interrupt')).toEqual([])
  expect(h.codex.callsOf('stop')).toEqual([])

  h.controls(false)
  const remaining = await h.send({ action: 'read' }) as Board
  expect(remaining.cards.map(card => card.session.split(':')[0])).toEqual([other.id])
  expect(await h.send({ action: 'read', includeDone: true, session: parentCard.session })).toEqual({ status: 'unavailable' })
})

it('lets a new turn outlive a done mark, just like the desktop board', async () => {
  const h = await completionSetup()
  h.controls(true)
  const run = getRun(h.db, h.runId)!
  setRunDone(h.db, run.id, true, Date.parse(run.startedAt) - 1)
  h.projection.changed({ kind: 'sessions', runIds: [run.id] })
  const card = await h.card(run.id)
  expect(card.completion?.done).toBe(false)
  expect(mobileSummary(h.deps).map(item => item.session)).toContain(card.session)
  const board = await h.send({ action: 'read', includeDone: true }) as Board
  expect(board.projects).toEqual(h.page.projects)
  expect(await h.send({ action: 'read' })).toMatchObject({ projects: h.page.projects })
  const thread = await h.send({ action: 'read', includeDone: true, session: card.session })
  expect(thread).toMatchObject({ status: 'ok', completion: { done: false } })
  expect(await h.send(completionRequest(card, 'mark'))).toEqual({ status: 'ok' })
  expect((await h.card(run.id)).completion?.done).toBe(true)
})


function seedPhoneBoard(db: Parameters<typeof boardProjection>[0], folder: string, count: number, at: number) {
  db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < ?)
    INSERT INTO runs (id, provider, folder, permission_profile, instruction, native_ref, status, started_at, last_event_at, done_at)
    SELECT 'card-' || i, 'codex', ?, 'auto', 'Example ' || i, 'ref-' || i, 'idle', ? + i, ? + i,
      CASE WHEN i % 10 = 0 THEN NULL ELSE ? + i END FROM n`).run(count, folder, at, at, at)
}

// The guard measures a rename on an already loaded board. Build the cold projection
// in fixture setup so creating and indexing 20,000 runs does not compete with the update.
async function loadedPhoneBoard(count: number) {
  const h = await setup()
  const { db } = h.deps
  db.prepare("UPDATE runs SET permission_profile = 'full' WHERE id = ?").run(h.runId)
  seedPhoneBoard(db, h.root, count, Date.now() - 60_000)
  h.controls(true)
  const displayBoard = boardProjection(db, () => ({}))
  const home = mobileHome({ ...h.deps, displayBoard, saveSessionDone: () => {} }, 'phone', () => true)
  const read = (extra: object = {}) => home('phone', {
    action: 'read', trackBoard: true, includeDone: true, ...extra,
  }) as Promise<Board>
  const first = await read()
  return { db, displayBoard, read, first }
}

describe.each([2_000, 20_000])('phone board with %i cards', count => {
  let board: Awaited<ReturnType<typeof loadedPhoneBoard>>
  beforeEach(async () => { board = await loadedPhoneBoard(count) })

  it('places only the renamed family and checks one ticket key', async () => {
    const { db, displayBoard, read, first } = board
    const placements = vi.spyOn(sharedBoard, 'boardFamilies')
    const comparisons = vi.spyOn(sharedBoard, 'compareBoardRows')
    const keys = vi.spyOn(tickets, 'sessionTicketKey')
    onTestFinished(() => { placements.mockRestore(); comparisons.mockRestore(); keys.mockRestore() })
    renameInOrbit(db, 'codex', 'ref-1', 'Last card')
    displayBoard.changed({ kind: 'sessions', runIds: ['card-1'] })
    const page = await read({ prefixLength: first.cards.length, prefixDigest: first.prefixDigest })
    expect(page.prefixUnchanged).toBe(true)
    expect(page.boardDigest).not.toBe(first.boardDigest)
    expect((await read({ offset: count - 1 })).cards[0]?.title).toBe('Last card')
    expect(placements.mock.calls.map(([rows]) => rows.length)).toEqual([1])
    expect(keys).toHaveBeenCalledTimes(1)
    expect(comparisons.mock.calls.length).toBeLessThan(100)
  })
})

it.each([false, true])('keeps a renamed family together across alert reads (duplicate parent %s)', async duplicate => {
  const h = await setup()
  const { db } = h.deps
  seedPhoneBoard(db, h.root, 3, Date.now() - 60_000)
  db.exec("UPDATE runs SET done_at = NULL WHERE provider = 'codex'")
  db.exec("UPDATE runs SET parent_ref = 'codex:ref-1' WHERE id = 'card-3'")
  if (duplicate) db.exec("UPDATE runs SET native_ref = 'ref-1', last_event_at = last_event_at - 1000 WHERE id = 'card-2'")
  const displayBoard = boardProjection(db, () => ({}))
  h.controls(true)
  const home = mobileHome({ ...h.deps, displayBoard, saveSessionDone: () => {} }, 'phone', () => true)
  const read = () => home('phone', { action: 'read', trackBoard: true, includeDone: true }) as Promise<Board>
  const first = await read()
  const parent = first.cards.find(card => card.title === 'Example 1')!
  expect(parent.completion?.family?.sideCount).toBe(1)
  const placements = vi.spyOn(sharedBoard, 'boardFamilies')
  onTestFinished(() => placements.mockRestore())
  for (const id of [3, 1]) {
    renameInOrbit(db, 'codex', 'ref-' + id, 'Renamed ' + id)
    displayBoard.changed({ kind: 'sessions', runIds: ['card-' + id] })
    displayBoard.homeRuns(['card-' + id])
    if (duplicate && id === 3) {
      expect((await read()).cards.find(card => card.title === 'Renamed 3')?.parent).toBe(parent.session)
    }
  }
  const page = await read()
  expect(page.cards.find(card => card.title === 'Renamed 3')).toMatchObject({ parent: parent.session, parentTitle: 'Renamed 1' })
  expect(page.cards.find(card => card.title === 'Renamed 1')?.completion).toEqual(parent.completion)
  if (!duplicate) expect(placements.mock.calls.map(([rows]) => rows.length)).toEqual([2])
  displayBoard.changed({ kind: 'sessions' })
  expect((await read()).cards).toEqual(page.cards)
})

it('places and formats 600 cards once across 20 offsets, and patches only one changed row', async () => {
  const h = await setup()
  const { db } = h.deps
  db.prepare("UPDATE runs SET permission_profile = 'full' WHERE id = ?").run(h.runId)
  seedPhoneBoard(db, h.root, 600, Date.now() - 10_000)
  const projection = boardProjection(db, () => ({}))
  const deps = { ...h.deps, displayBoard: projection, saveSessionDone: () => {} }
  h.controls(true)
  const home = mobileHome(deps, 'phone', () => true)
  const placements = vi.spyOn(sharedBoard, 'boardFamilies')
  const ownership = vi.spyOn(sessions, 'heldOnBoard')
  const serialized = vi.spyOn(JSON, 'stringify')
  onTestFinished(() => { placements.mockRestore(); ownership.mockRestore(); serialized.mockRestore() })
  const cardWrites = () => serialized.mock.calls.filter(([value]) =>
    value && typeof value === 'object' && 'session' in value && 'section' in value).length
  const blocks = () => serialized.mock.calls.filter(([value]) => Array.isArray(value) &&
    typeof value[0] === 'string' && value[0].startsWith('{"session":')).length
  const prefixTails = () => serialized.mock.calls.flatMap(([value]) => Array.isArray(value) && value.length === 3 &&
    typeof value[0] === 'string' && Array.isArray(value[1]) && Array.isArray(value[2]) ? [value[2].length] : [])
  const read = (offset = 0) => home('phone', { action: 'read', trackBoard: true, includeDone: true, offset }) as Promise<Board>
  const pages: Board[] = []
  for (let i = 0; i < 20; i++) pages.push(await read(i * 30))
  expect(pages.every(page => page.status === 'ok' && page.boardDigest === pages[0]!.boardDigest)).toBe(true)
  expect(new Set(pages.flatMap(page => page.cards.map(card => card.session))).size).toBe(600)
  expect(placements).toHaveBeenCalledTimes(1)
  expect(ownership).toHaveBeenCalledTimes(600)
  expect(cardWrites()).toBe(600)
  expect(prefixTails()).toEqual(pages.map((_, i) => (i + 1) * 30 % 64))
  expect(blocks()).toBe(10)

  for (const spy of [placements, ownership, serialized]) spy.mockClear()
  projection.changed({ kind: 'outside', outsideIds: ['unrelated-outside'] })
  const last = await read(570)
  expect(last.more).toBe(false)
  expect(last.cards.at(-1)?.title).toBe('Example 1')
  expect(placements).not.toHaveBeenCalled()
  expect(ownership).not.toHaveBeenCalled()
  expect(cardWrites()).toBe(0)
  expect(prefixTails()).toEqual([])

  renameInOrbit(db, 'codex', 'ref-1', 'Updated last card')
  projection.changed({ kind: 'sessions', runIds: ['card-1'] })
  expect((await read(570)).cards.at(-1)?.title).toBe('Updated last card')
  expect(ownership).toHaveBeenCalledTimes(1)
  expect(cardWrites()).toBe(1)
  expect(prefixTails()).toEqual([600 % 64])
  expect(blocks()).toBe(1)
  const refreshed = await home('phone', {
    action: 'read', trackBoard: true, includeDone: true, prefixLength: 240, prefixDigest: pages[7]!.prefixDigest,
  }) as Board
  expect(refreshed).toMatchObject({ prefixUnchanged: true, prefixMore: true, prefixDigest: pages[0]!.prefixDigest })
  expect(refreshed.boardDigest).not.toBe(pages[0]!.boardDigest)

  serialized.mockClear()
  renameInOrbit(db, 'codex', 'ref-600', 'Updated first card')
  projection.changed({ kind: 'sessions', runIds: ['card-600'] })
  const changed = await home('phone', {
    action: 'read', trackBoard: true, includeDone: true, prefixLength: 600, prefixDigest: pages.at(-1)!.prefixDigest,
  }) as Board
  expect(changed.prefixUnchanged).toBeUndefined()
  expect(changed.cards[0]?.title).toBe('Updated first card')
  expect(prefixTails()).toEqual([600 % 64, 30])
  await read()
  expect(prefixTails()).toEqual([600 % 64, 30])
  await read(30)
  expect(prefixTails()).toEqual([600 % 64, 30, 60])
  expect(blocks()).toBe(1)

  h.controls(false)
  h.controls(true)
  for (const spy of [placements, ownership, serialized]) spy.mockClear()
  expect((await read(570)).cards.at(-1)?.title).toBe('Updated last card')
  expect(placements).toHaveBeenCalledTimes(1)
  expect(cardWrites()).toBe(600)
})

it('validates the actual returned prefix through variable byte limits and updates its More flag', async () => {
  const h = await setup()
  const { db } = h.deps
  seedPhoneBoard(db, h.root, 45, Date.now() - 10_000)
  const save = { saveSessionDone: () => {} }
  h.controls(true)
  const projection = boardProjection(db, () => ({}))
  const request = { action: 'read', trackBoard: true, includeDone: true }
  const home = mobileHome({ ...h.deps, ...save, displayBoard: projection }, 'phone', () => true)
  const issue = (ref: number, id: number, count: number) => {
    const created = Array.from({ length: count }, (_, i) => ({
      at: 1, createdAt: i, ticket: { id: `APP-${id + i}`, url: `https://linear.app/sample/issue/APP-${id + i}`,
        title: 'Example', status: 'Started', statusType: 'started' as const, updatedAt: null, description: null },
    }))
    tickets.recordTickets(db, 'codex', 'ref-' + ref, { created, seen: [] }, 1)
  }
  for (let id = 1; id <= 45; id++) {
    setPinned(db, 'codex:ref-' + id, true)
    issue(id, 1000 + id * 200, 150)
  }
  for (const pinnedOnly of [true, false]) {
    const base = { ...request, pinnedOnly }
    const read = (extra: object = {}) => home('phone', { ...base, ...extra }) as Promise<Board>
    const fresh = mobileHome({ ...h.deps, ...save }, 'phone', () => true)
    let offset = 0
    const cards: Board['cards'] = []
    let prefix: { prefixLength: number; prefixDigest?: string } | undefined
    while (true) {
      const page = await read({ offset })
      const reference = await fresh('phone', { ...base, offset }) as Board
      const omitNonce = (rows: Board['cards']) => rows.map(card => ({ ...card, completion: card.completion?.done }))
      expect(omitNonce(page.cards)).toEqual(omitNonce(reference.cards))
      expect(page.cards.length).toBeLessThan(30)
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(64_000)
      cards.push(...page.cards)
      offset += page.cards.length
      if (!prefix && offset > 18 && page.more) prefix = { prefixLength: offset, prefixDigest: page.prefixDigest }
      if (!page.more) break
    }
    expect(new Set(cards.map(card => card.session)).size).toBe(pinnedOnly ? 45 : 46)
    expect(prefix).toBeDefined()
    const old = await read(prefix)
    expect(old).toMatchObject({ prefixUnchanged: true, prefixMore: true })
    expect(old.prefixDigest).not.toBe(prefix!.prefixDigest)
    expect(await read({ trackBoard: false })).not.toHaveProperty('prefixDigest', expect.any(String))

    // A change to a badge in Previous work (inside the ordinary view's tail)
    // or older idle pinned work (inside the pinned view's tail) needs no refill.
    const tail = cards.at(-1)!
    const tailRef = Number(tail.title.slice('Example '.length))
    if (!Number.isNaN(tailRef) && tailRef > 0) {
      const id = 'APP-' + (1000 + tailRef * 200)
      const previous = pinnedOnly ? 'completed' : 'unstarted'
      tickets.applyTicketStates(db, [id], [{ id, status: previous, statusType: previous }], 2)
      const below = await read(prefix)
      expect(below).toMatchObject({ prefixUnchanged: true, prefixMore: true })
      expect(below.boardDigest).not.toBe(old.boardDigest)
    }
    const first = cards.find(card => card.title.startsWith('Example '))!
    const id = 'APP-' + (1000 + Number(first.title.slice('Example '.length)) * 200)
    const inside = pinnedOnly ? 'completed' : 'unstarted'
    tickets.applyTicketStates(db, [id], [{ id, status: inside, statusType: inside }], 3)
    expect((await read(prefix)).prefixUnchanged).toBeUndefined()
  }
})

it('refreshes pagination, palette and layout while keeping a matching first page', async () => {
  const h = await setup()
  const { db } = h.deps
  const clock = vi.spyOn(Date, 'now')
  const now = Date.now()
  clock.mockReturnValue(now)
  onTestFinished(() => clock.mockRestore())
  seedPhoneBoard(db, h.root, 320, now - 10_000)
  const projection = boardProjection(db, () => ({}))
  const home = mobileHome({ ...h.deps, displayBoard: projection }, 'phone', () => true)
  const read = (extra: object = {}) => home('phone', { action: 'read', trackBoard: true, ...extra }) as Promise<Board>
  const first = await read()
  const prefix = { prefixLength: first.cards.length, prefixDigest: first.prefixDigest }
  expect(first).toMatchObject({ more: true })
  const suffix = await read({ offset: first.cards.length })
  for (const card of suffix.cards) setRunDone(db, card.session.split(':')[0]!, true)
  projection.changed({ kind: 'sessions', runIds: suffix.cards.map(card => card.session.split(':')[0]!) })
  setSetting(db, APPEARANCE_KEY, '{"color":"nord"}')
  const shorter = await read(prefix)
  expect(shorter).toMatchObject({ cards: first.cards, prefixUnchanged: true, prefixMore: false, more: false, theme: { id: 'nord' } })
  expect(shorter.boardDigest).not.toBe(first.boardDigest)

  const top = first.cards[0]!
  const topId = top.session.split(':')[0]!
  const made = getRun(db, topId)!
  setPinned(db, sessionRefKey(made.provider, made.nativeRef!), true)
  expect(await read(prefix)).toMatchObject({ cards: [expect.objectContaining({ pinned: true }), ...first.cards.slice(1)] })
  expect((await read(prefix)).prefixUnchanged).toBeUndefined()

  const parent = getRun(db, first.cards[1]!.session.split(':')[0]!)!
  db.prepare('UPDATE runs SET parent_ref = ? WHERE id = ?').run(sessionRefKey(parent.provider, parent.nativeRef!), topId)
  projection.changed({ kind: 'sessions', runIds: [topId] })
  expect((await read()).cards.find(card => card.session === top.session)).toMatchObject({ parent: first.cards[1]!.session })
  const holder = vi.spyOn(h.deps.supervisor, 'boardHolders').mockReturnValue({ terminals: new Set([topId]), codex: new Set() })
  onTestFinished(() => holder.mockRestore())
  expect((await read()).cards.some(card => card.session === top.session)).toBe(false)
  holder.mockReturnValue({ terminals: new Set(), codex: new Set() })
  expect((await read()).cards.some(card => card.session === top.session)).toBe(true)

  h.hidden.add('codex')
  expect((await read()).cards.every(card => card.provider !== 'codex')).toBe(true)
  h.hidden.delete('codex')
  clock.mockReturnValue(now + RECENT_MS)
  expect((await read()).cards.find(card => !card.pinned)?.section).toBe('Previous work')
  clock.mockReturnValue(now + PREVIOUS_MS)
  expect((await read()).cards.every(card => card.pinned)).toBe(true)
})

it('renders only requested conversation images and rejects stale, foreign and replaced sources', async () => {
  const h = await setup()
  const session = h.page.cards[0]!.session
  const renderImage = vi.fn(async (data: Buffer, _full: boolean) => data)
  const handle = mobileHome({ ...h.deps, renderImage }, 'phone', () => true)
  const send = (request: object) => handle('phone', request)
  const png = { mediaType: 'image/png' as const, data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/q0cAAAAASUVORK5CYII=' }
  const files = await saveAttachments([png, { name: 'note.txt', mediaType: 'text/plain', data: 'YQ==' }, png])
  const path = files[0]!.path
  appendEvent(h.deps.db, h.runId, { type: 'message', role: 'user', text: '', images: files, final: true })
  appendEvent(h.deps.db, h.runId, { type: 'message', role: 'assistant', text: '![disk](' + path + ')', final: true })
  appendEvent(h.deps.db, h.runId, { type: 'message', role: 'assistant', text: '', images: [files[2]!], final: true })
  const read = vi.spyOn(localImages, 'readImageFile')
  onTestFinished(() => read.mockRestore())
  type Detail = { photos?: { id: string; digest?: string }[] }
  const request = { action: 'read', session, trackTranscript: true }
  const page = await send(request) as { status: string; transcriptDigest: string; details: Detail[] }
  const [user, link, answer] = page.details.slice(-3)
  expect(user).toMatchObject({ files: ['note.txt'], images: 2 })
  expect(user?.photos).toHaveLength(2)
  expect(link?.photos).toBeUndefined()
  expect(answer?.photos).toHaveLength(1)
  expect(JSON.stringify(user)).not.toContain(path)
  expect(JSON.stringify(page)).not.toContain(png.data)
  for (let i = 0; i < 5; i++) expect(await send({ ...request, transcriptDigest: page.transcriptDigest }))
    .toMatchObject({ transcriptUnchanged: true })
  const generation = user!.photos![0]!.id
  const image = { action: 'image', session, generation, text: 'thumbnail' }
  for (const invalid of [{ ...image, path }, { ...image, text: path }, { ...image, generation: generation + 'x' }]) {
    expect(await send(invalid)).toEqual({ status: 'unavailable' })
  }
  expect(await handle('other', image)).toEqual({ status: 'denied' })
  const other = await h.send(h.start) as { status: string; session: string }
  expect(await send({ ...image, session: other.session })).toEqual({ status: 'unavailable' })
  expect(read).not.toHaveBeenCalled()
  expect(renderImage).not.toHaveBeenCalled()
  expect(await send(image)).toEqual({ status: 'ok', imageData: png.data })
  expect(await send({ ...image, generation: answer!.photos![0]!.id, text: 'full' })).toEqual({ status: 'ok', imageData: png.data })
  expect(read).toHaveBeenCalledTimes(2)
  expect(renderImage.mock.calls.map(([, full]) => full)).toEqual([false, true])

  h.controls(true)
  expect(await send(image)).toEqual({ status: 'unavailable' })
  const result = await send({ action: 'explore', session, text: 'history' }) as { status: string; explore: string }
  const history = JSON.parse(result.explore).items
  const earlier = { ...image, generation: history.at(-3).detail.photos[0].id }
  expect(await send({ ...earlier, text: 'check' })).toEqual({ status: 'ok' })
  expect(read).toHaveBeenCalledTimes(2)
  expect(await send(earlier)).toEqual({ status: 'ok', imageData: png.data })
  await rename(path, path + '.moved')
  expect(await send(earlier)).toEqual({ status: 'unavailable' })
  await symlink(path + '.moved', path)
  expect(await send(earlier)).toEqual({ status: 'unavailable' })
  expect(renderImage).toHaveBeenCalledTimes(3)
  renderImage.mockImplementationOnce(async data => { h.controls(false); return data })
  const last = { ...image, generation: history.at(-1).detail.photos[0].id }
  expect(await send(last)).toEqual({ status: 'unavailable' })
  expect(await send(last)).toEqual({ status: 'unavailable' })
  expect(await send({ ...earlier, text: 'check' })).toEqual({ status: 'unavailable' })
  expect(renderImage).toHaveBeenCalledTimes(4)
})
