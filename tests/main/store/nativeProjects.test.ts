// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type DatabaseSync, StatementSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HIDDEN_KEY } from '../../../src/shared/agents'
import { sessionLink } from '../../../src/shared/orbitLinks'
import { openDb } from '../../../src/main/store/db'
import { linkedWork, objectKey } from '../../../src/main/store/linkedWork'
import { changeProjectLink, delegatedProjectLinks, editProject, nativeProject, onProjectChange, panelProjects, projectForSession, projectList } from '../../../src/main/store/nativeProjects'
import { setNativeRef } from '../../../src/main/store/runs'
import { setSetting } from '../../../src/main/store/settings'
import { transaction } from '../../../src/main/store/sqlite'
import { delegationRelations } from '../../../src/main/store/workTopics'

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
