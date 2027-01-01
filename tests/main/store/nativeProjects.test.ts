// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { projectTicketPanel, ticketSessions } from '../../../src/main/tickets/projectPanel'
import { projectRead } from '../../../src/main/tickets/projectReader'
import { connectorRestriction, recordTrackerRefusal } from '../../../src/main/tickets/policy'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type DatabaseSync, StatementSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { linearPlugin } from '../../../src/shared/plugins/catalog'
import { pluginKey } from '../../../src/shared/plugins/install'
import { HIDDEN_KEY } from '../../../src/shared/agents'
import { sessionLink } from '../../../src/shared/orbitLinks'
import { openDb } from '../../../src/main/store/db'
import { linkedWork, linkWork, objectKey, objectUrl } from '../../../src/main/store/linkedWork'
import { changeProjectLink, delegatedProjectLinks, editProject, homeProjects, nativeProject, onProjectChange, panelProjects, projectForSession, projectList } from '../../../src/main/store/nativeProjects'
import { setNativeRef } from '../../../src/main/store/runs'
import { setSetting } from '../../../src/main/store/settings'
import { transaction } from '../../../src/main/store/sqlite'
import { delegationRelations } from '../../../src/main/store/workTopics'

vi.mock(import('../../../src/main/tickets/projectReader'), async original => ({ ...await original(), projectRead: vi.fn() }))

let db: DatabaseSync
let root: string
const lead = sessionLink('codex', 'lead')
const peer = sessionLink('claude', 'peer')
const worker = sessionLink('claude', 'worker')
const linearUrl = 'https://linear.app/example/project/winter-audit-ab1234567890'
const create = { action: 'create', name: 'Winter audit', linearUrl } as const
function session(ref: string, provider = 'claude') {
  db.prepare("INSERT INTO runs(id,provider,native_ref,instruction,status) VALUES (?,?,?,'fixture','completed')").run(ref, provider, ref)
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-native-projects-'))
  db = openDb(join(root, 'orbit.db'))
  session('lead', 'codex')
  session('peer')
})
afterEach(() => {
  vi.restoreAllMocks()
  db.close()
  rmSync(root, { recursive: true, force: true })
})

it('reuses an exact retry, persists the identity, and moves the edge with its session', () => {
  const changed = vi.fn()
  onProjectChange(db, changed)
  const p = editProject(db, lead, create)
  expect(p.url).toMatch(/^orbit:\/\/project\/local_[a-f0-9-]+$/)
  expect(objectKey(db, p.url)).toBeTruthy()
  expect(editProject(db, lead, create)).toEqual(p)
  expect(changed).toHaveBeenCalledExactlyOnceWith({ kind: 'sessionProjects', url: lead, projectIds: [p.id], members: [{ url: lead, role: 'member' }] })
  db.close()
  db = openDb(join(root, 'orbit.db'))
  expect(panelProjects(db, lead).projects[0]?.native).toEqual(p)
  setNativeRef(db, 'lead', 'replacement')
  const replacement = sessionLink('codex', 'replacement')
  expect(projectForSession(db, replacement, p.url)).toEqual(p)
  expect(projectForSession(db, lead, p.url)).toBeNull()
  expect(linkedWork(db, p.url)).toEqual([{ url: replacement, source: 'manual' }])
  expect(editProject(db, replacement, { action: 'bind', projectUrl: p.url, linearUrl: null })).not.toHaveProperty('linearUrl')
  expect(nativeProject(db, p.url)).not.toHaveProperty('linearUrl')
  expect(projectList(db, 'WINTER')).toHaveLength(1)
})

it('keeps same-name efforts separate, rejects conflicting Linear identities and rolls back failed writes', () => {
  const p = editProject(db, lead, create)
  expect(() => editProject(db, peer, { ...create, linearUrl: linearUrl.replace('winter-audit', 'renamed') })).toThrow(/already linked/)
  const other = editProject(db, peer, { action: 'create', name: create.name })
  expect(other.id).not.toBe(p.id)
  expect(projectList(db, '')).toHaveLength(2)
  expect(() => editProject(db, peer, { action: 'bind', projectUrl: p.url, linearUrl: null })).toThrow(/Join/)
  expect(() => editProject(db, peer, { action: 'bind', projectUrl: other.url, linearUrl })).toThrow(/already linked/)
  const changed = vi.fn()
  onProjectChange(db, changed)
  expect(() => transaction(db, () => {
    editProject(db, lead, { action: 'create', name: 'Rollback' })
    throw new Error('fixture rollback')
  })).toThrow('fixture rollback')
  expect(changed).not.toHaveBeenCalled()
  expect(projectList(db, 'Rollback')).toEqual([])
})

