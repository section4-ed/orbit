// @vitest-environment node
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { Worker } from 'node:worker_threads'
import { StatementSync, type DatabaseSync } from 'node:sqlite'
import { cancelMobileSearch } from '../../../src/main/mobile/explore'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { PLUGIN_CONTEXT } from '../../../src/shared/orbitContext'
import { boardProjection } from '../../../src/main/boardProjection'
import * as boardTitles from '../../../src/main/outside/file'
import * as sessions from '../../../src/main/sessions'
import { messageMatches } from '../../../src/main/store/messageIndex'
import { expect, it, onTestFinished, vi } from 'vitest'
import { mobileHome, mobileSummary } from '../../../src/main/mobile/home'
import { appendEvent, createRun, openPending, setGeneratedTitle, setNativeRef, setRunDone } from '../../../src/main/store/runs'
import * as messages from '../../../src/main/mobile/message'
import { waitUntil } from '../../processes'
import { pilot } from './host'

interface Item {
  id: string
  title?: string
  role?: string
  text?: string
  kind?: string
  state?: string
  session?: string
  previewID?: string
  anchor?: string
  project?: string
  snippet?: string
  paths?: string[]
}

interface Wire {
  status: string
  explore?: string
  cards?: { session: string; title: string; parent?: string }[]
}

async function setup() {
  const h = await pilot()
  onTestFinished(h.dispose)
  onTestFinished(() => { cancelMobileSearch(h.deps.db) })
  const access = { interactive: true, active: true, hidden: false }
  const deps = { ...h.deps, claude: { currentRequest: () => undefined },
    interactive: () => access.interactive, providerShown: () => !access.hidden }
  const handle = mobileHome(deps, 'phone', () => access.active)
  const send = (raw: object) => handle('phone', raw) as Promise<Wire>
  const session = (await send({ action: 'read' })).cards![0]!.session
  const explore = (text: string, generation?: string, card = session) =>
    send({ action: 'explore', session: card, text, ...(generation === undefined ? {} : { generation }) })
  const searchRequest = (text: string, generation?: string, project?: string) =>
    send({ action: 'search', text, ...(generation === undefined ? {} : { generation }), ...(project ? { project } : {}) })
  const search = async (text: string, generation?: string, project?: string) => {
    for (let polls = 0; polls < 200; polls++) {
      const reply = await searchRequest(text, generation, project)
      if (reply.status !== 'ok') return reply
      const page = payload(reply)
      if (page.items.length || !page.next) return reply
      if (page.next === generation) await sleep(10)
      generation = page.next
    }
    throw new Error('Search did not finish')
  }
  function run(instruction: string, nativeRef: string, options?: Partial<Parameters<typeof createRun>[1]>) {
    return createRun(deps.db, { provider: 'claude', permissionProfile: 'auto', model: 'sonnet', effort: null, folder: h.root,
      status: 'idle', nativeRef, instruction, ...options })
  }
  const message = (text: string, run = h.runId) =>
    appendEvent(deps.db, run, { type: 'message', role: 'assistant', final: true, text })
  return { ...h, access, deps, handle, send, session, explore, search, searchRequest, run, message }
}

function payload(wire: Wire) {
  expect(wire.status).toBe('ok')
  expect(Buffer.byteLength(JSON.stringify(wire))).toBeLessThanOrEqual(64_000)
  return JSON.parse(wire.explore!) as {
    items: Item[]; next?: string; state?: string; preview?: { kind: string; content: string; truncated?: boolean }
  }
}

it('requires the authenticated Home peer, current eligibility and affirmative interactive access', async () => {
  const h = await setup()
  const raw = { action: 'explore', session: h.session, text: 'history' }
  expect(await h.handle('other phone', raw)).toEqual({ status: 'denied' })
  expect(await h.send({ ...raw, text: 'preview', project: '/private/secret' })).toEqual({ status: 'denied' })
  expect(await h.send({ ...raw, text: 'preview', generation: '/private/secret' })).toEqual({ status: 'stale' })
  expect(await h.send({ ...raw, session: h.runId })).toEqual({ status: 'unavailable' })
  expect(await h.send({ ...raw, action: 'search', text: 'failed' })).toEqual({ status: 'denied' })
  expect(await h.search('😺'.repeat(257))).toEqual({ status: 'denied' })
  const defaultAccess = mobileHome({ ...h.deps, interactive: undefined }, 'phone', () => true)
  expect(await defaultAccess('phone', raw)).toEqual({ status: 'locked' })

  let calls = 0
  const lockedBeforeSend = mobileHome({ ...h.deps, interactive: () => ++calls === 1 }, 'phone', () => true)
  expect(await lockedBeforeSend('phone', raw)).toEqual({ status: 'locked' })
  h.access.interactive = false
  expect(await h.send(raw)).toEqual({ status: 'locked' })
  expect(await h.search('failed')).toEqual({ status: 'locked' })
  expect(await h.send({ action: 'read', session: h.session })).toMatchObject({ status: 'ok' })
  h.access.interactive = true
  h.access.hidden = true
  expect(await h.send(raw)).toEqual({ status: 'unavailable' })
  expect(payload(await h.search('failed')).items).toEqual([])
  h.access.hidden = false
  setRunDone(h.deps.db, h.runId, true)
  expect(await h.send(raw)).toEqual({ status: 'unavailable' })
  h.access.active = false
  expect(await h.send(raw)).toEqual({ status: 'denied' })
})