it('reads all Home projects and membership keys in fixed SQL calls and seeks only named projects for patches', () => {
  const p = editProject(db, lead, create)
  const all = vi.spyOn(StatementSync.prototype, 'all')
  const get = vi.spyOn(StatementSync.prototype, 'get')
  expect(homeProjects(db)).toEqual([{ ...p, sessions: [lead], taskIds: [] }])
  expect(all).toHaveBeenCalledTimes(2)
  expect(get).toHaveBeenCalledOnce()
  all.mockRestore()
  get.mockRestore()

  const empty = editProject(db, peer, { action: 'create', name: create.name })
  editProject(db, peer, { action: 'leave', projectUrl: empty.url })
  for (let i = 0; i < 41; i++) {
    editProject(db, peer, { action: 'create', name: `Project ${i}` })
    session(`member-${i}`)
    editProject(db, sessionLink('claude', `member-${i}`), { action: 'join', projectUrl: p.url })
  }

  const reads = vi.spyOn(StatementSync.prototype, 'all')
  const single = vi.spyOn(StatementSync.prototype, 'get')
  const full = homeProjects(db)
  expect(full).toHaveLength(43)
  const populated = full.find(project => project.id === p.id)!
  expect(populated.sessions).toHaveLength(42)
  expect(full.find(project => project.id === empty.id)).toEqual({ ...empty, sessions: [], taskIds: [] })
  expect(reads).toHaveBeenCalledTimes(2)
  expect(single).toHaveBeenCalledOnce()

  reads.mockClear()
  single.mockClear()
  expect(homeProjects(db, [])).toEqual([])
  expect(() => homeProjects(db, [42])).toThrow(/Invalid project IDs/)
  expect(reads).not.toHaveBeenCalled()
  expect(single).not.toHaveBeenCalled()
  expect(homeProjects(db, [p.id, p.id, 'missing', create.name])).toEqual([populated])
  expect(reads).toHaveBeenCalledTimes(2)
  expect(single).toHaveBeenCalledOnce()
  expect(reads.mock.results.map(result => result.value.length)).toEqual([1, 42])

  const plans = reads.mock.calls.slice().map((args, i) => {
    const sql = (reads.mock.contexts[i] as StatementSync).sourceSQL
    expect(sql).not.toMatch(/\b(?:runs|events|message_search|todos|work_topics)\b/)
    return db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(row => String(row.detail))
  })
  expect(plans[0]).toContainEqual(expect.stringMatching(/SEARCH p .*\(id=\?\)/))
  expect(plans[1]!.filter(detail => /SEARCH l .*\(first_url=\? AND second_url>\? AND second_url<\?\)/.test(detail))).toHaveLength(2)
  expect(plans[1]).toContainEqual(expect.stringMatching(/SEARCH x .*\(provider=\? AND native_ref=\?\)/))
  expect(plans[1]).toContainEqual(expect.stringMatching(/SEARCH o .*\(kind=\? AND id=\?\)/))
})

it('returns only confirmed visible session links and exact direct task keys on Home', () => {
  const p = editProject(db, lead, create)
  const available = sessionLink('codex', 'outside')
  const dismissed = sessionLink('codex', 'dismissed')
  const unavailable = sessionLink('codex', 'unavailable')
  const insertOutside = db.prepare(`INSERT INTO external_sessions
    (id, provider, native_ref, first_message, last_activity_at, state, created_at) VALUES (?, 'codex', ?, '', 1, ?, 1)`)
  insertOutside.run('outside-card', 'outside', 'new')
  insertOutside.run('dismissed-card', 'dismissed', 'dismissed')
  session('dismissed', 'codex')
  for (const url of [peer, available, dismissed, unavailable]) linkWork(db, p.url, url, 'agent')
  session('removed', 'codex')
  const removed = sessionLink('codex', 'removed')
  editProject(db, removed, { action: 'join', projectUrl: p.url })
  editProject(db, removed, { action: 'leave', projectUrl: p.url })
  session('worker', 'codex')
  db.exec("INSERT INTO delegation_workers(run_id,lead_id,seq,role) VALUES ('worker','lead',1,'execute')")

  const taskIds = ['T-1', 'owner/Task 2', 'local_00000000-0000-4000-8000-000000000001']
  for (const id of taskIds) linkWork(db, p.url, objectUrl(db, 'task', id), 'manual')
  linkWork(db, lead, objectUrl(db, 'task', 'indirect'), 'manual')
  linkWork(db, p.url, objectUrl(db, 'site', 'https://example.com/site'), 'manual')
  linkWork(db, p.url, 'orbit://task/local_00000000-0000-4000-8000-000000000002', 'manual')
  linkWork(db, p.url, 'orbit://task/removed', 'manual')
  changeProjectLink(db, p.url, 'orbit://task/removed', 'unlink')
  setSetting(db, HIDDEN_KEY, '["claude"]')

  const [entry] = homeProjects(db)
  expect(entry).toEqual({ ...p, sessions: expect.any(Array), taskIds: expect.any(Array) })
  expect(entry!.sessions.toSorted()).toEqual([lead, available, unavailable].sort())
  expect(entry!.taskIds.toSorted()).toEqual(taskIds.sort())
})

it('invalidates only the named Home project when a directly linked task changes', () => {
  const p = editProject(db, lead, create)
  const task = objectUrl(db, 'task', 'task-1')
  const notify = vi.fn()
  onProjectChange(db, notify)
  expect(changeProjectLink(db, task, p.url, 'link')).toBe(true)
  expect(changeProjectLink(db, task, p.url, 'link')).toBe(false)
  expect(notify).toHaveBeenCalledExactlyOnceWith({ kind: 'sessionProjects', url: task, projectIds: [p.id] })
  expect(homeProjects(db, [p.id])[0]?.taskIds).toEqual(['task-1'])
  notify.mockClear()
  expect(changeProjectLink(db, p.url, task, 'unlink')).toBe(true)
  expect(notify).toHaveBeenCalledExactlyOnceWith({ kind: 'sessionProjects', url: task, projectIds: [p.id] })
  expect(homeProjects(db, [p.id])[0]?.taskIds).toEqual([])
})

it('rejects malformed input and stale or hidden sessions without writing', () => {
  for (const value of [linearUrl + '?token=x', linearUrl + '#x', linearUrl + '\n', linearUrl.replace('linear.app', 'linear.app.example'),
    linearUrl.replace('project', 'issue'), linearUrl.replace('https:', 'http:'), linearUrl.replace('linear.app','user@linear.app')]) {
    expect(() => editProject(db, lead, { ...create, linearUrl: value })).toThrow(/Linear/)
  }
  for (const name of ['', ' ', 'A\nB', 'A\u202eB', 'X'.repeat(161)]) expect(() => editProject(db, lead, { ...create, name })).toThrow()
  setSetting(db, HIDDEN_KEY, '["claude"]')
  for (const url of [peer, 'orbit://session/codex/missing', lead + '?x', 'orbit://task/example'])
    expect(() => editProject(db, url, create)).toThrow()
  expect(projectList(db, '')).toEqual([])
})

it('shows delegated context from existing and future workers without making siblings members, and honors dismissal', () => {
  session('worker')
  const p = editProject(db, lead, create)
  const related = (url: string) => delegatedProjectLinks(db, url, delegationRelations(db, url))
  expect(related(p.url)).toEqual([])
  db.exec("INSERT INTO delegation_workers(run_id,lead_id,seq,role) VALUES ('worker','lead',1,'execute')")
  expect(related(p.url)).toEqual([{ url: worker, label: 'Delegated work' }])
  expect(related(worker)).toEqual([{ url: p.url, label: 'Parent project' }])
  expect(panelProjects(db, worker).projects).toEqual([])
  const child = editProject(db, worker, { action: 'create', name: 'Child project' })
  expect(related(child.url)).toEqual([])
  expect(projectForSession(db, lead, child.url)).toBeNull()
  expect(changeProjectLink(db, worker, p.url, 'link')).toBe(true)
  expect(related(p.url)).toEqual([])
  editProject(db, worker, { action: 'leave', projectUrl: p.url })
  expect(related(p.url)).toEqual([])
  expect(related(worker)).toEqual([])
})