it('pages entire recorded messages within the double-encoded wire budget, including UTF-8 and escaped text', async () => {
  const h = await setup()
  const huge = '🙂中\n"\t\\\u0001'.repeat(8000)
  h.message('first test line')
  for (let i = 0; i < 30; i++) h.message('Line ' + i)
  h.message(huge)
  let page = payload(await h.explore('history'))
  const rows = [...page.items]
  h.message('arrived after page one')
  let pages = 1
  while (page.next) {
    expect(++pages).toBeLessThan(30)
    page = payload(await h.explore('history', page.next))
    rows.unshift(...page.items)
  }
  expect(new Set(rows.map(row => row.id)).size).toBe(rows.length)
  expect(rows.map(row => row.text)).toContain('first test line')
  expect(rows.filter(row => row.id.split(':')[0] === rows.at(-1)!.id.split(':')[0]).map(row => row.text).join('')).toEqual(huge)
  expect(rows.map(row => row.text)).not.toContain('arrived after page one')
  expect(payload(await h.explore('history')).items.at(-1)?.text).toBe('arrived after page one')
  const oldPage = payload(await h.explore('history'))
  setNativeRef(h.deps.db, h.runId, 'replaced')
  expect(await h.explore('history', oldPage.next)).toEqual({ status: 'unavailable' })
  const replacement = (await h.send({ action: 'read' })).cards![0]!.session
  expect(await h.explore('history', oldPage.next, replacement)).toEqual({ status: 'stale' })
})

it('opens hits from older messages and off-board-page busy children with stable summary IDs', async () => {
  const h = await setup()
  const project = join(h.root, 'Orchard')
  const parent = h.run('Unique parent', 'parent', { folder: project })
  const child = h.run('Busy seedling', 'child', { folder: project, status: 'running', parentRef: 'claude:' + parent.nativeRef })
  h.message('Start with the café ledger.', child.id)
  for (let i = 0; i < 36; i++) h.message('Later child output ' + i, child.id)
  for (let i = 0; i < 42; i++) {
    const run = h.run('Orchard tree ' + i, 'tree' + i)
    h.message('For the orchard', run.id)
  }
  const secret = h.run('Hidden from Home', 'outside', { permissionProfile: 'full' })
  h.message('café ledger forbidden', secret.id)
  const hits = payload(await h.search('CAFÉ LEDGER')).items
  expect(hits).toHaveLength(1)
  expect(hits[0]).toMatchObject({ kind: 'message', state: 'working', title: 'Busy seedling', snippet: expect.stringContaining('café ledger') })
  const { session, anchor } = hits[0]!
  expect(payload(await h.explore('history', anchor, session)).items.at(-1)?.text).toBe('Start with the café ledger.')
  expect(payload(await h.explore('activity', undefined, session)).state).toBe('working')
  expect(await h.explore('history', anchor, h.session)).toEqual({ status: 'stale' })
  expect(await h.send({ action: 'read', session })).toMatchObject({ status: 'ok' })
  expect(mobileSummary(h.deps).find(card => card.session === session)).toEqual({ session, state: 'working' })
  expect(mobileSummary(h.deps)).toHaveLength(45)

  let page = payload(await h.search('orchard'))
  const projectHit = page.items.find(item => item.kind === 'project')!
  expect(projectHit).toMatchObject({ title: 'Orchard', project: expect.any(String) })
  const byProject = payload(await h.search('', undefined, projectHit.project)).items
  expect(byProject.map(item => item.title).sort()).toEqual(['Busy seedling', 'Unique parent'])
  expect(await h.search('', undefined, project)).toEqual({ status: 'unavailable' })
  const ids = page.items.map(item => item.id)
  const metadata = page.next!
  while (page.next) {
    page = payload(await h.search('orchard', page.next))
    ids.push(...page.items.map(item => item.id))
    expect(ids.length).toBeLessThan(100)
  }
  expect(ids).toHaveLength(87)
  expect(new Set(ids).size).toBe(ids.length)
  expect(await h.search('different', metadata)).toEqual({ status: 'stale' })
  setRunDone(h.deps.db, child.id, true)
  expect(await h.search('orchard', metadata)).toEqual({ status: 'stale' })
  expect(await h.explore('activity', undefined, session)).toEqual({ status: 'unavailable' })
})

it('refreshes a working child and finds a match on a later Home page', async () => {
  const h = await setup()
  const parent = h.run('Parent', 'parent')
  const child = h.run('Busy child', 'child', { status: 'running', parentRef: 'claude:' + parent.nativeRef })
  h.message('child marker', child.id)
  const { session } = payload(await h.search('child marker')).items[0]!
  expect(payload(await h.explore('activity', undefined, session))).toMatchObject({ state: 'working', items: [] })
  h.agent.emit(child.id, { type: 'thought', text: 'Checking generated output' })
  h.agent.emit(child.id, { type: 'tool.started', name: 'Edit', summary: 'raw arguments', paths: [join(h.root, 'src/app.ts')] })
  const recent = payload(await h.explore('activity', undefined, session))
  expect(recent.items).toMatchObject([{ title: 'Edit', paths: ['src/app.ts'] }, { title: 'Progress', text: 'Checking generated output' }])
  expect(JSON.stringify(recent)).not.toContain('raw arguments')
  const old = h.run('Off page needle', 'old')
  h.message('off page needle', old.id)
  for (let i = 0; i < 34; i++) h.run('Board filler ' + i, 'filler' + i, { status: 'running' })
  const badge = payload(await h.search('off page needle')).items.find(item => item.kind === 'session')!
  expect((await h.send({ action: 'read' })).cards!.map(card => card.session)).not.toContain(badge.session)
  expect(await h.send({ action: 'read', session: badge.session })).toMatchObject({ status: 'ok' })
})

it('previews recorded code, diffs and inline images and never follows file references', async () => {
  const h = await setup()
  const scope = join(h.root, 'work')
  mkdirSync(scope)
  const secret = join(h.root, 'secret.txt')
  writeFileSync(secret, 'outside symlink target')
  symlinkSync(secret, join(scope, 'linked.txt'))
  const run = h.run('Files session', 'files', { folder: scope })
  const other = h.run('Other session', 'other', { folder: scope })
  const session = payload(await h.search('Files session')).items[0]!.session
  const otherSession = payload(await h.search('Other session')).items[0]!.session
  appendEvent(h.deps.db, run.id, { type: 'files.written', paths: [join(scope, 'linked.txt'), secret, '../secret.txt', '/etc/passwd'] })
  const fence = '```'
  const diff = '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new\n'
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/q0cAAAAASUVORK5CYII='
  h.message(`File: ${secret}\n${fence}diff app.ts\n${diff}${fence}\n![small](data:image/png;base64,${png})\n![disk](file://${secret})\n${fence}ts source.ts\nconst ok = 1;\n${fence}`, run.id)
  h.message(`${fence}txt own.txt\nother session\n${fence}`, other.id)
  const previews = payload(await h.explore('files', undefined, session)).items
  expect(previews).toMatchObject([
    { kind: 'diff', title: 'app.ts' }, { kind: 'image', title: 'Embedded image' },
    { kind: 'code', title: 'source.ts' }, { kind: 'file', title: 'linked.txt' },
  ])
  expect(previews[3]!.previewID).toBeUndefined()
  const diffID = previews[0]!.previewID!
  expect(payload(await h.explore('preview', diffID, session)).preview?.content).toBe(diff)
  expect(payload(await h.explore('preview', previews[1]!.previewID!, session)).preview?.content).toBe(png)
  expect(await h.explore('preview', diffID, otherSession)).toEqual({ status: 'stale' })
  expect(await h.explore('preview', 'linked.txt', session)).toEqual({ status: 'stale' })
  const history = JSON.stringify(payload(await h.explore('history', undefined, session)))
  expect(history).not.toContain(secret)
  expect(history).not.toContain(png)
  expect(payload(await h.search('secret.txt')).items).toEqual([])
  const embedded = payload(await h.search('embedded image')).items
  expect(embedded).toMatchObject([{ session, snippet: expect.stringContaining('[Embedded image]') }])
  expect(JSON.stringify(embedded)).not.toContain(png)
})

it('moves past batches of unsupported file records and preserves all entries across a file page boundary', async () => {
  const h = await setup()
  h.message('```diff oldest.diff\n-first\n+second\n```')
  for (let i = 0; i < 27; i++) {
    appendEvent(h.deps.db, h.runId, { type: 'files.written', paths: ['/private/unrelated-' + i] })
  }
  for (let i = 0; i < 4; i++) {
    appendEvent(h.deps.db, h.runId, { type: 'files.written', paths: Array.from({ length: 16 }, (_, j) => `src/${i}-${j}.ts`) })
  }
  let page = payload(await h.explore('files'))
  const names = page.items.map(file => file.title)
  let pages = 1
  while (page.next) {
    expect(++pages).toBeLessThan(12)
    page = payload(await h.explore('files', page.next))
    names.push(...page.items.map(file => file.title))
  }
  expect(names).toHaveLength(65)
  expect(new Set(names).size).toBe(65)
  expect(names.at(-1)).toBe('oldest.diff')
})

function searchHandoffs(db: DatabaseSync) {
  const jobs: { query: string; before: number; runs?: string[]; stopped: Int32Array; finished: Promise<unknown>; release: () => void }[] = []
  const post = Worker.prototype.postMessage
  const submissions = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (this: Worker, job) {
    const finished = new Promise<unknown>(resolve => {
      this.once('message', batch => setImmediate(() => resolve(batch)))
    })
    let released = false
    const release = () => {
      if (released) return
      released = true
      post.call(this, job)
    }
    jobs.push({ query: job.query, before: job.before, runs: job.runs, stopped: job.stopped, finished, release })
  })
  onTestFinished(async () => {
    cancelMobileSearch(db)
    submissions.mockRestore()
    for (const job of jobs) job.release()
    await Promise.all(jobs.map(job => job.finished))
  })
  return jobs
}