it('publishes only the changed family, including a new worker once its address is available', () => {
  const changed = vi.fn()
  onProjectChange(db, changed)
  const p = editProject(db, lead, create)
  session('worker')
  db.exec("UPDATE runs SET native_ref = NULL WHERE id = 'worker'")
  db.exec("INSERT INTO delegation_workers(run_id,lead_id,seq,role) VALUES ('worker','lead',1,'execute')")
  changed.mockClear()
  setNativeRef(db, 'worker', 'worker')
  setNativeRef(db, 'worker', 'worker')
  expect(changed).toHaveBeenCalledExactlyOnceWith({
    kind: 'sessionProjects', url: worker, projectIds: [p.id], members: [{ url: worker, role: 'worker' }],
  })
  editProject(db, lead, { action: 'leave', projectUrl: p.url })
  expect(changed.mock.lastCall?.[0].members).toEqual([{ url: lead, role: 'removed' }, { url: worker, role: 'removed' }])
  editProject(db, lead, { action: 'join', projectUrl: p.url })
  expect(changed.mock.lastCall?.[0].members).toEqual([{ url: lead, role: 'member' }, { url: worker, role: 'worker' }])
  changeProjectLink(db, worker, p.url, 'link')
  editProject(db, lead, { action: 'leave', projectUrl: p.url })
  expect(changed.mock.lastCall?.[0].members).toEqual([{ url: lead, role: 'removed' }])
  changeProjectLink(db, worker, p.url, 'unlink')
  editProject(db, lead, { action: 'join', projectUrl: p.url })
  expect(changed.mock.lastCall?.[0].members).toEqual([{ url: lead, role: 'member' }])
})

it('seeks one member page without reading history, even with unrelated sessions and links', () => {
  const p = editProject(db, lead, create)
  for (let i = 0; i < 100; i++) {
    session('p' + i)
    if (i < 23) editProject(db, sessionLink('claude', 'p' + i), { action: 'join', projectUrl: p.url })
  }
  const all = vi.spyOn(StatementSync.prototype, 'all')
  const page = panelProjects(db, lead, p.id)
  expect(page.urls).toHaveLength(20)
  expect(page.more).toBe(true)
  expect(all).toHaveBeenCalledOnce()
  expect(all.mock.results[0]!.value).toHaveLength(21)
  const sql = (all.mock.contexts[0] as StatementSync).sourceSQL
  expect(sql).not.toMatch(/events|message_search/)
  expect(db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...all.mock.calls[0]!).map(r => r.detail).join(' ')).toMatch(/SEARCH linked_work/)
  expect(panelProjects(db, lead, p.id, 20).urls).toHaveLength(3)
  expect(panelProjects(db, peer, p.id).urls).toEqual([])
  setSetting(db, HIDDEN_KEY, '["claude"]')
  expect(panelProjects(db, lead, p.id).urls).toEqual([])
})

it('joins a ticket start at first provider identity and respects a removed project binding', () => {
  const project = editProject(db, lead, create)
  onProjectChange(db, vi.fn())
  for (const id of ['first', 'second']) {
    db.prepare("INSERT INTO runs(id,provider,instruction,status) VALUES (?,'claude','sample','starting')").run(id)
    db.prepare("INSERT INTO project_ticket_starts VALUES (?,?,'example/ab1234567890','sample','codex:lead')").run(id, project.id)
    if (id === 'second') editProject(db, lead, { action: 'bind', projectUrl: project.url, linearUrl: null })
    setNativeRef(db, id, id)
    expect(projectForSession(db, sessionLink('claude', id), project.url)).toEqual(id === 'first' ? project : null)
  }
})