it('reuses one search view and advances three sparse worker batches without a request for each batch', async () => {
  const h = await setup()
  const excluded = h.run('Outside Home', 'outside-history', { permissionProfile: 'full' })
  for (let i = 0; i < 256; i++) h.run('Sample session ' + i, 'sample-' + i)
  h.message('one RARE-NEEDLE in older history')
  h.message('rare-needle and excluded-only', excluded.id)
  h.message('a second rare-needle farther along')
  const insert = h.deps.db.prepare("INSERT INTO events(run_id, seq, type, payload, at) VALUES(?, ?, ?, ?, 0)")
  const count = Number(h.deps.db.prepare('SELECT count(*) AS count FROM events').get()!.count)
  h.deps.db.exec('BEGIN')
  for (let i = count; i < 3072; i++) {
    insert.run(h.runId, 10_000 + i, 'message', JSON.stringify({ role: 'assistant', text: 'filler 🙂' }))
  }
  h.deps.db.exec('COMMIT')
  const board = boardProjection(h.deps.db, () => ({}))
  const handle = mobileHome({ ...h.deps, displayBoard: board }, 'phone', () => true)
  const jobs = searchHandoffs(h.deps.db)
  const title = vi.spyOn(boardTitles, 'boardRunTitle')
  const ownership = vi.spyOn(sessions, 'heldOnBoard')
  const fullRows: number[] = []
  const namedRows: number[] = []
  const statements = Object.getPrototypeOf(insert) as typeof insert
  const read = statements.all
  const sql = vi.spyOn(statements, 'all').mockImplementation(function (this: typeof insert, ...args: Parameters<typeof read>) {
    const rows = Reflect.apply(read, this, args) as ReturnType<typeof read>
    if (this.sourceSQL.includes('AS reports_to_agent')) (args.length ? namedRows : fullRows).push(rows.length)
    return rows
  })
  onTestFinished(() => { title.mockRestore(); sql.mockRestore(); ownership.mockRestore() })
  let requests = 0
  const search = async (text: string, generation?: string) => {
    const response = payload(await handle('phone', { action: 'search', text, ...(generation ? { generation } : {}) }) as Wire)
    requests++
    return response
  }
  const runBatches = async (start: number, query: string) => {
    for (let i = start; i < start + 3; i++) {
      await waitUntil(() => expect(jobs).toHaveLength(i + 1))
      expect(jobs[i]!.query).toBe(query)
      jobs[i]!.release()
      const batch = await jobs[i]!.finished
      const last = i === start + 2
      expect(batch).toMatchObject({ hits: query === 'rare-needle' && last ? [{}, {}] : [] })
      if (last) expect(batch).not.toHaveProperty('before')
      else expect(batch).toHaveProperty('before', expect.any(Number))
    }
  }
  const missing = 'not-in-the-archive'
  const initial = await search(missing)
  expect(initial).toMatchObject({ items: [], next: expect.any(String) })
  const initialTitles = title.mock.calls.length
  expect(initialTitles).toBe(257)
  for (let i = 0; i < 5; i++) expect(await search(missing, initial.next)).toEqual(initial)
  expect(fullRows).toEqual([258])
  expect(namedRows).toEqual([])
  expect(title).toHaveBeenCalledTimes(initialTitles)
  expect(ownership).toHaveBeenCalledTimes(257)
  expect(jobs).toHaveLength(1)
  expect(requests).toBe(6)
  await runBatches(0, missing)
  expect(requests).toBe(6)
  expect(await search(missing, initial.next)).toEqual({ items: [] })
  expect(jobs.filter(job => job.runs)).toHaveLength(1)
  expect(new Set(jobs.map(job => job.stopped))).toHaveLength(1)

  const query = 'rare-needle'
  const next = await search(query)
  expect(Atomics.load(jobs[0]!.stopped, 0)).toBe(1)
  h.message('Activity after the search ceiling')
  board.changed({ kind: 'sessions', runIds: [h.runId] })
  await runBatches(3, query)
  expect(requests).toBe(8)
  const hits = await search(query, next.next)
  expect(hits.next).toBeUndefined()
  expect(hits.items.map(item => item.snippet)).toEqual(['a second rare-needle farther along', 'one RARE-NEEDLE in older history'])
  expect(fullRows).toEqual([258])
  expect(namedRows).toEqual([1])
  expect(ownership).toHaveBeenCalledTimes(258)
  expect(title).toHaveBeenCalledTimes(initialTitles + 1) // One live hit check for both hits.
  expect(jobs.filter(job => job.runs)).toHaveLength(1)
  expect(requests).toBe(9)
})

it('reuses a completed sixth-batch hit page on refresh and bounds retained pages', async () => {
  const h = await setup()
  const query = 'archive-needle'
  const insert = h.deps.db.prepare("INSERT INTO events(run_id, seq, type, payload, at) VALUES(?, ?, 'message', ?, 0)")
  h.deps.db.exec('BEGIN')
  for (let i = 0; i < 18 * 9 + 1; i++) {
    insert.run(h.runId, 10_000 + i, JSON.stringify({ role: 'assistant', text: query + ' ' + i }))
  }
  for (let i = 0; i < 5 * 1024; i++) {
    insert.run(h.runId, 20_000 + i, '{"role":"assistant","text":"filler"}')
  }
  h.deps.db.exec('COMMIT')
  const jobs = searchHandoffs(h.deps.db)
  const initial = payload(await h.searchRequest(query))
  expect(initial).toMatchObject({ items: [], next: expect.any(String) })
  for (let i = 0; i < 6; i++) {
    await waitUntil(() => expect(jobs).toHaveLength(i + 1))
    jobs[i]!.release()
    const batch = await jobs[i]!.finished
    if (i < 5) expect(batch).toMatchObject({ hits: [] })
  }
  const first = payload(await h.searchRequest(query, initial.next))
  expect(first.items).toHaveLength(18)
  expect(first.items[0]?.snippet).toBe(query + ' 162')
  expect(payload(await h.searchRequest(query))).toEqual(first)
  expect(await h.searchRequest(query, initial.next)).toEqual({ status: 'stale' })
  expect(jobs).toHaveLength(6)

  // Eight later pages displace the first page but keep its successor available.
  let next = first.next
  for (let i = 6; i < 14; i++) {
    expect(next).toEqual(expect.any(String))
    const pending = payload(await h.searchRequest(query, next))
    expect(pending).toMatchObject({ items: [], next: expect.any(String) })
    expect(jobs).toHaveLength(i + 1)
    jobs[i]!.release()
    await jobs[i]!.finished
    const completed = payload(await h.searchRequest(query, pending.next))
    expect(completed.items).toHaveLength(18)
    next = completed.next
  }
  expect(payload(await h.searchRequest(query, first.next)).items[0]?.snippet).toBe(query + ' 144')
  expect(jobs).toHaveLength(14)
  expect(payload(await h.searchRequest(query))).toMatchObject({ items: [], next: expect.any(String) })
  expect(jobs).toHaveLength(15)
})

it('rejects late worker hits after query, title, folder and ownership changes or revocation', async () => {
  const h = await setup()
  const board = boardProjection(h.deps.db, () => ({}))
  const handle = mobileHome({ ...h.deps, displayBoard: board }, 'phone', () => h.access.active)
  const send = (text: string, generation?: string) => handle('phone', { action: 'search', text,
    ...(generation ? { generation } : {}) }) as Promise<Wire>
  h.message('needle in conversation')
  h.run('title only', 'title-record')
  const jobs = searchHandoffs(h.deps.db)
  const query = 'in conversation'
  const begin = async () => {
    const index = jobs.length
    const page = payload(await send(query))
    expect(page).toMatchObject({ items: [], next: expect.any(String) })
    await waitUntil(() => expect(jobs).toHaveLength(index + 1))
    return { token: page.next, job: jobs[index]! }
  }

  const superseded = await begin()
  const otherHome = mobileHome({ ...h.deps, displayBoard: board }, 'other-phone', () => true)
  expect(await otherHome('other-phone', { action: 'search', text: query, generation: superseded.token })).toEqual({ status: 'stale' })
  expect(Atomics.load(superseded.job.stopped, 0)).toBe(0)
  expect(payload(await send('title only')).items[0]?.kind).toBe('session')
  expect(Atomics.load(superseded.job.stopped, 0)).toBe(1)
  superseded.job.release()
  expect(await superseded.job.finished).toBeNull()
  expect(await send(query, superseded.token)).toEqual({ status: 'stale' })

  const moved = await begin()
  h.deps.db.prepare('UPDATE runs SET folder = ? WHERE id = ?').run('/example/Nursery', h.runId)
  board.changed({ kind: 'sessions', runIds: [h.runId] })
  moved.job.release()
  expect(await moved.job.finished).toMatchObject({ hits: [{ snippet: 'needle in conversation' }] })
  expect(await send(query, moved.token)).toEqual({ status: 'stale' })
  expect(Atomics.load(moved.job.stopped, 0)).toBe(1)

  const renamed = await begin()
  setGeneratedTitle(h.deps.db, h.runId, 'New seedling')
  board.changed({ kind: 'sessions', runIds: [h.runId] })
  renamed.job.release()
  await renamed.job.finished
  expect(await send(query, renamed.token)).toEqual({ status: 'stale' })

  const live = await begin()
  live.job.release()
  await live.job.finished
  expect(payload(await send(query, live.token)).items).toMatchObject([{ title: 'New seedling', folder: 'Nursery' }])
  const held = vi.spyOn(h.deps.supervisor, 'terminalHolds').mockImplementation(id => id === h.runId)
  onTestFinished(() => { held.mockRestore() })
  expect(await send(query, live.token)).toEqual({ status: 'stale' }) // Check live ownership even before the display changes.
  held.mockRestore()

  const revoked = await begin()
  h.access.active = false
  cancelMobileSearch(h.deps.db)
  expect(Atomics.load(revoked.job.stopped, 0)).toBe(1)
  revoked.job.release()
  expect(await revoked.job.finished).toBeNull()
  expect(await send(query, revoked.token)).toEqual({ status: 'denied' })
})