it('skips empty ticket pages and seeks only the requested starts in the project', () => {
  const project = editProject(db, lead, create)
  const ticket = { uuid: randomUUID(), id: 'WIN-1', url: 'https://linear.app/example/issue/WIN-1',
    title: 'Verify', sessions: [], parent: null, status: 'Todo' }
  const start = db.prepare("INSERT INTO project_ticket_starts VALUES (?,?,'example/ab1234567890',?,'codex:lead')")
  for (let i = 0; i < 100; i++) {
    const ref = 'unrelated-' + i
    session(ref)
    start.run(ref, project.id, randomUUID())
  }
  session('worker')
  start.run('worker', project.id, ticket.uuid)
  const prepare = vi.spyOn(db, 'prepare')
  const all = vi.spyOn(StatementSync.prototype, 'all')
  ticketSessions(db, project.id, linearUrl, [])
  expect(prepare).not.toHaveBeenCalled()
  expect(all).not.toHaveBeenCalled()
  ticketSessions(db, project.id, linearUrl, [ticket])
  expect(ticket.sessions).toEqual([worker])
  expect(all).toHaveBeenCalledOnce()
  expect(all.mock.results[0]!.value).toHaveLength(1)
  const sql = (all.mock.contexts[0] as StatementSync).sourceSQL
  const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...all.mock.calls[0]!).map(row => String(row.detail))
  expect(plan).toContainEqual(expect.stringMatching(/SEARCH .* USING (?:COVERING )?INDEX project_ticket_issue \(project_id=\? AND linear_key=\? AND issue_uuid=\?\)/))
})

it.each([
  { otherWorkspace: false, uuid: 'matching', blocks: true },
  { otherWorkspace: false, uuid: 'legacy', blocks: true },
  { otherWorkspace: false, uuid: 'different', blocks: false },
  { otherWorkspace: true, uuid: 'matching', blocks: false },
] as const)('rechecks a creator recorded after listing ($uuid, other workspace: $otherWorkspace)', async ({ otherWorkspace, uuid, blocks }) => {
  const project = editProject(db, lead, create)
  const ticket = { uuid: randomUUID(), id: 'WIN-1', url: 'https://linear.app/example/issue/WIN-1',
    title: 'Verify', status: 'Todo' }
  const { read } = connections(ticket)
  const { panel, owner, list } = drawer(project.url)
  const page = await list(lead)
  expect(page.tickets[0]?.sessions).toEqual([])
  const input = { projectUrl: project.url, member: lead, activeSession: lead, linearUrl, ticket }
  const start = panel.start(owner, input)
  const savedUuid = uuid === 'legacy' ? null : uuid === 'matching' ? ticket.uuid : randomUUID()
  db.prepare('INSERT INTO linear_tickets(id,uuid,title,url) VALUES (?,?,?,?)')
    .run(ticket.id, savedUuid, ticket.title, otherWorkspace ? 'https://linear.app/other/issue/WIN-1' : ticket.url)
  db.prepare("INSERT INTO session_tickets VALUES (?,'claude','peer',1)").run(ticket.id)
  db.exec("INSERT INTO runs(id,provider,instruction,status) VALUES ('fresh','claude','sample','starting')")
  if (blocks) expect(() => start({ id: 'fresh' })).toThrow(/already started/)
  else start({ id: 'fresh' })
  expect(db.prepare('SELECT run_id FROM project_ticket_starts').all()).toEqual(blocks ? [] : [{ run_id: 'fresh' }])
  expect(page.tickets[0]?.sessions).toEqual([])
  expect(read).toHaveBeenCalledOnce()
  if (blocks) {
    expect((await list(lead)).tickets[0]?.sessions).toEqual([peer])
    expect(() => start({ id: 'fresh' })).toThrow(/already started/)
    expect(db.prepare('SELECT run_id FROM project_ticket_starts').all()).toEqual([])
  }
})

it('checks the active session and starts once, carrying restrictions through first binding', async () => {
  const project = editProject(db, lead, create)
  const owner = new EventEmitter() as unknown as WebContents
  const panel = projectTicketPanel(db, { codex: vi.fn(), claude: vi.fn() })
  const list = (active = lead) => panel.list(owner, lead, active, project.url, linearUrl, 'test')
  const ticket = { uuid: randomUUID(), id: 'WIN-1', url: 'https://linear.app/example/issue/WIN-1',
    title: 'Verify', sessions: [], parent: null, status: 'Todo' }
  const { read } = connections(ticket)
  editProject(db, peer, { action: 'join', projectUrl: project.url })
  recordTrackerRefusal(db, 'claude', 'peer')
  await expect(list(peer)).rejects.toThrow()
  expect(read).not.toHaveBeenCalled()
  recordTrackerRefusal(db, 'codex', 'lead', 'ticket creation')
  await expect(list()).resolves.toEqual({ reader: 'codex', tickets: [ticket] })
  const notify = vi.fn()
  onProjectChange(db, notify)
  const input = { projectUrl: project.url, member: lead, activeSession: lead, linearUrl, ticket }
  db.exec("INSERT INTO runs(id,provider,instruction,status) VALUES ('fresh','claude','sample','starting')")
  expect(() => panel.start(owner, { ...input, ticket: { ...ticket, id: 'WIN-2' } })({ id: 'fresh' })).toThrow(/refresh/)
  const start = panel.start(owner, input)
  start({ id: 'fresh' })
  expect(() => start({ id: 'repeat' })).toThrow(/already started/)
  expect(connectorRestriction(db, null, 'fresh')?.blocks('linear', 'createissue')).toBe(true)
  setNativeRef(db, 'fresh', 'worker')
  expect(() => start({ id: 'repeat' })).toThrow(/already started/)
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ ticketUuid: ticket.uuid, url: worker }))
  expect(connectorRestriction(db, { provider: 'claude', nativeRef: 'worker' }, '')?.blocks('linear', 'createissue')).toBe(true)
  ticketSessions(db, project.id, linearUrl, [ticket])
  expect(ticket.sessions).toEqual([worker])
  read.mockRejectedValueOnce(new Error('denied'))
  await expect(list()).rejects.toThrow(/declined/)
  await expect(list()).rejects.toThrow(/declined/)
  expect(read).toHaveBeenCalledTimes(2)
})

it('does not repeat a declined project read from a different session after restart', async () => {
  const project = editProject(db, lead, create)
  session('other', 'claude')
  const other = sessionLink('claude', 'other')
  editProject(db, other, { action: 'join', projectUrl: project.url })
  const owner = new EventEmitter() as unknown as WebContents
  const user = { id: randomUUID(), organization: { id: randomUUID(), slug: 'example', url: 'https://linear.app/example' } }
  const read = vi.fn(async (name: string) => {
    if (name === 'GetCurrentUser') return { user }
    throw new Error('denied')
  })
  vi.mocked(projectRead).mockReset().mockImplementation(async (_bins, _provider, run) => run(read))
  const list = (member: string) => projectTicketPanel(db, { codex: vi.fn(), claude: vi.fn() })
    .list(owner, member, member, project.url, linearUrl, 'test')
  await expect(list(lead)).rejects.toThrow(/declined/)
  db.exec('DELETE FROM project_linear_readers')
  db.close()
  db = openDb(join(root, 'orbit.db'))
  user.id = randomUUID()
  await expect(list(other)).rejects.toThrow(/declined/)
  expect(projectRead).toHaveBeenCalledOnce()
  expect(read.mock.calls.map(([name]) => name)).toEqual(['GetCurrentUser', 'RetrieveEntities'])
})

it('checks the destination refusal again when the connector verifies identity', async () => {
  const project = editProject(db, lead, create)
  const user = { id: randomUUID(), organization: { id: randomUUID(), slug: 'example', url: 'https://linear.app/example' } }
  const operation = createHash('sha256').update('issues/example/ab1234567890').digest('hex')
  const read = vi.fn(async (_name: string) => {
    db.prepare('INSERT INTO project_read_refusals VALUES (?)').run(operation)
    return { user }
  })
  vi.mocked(projectRead).mockReset().mockImplementation(async (_bins, _provider, run) => run(read))
  await expect(drawer(project.url).list(lead)).rejects.toThrow(/declined/)
  expect(projectRead).toHaveBeenCalledOnce()
  expect(read.mock.calls.map(([name]) => name)).toEqual(['GetCurrentUser'])
})