it('pauses history on a missing poll and resumes the same continuation at the last batch boundary', async () => {
  const h = await setup()
  h.message('needle in older history')
  const insert = h.deps.db.prepare("INSERT INTO events(run_id, seq, type, payload, at) VALUES(?, ?, 'message', ?, 0)")
  h.deps.db.exec('BEGIN')
  for (let i = 0; i < 1024; i++) insert.run(h.runId, 10_000 + i, '{"role":"assistant","text":"filler"}')
  h.deps.db.exec('COMMIT')
  const jobs = searchHandoffs(h.deps.db)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => { vi.useRealTimers() })
  const query = 'needle'
  const pending = payload(await h.searchRequest(query))
  jobs[0]!.release()
  expect(await jobs[0]!.finished).toMatchObject({ hits: [], before: expect.any(Number) })
  const paused = jobs[1]!
  vi.advanceTimersByTime(2_000)
  expect(Atomics.load(paused.stopped, 0)).toBe(1)
  h.message('new needle outside the original ceiling')
  expect(payload(await h.searchRequest(query, pending.next))).toEqual(pending)
  expect(jobs).toHaveLength(2)
  paused.release()
  expect(await paused.finished).toBeNull()
  const resumed = jobs[2]!
  expect(resumed.before).toBe(paused.before)
  expect(resumed.before).toBeLessThan(jobs[0]!.before)
  resumed.release()
  await resumed.finished
  vi.advanceTimersByTime(6_000)
  expect(payload(await h.searchRequest(query, pending.next)).items.map(item => item.snippet)).toEqual(['needle in older history'])
  expect(jobs).toHaveLength(3)

  cancelMobileSearch(h.deps.db)
  expect(await h.searchRequest(query, pending.next)).toEqual({ status: 'stale' })
})

it('keeps only the last pending continuation and revokes it even while the worker is paused', async () => {
  const h = await setup()
  h.message('needle that must not arrive late')
  const jobs = searchHandoffs(h.deps.db)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => { vi.useRealTimers() })
  const query = 'arrive late'
  const first = payload(await h.searchRequest(query))
  jobs[0]!.release()
  await jobs[0]!.finished
  expect(payload(await h.searchRequest(query)).items).toHaveLength(1)
  expect(await h.searchRequest(query, first.next)).toEqual({ status: 'stale' })
  expect(jobs).toHaveLength(1)
  cancelMobileSearch(h.deps.db)
  const last = payload(await h.searchRequest(query))
  expect(last).toMatchObject({ items: [], next: expect.any(String) })
  vi.advanceTimersByTime(2_000)
  expect(Atomics.load(jobs[1]!.stopped, 0)).toBe(1)
  cancelMobileSearch(h.deps.db)
  jobs[1]!.release()
  expect(await jobs[1]!.finished).toBeNull()
  expect(await h.searchRequest(query, last.next)).toEqual({ status: 'stale' })
  expect(jobs).toHaveLength(2)
})

it('preserves selected project cursors across unrelated renames and fences member and grant changes', async () => {
  const h = await setup()
  const folder = '/example/Nursery'
  const members = Array.from({ length: 20 }, (_, i) => h.run('Seedling ' + i, 'nursery-' + i, { folder }))
  const outsider = h.run('Other seedling', 'elsewhere', { folder: '/example/Orchard' })
  const board = boardProjection(h.deps.db, () => ({}))
  let revision = 0
  const home = mobileHome({ ...h.deps, displayBoard: board, controlRevision: () => revision }, 'phone', () => true)
  const send = (text: string, project?: string, generation?: string) => home('phone', { action: 'search', text,
    ...(project ? { project } : {}), ...(generation ? { generation } : {}) }) as Promise<Wire>
  const project = payload(await send('Nursery')).items.find(item => item.kind === 'project')!.project
  const first = payload(await send('', project))
  expect(first.items).toHaveLength(18)
  expect(first.next).toEqual(expect.any(String))
  const title = vi.spyOn(boardTitles, 'boardRunTitle')
  onTestFinished(() => { title.mockRestore() })
  const changedFolder = (id: string, path: string) => {
    h.deps.db.prepare('UPDATE runs SET folder = ? WHERE id = ?').run(path, id)
    board.changed({ kind: 'sessions', runIds: [id] })
  }
  setGeneratedTitle(h.deps.db, outsider.id, 'Renamed elsewhere')
  board.changed({ kind: 'sessions', runIds: [outsider.id] })
  changedFolder(outsider.id, '/example/New Orchard')
  const second = payload(await send('', project, first.next))
  expect(second.items).toHaveLength(2)
  expect(second.next).toBeUndefined()
  expect(title).toHaveBeenCalledTimes(2)
  expect(new Set([...first.items, ...second.items].map(item => item.title))).toEqual(new Set(members.map((_, i) => 'Seedling ' + i)))

  h.message('History-only match', members[0]!.id)
  const jobs = searchHandoffs(h.deps.db)
  const query = 'history-only'
  const pending = payload(await send(query, project))
  setGeneratedTitle(h.deps.db, outsider.id, 'Named again elsewhere')
  board.changed({ kind: 'sessions', runIds: [outsider.id] })
  jobs[0]!.release()
  await jobs[0]!.finished
  expect(payload(await send(query, project, pending.next)).items).toMatchObject([{ snippet: 'History-only match' }])

  setGeneratedTitle(h.deps.db, members[0]!.id, 'New seedling title')
  board.changed({ kind: 'sessions', runIds: [members[0]!.id] })
  expect(await send('', project, first.next)).toEqual({ status: 'stale' })
  const renamed = payload(await send('', project))
  changedFolder(outsider.id, folder)
  expect(await send('', project, renamed.next)).toEqual({ status: 'stale' })
  const moved = payload(await send('', project))
  revision++
  expect(await send('', project, moved.next)).toEqual({ status: 'stale' })
})

it('rechecks project witnesses without a badge read and queries only pending kinds for session badges', async () => {
  const h = await setup()
  const runs = new Map(Array.from({ length: 20 }, (_, i) => {
    const name = 'Garden ' + i
    return [name, h.run('Seedling ' + i, 'garden-' + i, { folder: '/example/' + name })] as const
  }))
  const sql = vi.spyOn(StatementSync.prototype, 'all')
  onTestFinished(() => { sql.mockRestore() })
  const pendingReads = () => sql.mock.contexts.map(context => (context as StatementSync).sourceSQL)
    .filter(statement => statement.includes('FROM pending_requests WHERE'))
  const first = payload(await h.searchRequest('garden'))
  expect(first.items).toHaveLength(18)
  expect(first.items.every(row => row.kind === 'project')).toBe(true)
  expect(pendingReads()).toEqual([])

  const project = first.items[0]!
  const witness = runs.get(project.title!)!
  openPending(h.deps.db, witness.id, { providerRequestId: 'synthetic-approval', kind: 'approval',
    prompt: { command: 'sample '.repeat(1000) } })
  sql.mockClear()
  expect(payload(await h.searchRequest('', undefined, project.project)).items).toMatchObject([{ kind: 'session', state: 'needsYou' }])
  expect(pendingReads()).toEqual([expect.stringMatching(/^SELECT run_id, kind FROM pending_requests/)])

  const held = vi.spyOn(h.deps.supervisor, 'terminalHolds').mockImplementation(id => id === witness.id)
  onTestFinished(() => { held.mockRestore() })
  sql.mockClear()
  expect(await h.searchRequest('garden')).toEqual({ status: 'stale' })
  expect(pendingReads()).toEqual([])
})

it('matches exhaustive History text and anchors for a short project query across batches', async () => {
  const h = await setup()
  const chosen = h.run('Seedling', 'seedling', { folder: '/example/Nursery' })
  const other = h.run('Other seedling', 'other-seedling', { folder: '/example/Orchard' })
  const project = payload(await h.search('Nursery')).items.find(item => item.kind === 'project')!.project
  const session = (await h.send({ action: 'read' })).cards!.find(card => card.session.startsWith(chosen.id + ':'))!.session
  const filler = h.deps.db.prepare("INSERT INTO events(run_id, seq, type, payload, at) VALUES(?, ?, 'message', ?, 0)")
  const fill = (offset: number) => {
    h.deps.db.exec('BEGIN')
    for (let i = offset; i < offset + 1024; i++) {
      filler.run(h.runId, 10_000 + i, JSON.stringify({ role: 'assistant', text: 'more garden notes' }))
    }
    h.deps.db.exec('COMMIT')
  }
  h.message('Café oldest', chosen.id)
  fill(0)
  appendEvent(h.deps.db, chosen.id, { type: 'message', role: 'user', final: true, requiresFreshInputs: true,
    text: 'hidden-prefix é-reference', composerRequest: 'Café middle' })
  h.message('Only a path /example/é-secret.txt', chosen.id)
  h.message('Café outside the project', other.id)
  fill(1024)
  h.message('Café newest at /example/é-secret.txt', chosen.id)

  const reference = payload(await h.explore('history', undefined, session)).items
    .filter(row => row.text?.toLowerCase().includes('é')).reverse().map(row => row.text)
  expect(reference).toEqual(['Café newest at [local path]', 'Café middle', 'Café oldest'])
  const matches: Item[] = []
  let next: string | undefined
  do {
    const page = payload(await h.search('É', next, project))
    matches.push(...page.items)
    next = page.next
  } while (next)
  expect(matches.map(hit => hit.snippet)).toEqual(reference)
  for (const [i, hit] of matches.entries()) {
    expect(hit.session).toBe(session)
    expect(payload(await h.explore('history', hit.anchor, session)).items.at(-1)?.text).toBe(reference[i])
  }
  expect(payload(await h.search('é-reference')).items).toEqual([])
  expect(payload(await h.search('é-secret')).items).toEqual([])
})