function connections(ticket?: { id: string; title: string; uuid: string; url: string; status: string }) {
  const identity = { id: randomUUID(), organization: { id: randomUUID(), slug: 'example', url: 'https://linear.app/example' } }
  const users = { codex: identity, claude: identity }
  const project = { id: randomUUID(), url: linearUrl }
  const calls: string[] = []
  const read = vi.mocked(projectRead).mockReset().mockImplementation(async (_bins, provider, run) =>
    run(async tool => {
      calls.push(provider + '/' + tool)
      if (tool === 'GetCurrentUser') return { user: users[provider] }
      if (tool === 'RetrieveEntities') return { entities: [project] }
      if (tool !== 'ListIssues') throw new Error(tool)
      const issues = ticket ? [{ ...ticket, id: ticket.uuid, identifier: ticket.id, project }] : []
      return { issues, page: { offset: 0, count: issues.length, hasMore: false } }
    }))
  return { read, users, calls }
}

function drawer(url: string) {
  const panel = projectTicketPanel(db, { codex: vi.fn(), claude: vi.fn() })
  const owner = new EventEmitter() as unknown as WebContents
  return {
    panel, owner,
    list: (member: string, active = member) => panel.list(owner, member, active, url, linearUrl, 'sample'),
  }
}

it('inherits the linking session’s reader across providers and restart, and preserves the executing session on start', async () => {
  const project = editProject(db, peer, create)
  const ticket = { uuid: randomUUID(), id: 'WIN-7', url: 'https://linear.app/example/issue/WIN-7', title: 'Check', status: 'Todo' }
  const { read, users, calls } = connections(ticket)
  for (const provider of ['gemini', 'copilot', 'codex', 'claude'] as const) {
    const member = sessionLink(provider, provider)
    session(provider, provider)
    editProject(db, member, { action: 'join', projectUrl: project.url })
    const { panel, owner, list } = drawer(project.url)
    const result = await list(member)
    expect(result.reader).toBe('claude')
    expect(result.tickets[0]?.id).toBe(ticket.id)
    if (provider === 'gemini') {
      db.exec("INSERT INTO runs(id,provider,instruction,status) VALUES ('start','gemini','sample','starting')")
      onProjectChange(db, vi.fn())
      panel.start(owner, { member, activeSession: member, projectUrl: project.url, linearUrl, ticket })({ id: 'start' })
      setNativeRef(db, 'start', 'work')
      expect(projectForSession(db, sessionLink('gemini', 'work'), project.url)).toEqual(project)
      db.close()
      db = openDb(join(root, 'orbit.db'))
    } else expect(result.tickets[0]?.sessions).toEqual([sessionLink('gemini', 'work')])
  }
  expect(read.mock.calls.map(c => c[1])).toEqual(Array(4).fill('claude'))
  users.claude = { ...users.claude, id: randomUUID() }
  calls.length = 0
  await expect(drawer(project.url).list(sessionLink('copilot', 'copilot'))).rejects.toThrow()
  expect(calls).toEqual(['claude/GetCurrentUser'])
  setSetting(db, HIDDEN_KEY, '["claude"]')
  await expect(drawer(project.url).list(sessionLink('gemini', 'gemini'))).rejects.toThrow()
  expect(calls).toHaveLength(1)
})

it('uses an existing Linear association without a chooser and verifies the account before disclosing a project', async () => {
  const project = editProject(db, lead, create)
  const { calls, users } = connections()
  const source = pluginKey(linearPlugin.source)
  const user = users.claude
  const fingerprint = createHash('sha256').update(JSON.stringify([user.organization.id, user.id, 'example'])).digest('hex')
  db.prepare('INSERT INTO plugin_installations VALUES (?,?)').run(source, JSON.stringify({ enabled: true }))
  db.prepare("INSERT INTO plugin_connections VALUES (?,'claude',?,'rev')").run(source, fingerprint)
  const { list } = drawer(project.url)
  users.claude = { ...user, id: randomUUID() }
  await expect(list(lead)).rejects.toThrow()
  expect(calls).toEqual(['claude/GetCurrentUser'])
  users.claude = user
  await expect(list(lead)).resolves.toEqual({ reader: 'claude', tickets: [] })
  expect(calls.every(c => c.startsWith('claude/'))).toBe(true)
  for (const link of [null, linearUrl]) editProject(db, lead, { action: 'bind', projectUrl: project.url, linearUrl: link })
  users.claude = { ...user, organization: { id: randomUUID(), slug: 'other', url: 'https://linear.app/other' } }
  calls.length = 0
  await expect(list(lead)).resolves.toEqual({ reader: 'codex', tickets: [] })
  expect(calls.filter(c => c.startsWith('claude/'))).toEqual(['claude/GetCurrentUser'])
})

it('compares only identities for an unassociated project and stops on ambiguity or a refusal', async () => {
  session('start', 'copilot')
  const member = sessionLink('copilot', 'start')
  const project = editProject(db, member, create)
  const { calls, users, read } = connections()
  users.claude = { ...users.codex, id: randomUUID() }
  const { list } = drawer(project.url)
  await expect(list(member)).rejects.toThrow()
  expect(calls).toEqual(['codex/GetCurrentUser', 'claude/GetCurrentUser'])
  read.mockRejectedValueOnce(new Error('denied'))
  await expect(list(member)).rejects.toThrow(/declined/)
  await expect(list(member)).rejects.toThrow(/declined/)
  expect(read).toHaveBeenCalledTimes(3)
})

it('finds the matching workspace from Gemini and rejects stale reads and launches across a relink', async () => {
  session('start', 'gemini')
  const member = sessionLink('gemini', 'start')
  const project = editProject(db, member, create)
  const ticket = { uuid: randomUUID(), id: 'WIN-7', url: 'https://linear.app/example/issue/WIN-7', title: 'Check', status: 'Todo' }
  const { calls, users } = connections(ticket)
  users.codex = { ...users.codex, organization: { id: randomUUID(), slug: 'other', url: 'https://linear.app/other' } }
  const { panel, owner, list } = drawer(project.url)
  const relink = () => {
    for (const link of [null, linearUrl]) editProject(db, member, { action: 'bind', projectUrl: project.url, linearUrl: link })
  }
  expect((await list(member)).reader).toBe('claude')
  expect(calls.filter(c => c.startsWith('codex/'))).toEqual(['codex/GetCurrentUser'])
  relink()
  const start = panel.start(owner, { member, activeSession: member, projectUrl: project.url, linearUrl, ticket })
  expect(() => start({ id: 'invalid' })).toThrow(/Refresh/)
  const pending = list(member)
  relink()
  await expect(pending).rejects.toThrow()
})

it('verifies nested session ancestry and restrictions before starting any connector', async () => {
  const project = editProject(db, lead, create)
  session('child', 'gemini')
  session('nested', 'copilot')
  const nested = sessionLink('copilot', 'nested')
  const { read } = connections()
  const { list } = drawer(project.url)
  await expect(list(lead, nested)).rejects.toThrow()
  expect(read).not.toHaveBeenCalled()
  db.exec("UPDATE runs SET parent_ref='codex:lead' WHERE id='child'")
  db.exec("UPDATE runs SET parent_ref='gemini:child' WHERE id='nested'")
  await expect(list(lead, nested)).resolves.toEqual({ reader: 'codex', tickets: [] })
  recordTrackerRefusal(db, 'gemini', 'child')
  await expect(list(lead, nested)).rejects.toThrow()
  expect(read).toHaveBeenCalledTimes(1)
})

it.each(['codex', 'claude'])('recognizes a legacy %s refusal before any project request', async provider => {
  const project = editProject(db, lead, create)
  editProject(db, peer, { action: 'join', projectUrl: project.url })
  db.exec('DELETE FROM project_linear_readers')
  const { users, calls } = connections()
  users.claude = { ...users.codex, id: randomUUID() }
  const scope = JSON.stringify([provider, 'issues/example/ab1234567890'])
  const previous = users.codex.organization.id + '/' + users.codex.id
  const legacy = createHash('sha256').update(JSON.stringify([scope, previous])).digest('hex')
  db.prepare('INSERT INTO project_read_refusals VALUES (?)').run(legacy)
  await expect(drawer(project.url).list(peer)).rejects.toThrow(/declined/)
  expect(calls).toEqual(['codex/GetCurrentUser'])
  users.codex = users.claude
  await expect(drawer(project.url).list(peer)).rejects.toThrow(/declined/)
  expect(projectRead).toHaveBeenCalledOnce()
  expect(calls).toEqual(['codex/GetCurrentUser'])
})