it('rechecks access on continuations and searches the end of a large recorded message', async () => {
  const h = await setup()
  h.message('x'.repeat(2_005_000) + ' café-at-the-end')
  const initial = payload(await h.searchRequest('café-at-the-end'))
  expect(initial).toMatchObject({ items: [], next: expect.any(String) })
  h.access.interactive = false
  expect(await h.searchRequest('café-at-the-end', initial.next)).toEqual({ status: 'locked' })
  h.access.interactive = true
  expect(await h.searchRequest('café-at-the-end', initial.next)).toEqual({ status: 'stale' })
  const page = payload(await h.search('café-at-the-end'))
  expect(page.items).toHaveLength(1)
  const hit = page.items[0]!
  expect(hit.snippet).toContain('café-at-the-end')
  expect(payload(await h.explore('history', hit.anchor, h.session)).items.at(-1)?.text).toContain('café-at-the-end')
  h.access.active = false
  expect(await h.searchRequest('café-at-the-end', initial.next)).toEqual({ status: 'denied' })
})

it('selects the authored prompt before clipping, matching and resolving History anchors', async () => {
  const h = await setup()
  const db = h.deps.db
  const authored = 'I am quoting ' + PLUGIN_CONTEXT + 'Café 🐝 blossom'
  const secret = 'orchardreference'
  const run = h.run(authored, 'plugin')
  const message = { type: 'message', role: 'user', final: true, requiresFreshInputs: true } as const
  appendEvent(db, run.id, { ...message, text: authored + PLUGIN_CONTEXT + secret.repeat(500),
    images: [{ mediaType: 'text/plain', name: 'note.txt', path: '/example/note.txt' }] })
  appendEvent(db, run.id, { ...message, text: 'enriched ' + secret, composerRequest: 'Second question' })
  h.message('Answer with ' + PLUGIN_CONTEXT, run.id)
  const session = (await h.send({ action: 'read' })).cards!.find(card => card.session.startsWith(run.id + ':'))!.session
  const thread = await h.send({ action: 'read', session })
  expect(thread).toMatchObject({ messages: [authored, 'Second question', 'Answer with ' + PLUGIN_CONTEXT],
    details: [{ files: ['note.txt'] }, null, expect.anything()] })
  const history = payload(await h.explore('history', undefined, session))
  expect(history.items.map(item => item.text)).toEqual([authored, 'Second question', 'Answer with ' + PLUGIN_CONTEXT])
  expect(payload(await h.search(secret)).items).toEqual([])
  expect((await messageMatches(db, [secret], 20)).matches.size).toBe(0)
  const titles = payload(await h.search('Café 🐝'))
  const page = titles.items.some(item => item.kind === 'message') ? titles : payload(await h.search('Café 🐝', titles.next))
  const hit = page.items.find(item => item.kind === 'message')!
  expect(hit.snippet).toContain('Café 🐝')
  expect(payload(await h.explore('history', hit.anchor, session)).items.at(-1)?.text).toBe(authored)
  expect((await messageMatches(db, ['blossom'], 20)).matches.get(run.id)?.()?.snippet).toContain('Café 🐝')
})

it('reuses clipped messages and validates only the exact transcript on a live grant', async () => {
  const h = await setup()
  let revision = 0
  const open = () => mobileHome({ ...h.deps, controlRevision: () => revision }, 'phone', () => true)
  const handle = open()
  const read = { action: 'read', session: h.session, trackTranscript: true }
  for (let i = 0; i < 12; i++) h.message('Repeated answer')
  const decode = vi.spyOn(messages, 'mobileText')
  onTestFinished(() => { decode.mockRestore() })
  const first = await handle('phone', read) as { status: string; transcriptDigest: string; messageKeys: string[] }
  expect(new Set(first.messageKeys).size).toBe(12)
  expect(decode).toHaveBeenCalledTimes(12)
  const next = { ...read, transcriptDigest: first.transcriptDigest }
  for (let i = 0; i < 10; i++) {
    const response = await handle('phone', next)
    expect(response).toMatchObject({ status: 'ok', transcriptUnchanged: true, transcriptDigest: first.transcriptDigest })
    for (const key of ['messages', 'roles', 'details', 'messageKeys']) expect(response).not.toHaveProperty(key)
  }
  expect(await handle('phone', read)).toEqual(first)
  expect(decode).toHaveBeenCalledTimes(12)
  h.message('Repeated answer')
  const updated = await handle('phone', next) as typeof first
  expect(updated.transcriptDigest).not.toBe(first.transcriptDigest)
  expect(updated.messageKeys.slice(0, -1)).toEqual(first.messageKeys.slice(1))
  expect(decode).toHaveBeenCalledTimes(13)
  revision++
  const check = { ...read, transcriptDigest: updated.transcriptDigest }
  expect(await handle('phone', check)).toHaveProperty('messages')
  expect(decode).toHaveBeenCalledTimes(25)
  expect(await open()('phone', check)).toHaveProperty('messages')
  for (let i = 0; i < 14; i++) h.message('🐝\u0001"'.repeat(4000))
  const large = await handle('phone', read)
  expect(Buffer.byteLength(JSON.stringify(large))).toBeLessThanOrEqual(64_000)
  expect(large).toEqual(await open()('phone', read).then(page => ({ ...page,
    transcriptDigest: (large as typeof first).transcriptDigest })))
})
