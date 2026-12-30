// @vitest-environment node
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type DatabaseSync, StatementSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { sessionLink } from '../../../src/shared/orbitLinks'
import { continuity } from '../../../src/main/housekeeping/continuity'
import { contributions, type Contribution } from '../../../src/main/housekeeping/contributions'
import { directoryIdentity } from '../../../src/main/paths'
import { createRun, setNativeRef } from '../../../src/main/store/runs'
import { transaction } from '../../../src/main/store/sqlite'
import { editProject, panelProjects } from '../../../src/main/store/nativeProjects'
import { openDb } from '../../../src/main/store/db'
import { delegationRelations, dismissTopic, findWork, recordContributions, workTopics } from '../../../src/main/store/workTopics'
import { HIDDEN_KEY } from '../../../src/shared/agents'
import { setSetting } from '../../../src/main/store/settings'
import { objectUrl } from '../../../src/main/store/linkedWork'

let db: DatabaseSync
let folder: string
let file: string
beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'topic-fixture-')))
  file = join(folder, 'fixture.db')
  db = openDb(file)
})
afterEach(() => { db.close(); rmSync(folder, { recursive: true, force: true }) })

const product = 'Lighthouse'
const audit = 'Winter Performance Audit'
const issue = 'inherited access bug'
const base: Contribution = { role: 'changed', product }
function add(ref: string, parts: Contribution[], root = folder, provider: 'codex' | 'claude' = 'codex') {
  const run = createRun(db, { instruction: 'Example', provider, nativeRef: ref || null, model: 'fixture', effort: null,
    permissionProfile: 'auto', folder: root })
  db.prepare('INSERT INTO tracker_run_folders VALUES (?, ?)').run(run.id, directoryIdentity(root))
  recordContributions(db, run.id, 2, parts)
  return run.id
}
const url = (n: number) => sessionLink('codex', 'r' + n)
const lookup = (name: string) => findWork(db, folder, name, 150).map(item => item.url).sort()
const topic = (address: string, name: string) => workTopics(db, address, [], 0).topics.find(t => t.name === name)!.id

it('keeps both product-scoped and unscoped evidence out of saved project choices and peer pages', () => {
  const parts: Contribution[] = [{ ...base, project: audit }, { role: 'verified', project: audit }]
  add('r1', parts)
  add('r2', parts)
  const topics = workTopics(db, url(1), [], 0).topics.filter(t => t.kind === 'project')
  expect(topics.map(t => t.name)).toEqual([audit, audit])
  expect(panelProjects(db, url(1)).projects).toEqual([])
  const saved = editProject(db, url(1), { action: 'create', name: audit, linearUrl: 'https://linear.app/example/project/audit-ab1234567890' })
  expect(panelProjects(db, url(1)).projects.map(p => p.native)).toEqual([saved])
  for (const topic of topics) {
    expect(workTopics(db, url(1), [topic.id], 0).items.map(item => item.url)).toEqual([url(2), url(1)])
    expect(panelProjects(db, url(1), topic.id).urls).toEqual([])
  }
  expect(panelProjects(db, url(1), saved.id).urls).toEqual([])
  editProject(db, url(2), { action: 'join', projectUrl: saved.url })
  expect(panelProjects(db, url(1), saved.id).urls).toEqual([url(2)])
})

it('limits topic refinements to matching contributions and reports project evidence changes', () => {
  const run = add('r1', [
    { ...base, project: audit, area: 'Editor' },
    { ...base, area: 'Unrelated area', problem: issue },
    { role: 'verified', project: 'Release Prep' },
  ])
  const auditId = topic(url(1), audit)
  const releaseId = topic(url(1), 'Release Prep')
  const refinements = () => workTopics(db, url(1), [auditId], 0).topics.map(t => t.name)
  expect(refinements().sort()).toEqual(['Editor', product].sort())
  expect(workTopics(db, url(1), [releaseId], 0).topics).toEqual([])
  const next = { ...base, project: audit, area: 'Navigation' }
  expect(recordContributions(db, run, 4, [next, { ...next, role: 'verified' }])).toEqual({
    kind: 'sessionProjects', url: url(1), projectIds: [auditId],
  })
  expect(recordContributions(db, run, 4, [next])).toBeUndefined()
  expect(recordContributions(db, run, 5, [{ ...base, area: 'Another area' }])).toBeUndefined()
  expect(dismissTopic(db, url(1), topic(url(1), 'Another area'))).toBeUndefined()
  expect(dismissTopic(db, url(1), topic(url(1), 'Navigation'))).toEqual({
    kind: 'sessionProjects', url: url(1), projectIds: [auditId],
  })
  expect(refinements().sort()).toEqual(['Editor', product].sort())
  expect(dismissTopic(db, url(1), auditId)).toEqual({ kind: 'sessionProjects', url: url(1), projectIds: [auditId] })
  expect(dismissTopic(db, url(1), auditId)).toBeUndefined()
  expect(workTopics(db, url(1), [auditId], 0).items).toEqual([])
  expect(workTopics(db, url(1), [], 0).topics.filter(t => t.kind === 'project').map(t => t.id)).toEqual([releaseId])
})

it('pages only distinct, visible peers with the exact scoped project and authorizes the source before reading peers', () => {
  const part = { ...base, project: audit, area: 'Editor' }
  add('invalid/ref', [part])
  for (let i = 1; i <= 23; i++) add('r' + i, [part])
  add('r23', [{ ...part, area: 'Navigation' }])
  const other = join(folder, 'other')
  mkdirSync(other)
  add('r24', [part], other)
  add('r25', [{ ...part, product: 'Trail Map' }])
  add('r26', [{ ...base, area: 'Editor', problem: issue }])
  add('r27', [part], folder, 'claude')
  const external = add('r28', [part])
  db.prepare("UPDATE runs SET origin = 'terminal' WHERE id = ?").run(external)
  add('r29', [part])
  db.exec(`INSERT INTO external_sessions (id, provider, native_ref, first_message, last_activity_at, state, created_at)
    VALUES ('dismissed', 'codex', 'r29', '', 0, 'dismissed', 0)`)
  const stale = add('r30', [part])
  db.prepare('UPDATE tracker_run_folders SET directory = NULL WHERE run_id = ?').run(stale)
  const id = topic(url(1), audit)
  dismissTopic(db, url(2), id)
  setSetting(db, HIDDEN_KEY, JSON.stringify(['claude']))

  const get = vi.spyOn(StatementSync.prototype, 'get')
  const all = vi.spyOn(StatementSync.prototype, 'all')
  try {
    const first = workTopics(db, url(1), [id], 0)
    expect(first.items.map(item => item.url)).toEqual(Array.from({ length: 20 }, (_, i) => url(23 - i)))
    expect(first.more).toBe(true)
    const reads = all.mock.contexts as StatementSync[]
    const peer = reads.findIndex(statement => statement.sourceSQL.includes('WITH page AS MATERIALIZED'))
    expect(peer).toBeGreaterThanOrEqual(0)
    expect(reads.filter(statement => statement.sourceSQL.includes('WITH page AS MATERIALIZED'))).toHaveLength(1)
    expect([...get.mock.contexts, ...reads].map(statement => (statement as StatementSync).sourceSQL).join(' '))
      .not.toMatch(/\b(events|messages|turn_history|work_clues|linked_work)\b/i)
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + reads[peer].sourceSQL).all(...all.mock.calls[peer]!)
    expect(plan.some(row => String(row.detail).includes('idx_work_topic'))).toBe(true)
    const second = workTopics(db, url(1), [id], 20)
    expect(second.items.map(item => item.url)).toEqual([url(3), url(1)])
    expect(second.more).toBe(false)
    all.mockClear()
    for (const source of [url(2), url(24), url(25), url(26), sessionLink('claude', 'r27'), url(28), url(29), url(30)]) {
      expect(workTopics(db, source, [id], 0).items).toEqual([])
    }
    expect((all.mock.contexts as StatementSync[]).some(statement => statement.sourceSQL.includes('WITH page AS MATERIALIZED'))).toBe(false)
  } finally { get.mockRestore(); all.mockRestore() }

  expect(() => workTopics(db, 'invalid', [id], 0)).toThrow('Invalid related work request')
  expect(() => workTopics(db, url(1), ['invalid'], 0)).toThrow('Invalid related work request')
  expect(() => workTopics(db, url(1), [id], -1)).toThrow('Invalid related work request')
})

it('retrieves 95 of 100 sessions by product without merging unrelated defects or crossing contributions', () => {
  for (let n = 0; n < 100; n++) {
    const parts: Contribution[] = n < 95 ? [base] : []
    if (n < 4) parts[0] = { ...base, role: (['investigated','changed','verified','changed'] as const)[n]!,
      area: 'Tracker Permissions', problem: n === 3 ? 'timeout' : issue }
    if (n === 4) parts[0] = { ...base, area: 'Editor', project: audit }
    if (n === 5) parts[0] = { ...base, area: 'Home', project: audit }
    if (n === 6) parts[0] = { ...base, area: 'Editor', project: 'Spring Performance Audit' }
    if (n === 7) parts.push({ ...base, area: 'Editor' }, { ...base, area: 'Calendar', project: audit })
    const runId = add('r' + n, parts)
    if (n === 4) recordContributions(db, runId, 8, parts)
    if (n === 8) {
      recordContributions(db, runId, 4, [{ ...base, area: 'Editor' }])
      recordContributions(db, runId, 6, [{ ...base, area: 'Plan', project: audit }])
    }
  }
  expect(lookup(product)).toEqual(Array.from({ length: 95 }, (_, i) => url(i)).sort())
  expect(lookup('Tracker Permissions')).toEqual([0,1,2,3].map(url))
  expect(lookup('Tracker Permissions > inherited access bug')).toEqual([0,1,2].map(url))
  expect(lookup(audit)).toEqual([4,5,7,8].map(url))
  expect(lookup('editor / WINTER performance audit')).toEqual([url(4)])
  expect(lookup('Lighthouse → Editor → Winter Performance Audit')).toEqual([url(4)])
  expect(lookup('Lighthouse / Editor / Spring Performance Audit')).toEqual([url(6)])
  expect(lookup('Lighthouse / nonexistent')).toEqual([])
  const root = topic(url(0), product)
  const pages = Array.from({ length: 5 }, (_, n) => workTopics(db, url(0), [root], 20 * n))
  expect(pages.map(p => p.more)).toEqual([true,true,true,true,false])
  expect(pages.flatMap(p => p.items.map(row => row.url)).sort()).toEqual(lookup(product))
  const path = [root, topic(url(4), 'Editor'), topic(url(4), audit)]
  expect(workTopics(db, url(0), path, 0).items.map(i => i.url)).toEqual([url(4)])
  expect(db.prepare('SELECT count(*) AS n FROM linked_work').get()?.n).toBe(0)
})

it('keeps exact provider identities, a late ID, a correction on replacement and restart, and a separate folder', () => {
  const other = join(folder, 'other')
  mkdirSync(other)
  const part = { ...base, project: audit }
  const late = add('', [part])
  expect(lookup(product)).toEqual([])
  setNativeRef(db, late, 'r1')
  add('r1', [part], folder, 'claude')
  add('r2', [part], other)
  dismissTopic(db, url(1), topic(url(1), audit))
  setNativeRef(db, late, 'r3')
  db.close()
  db = openDb(file)
  recordContributions(db, late, 6, [part])
  expect(lookup(product)).toEqual([sessionLink('claude','r1'),url(3)])
  expect(lookup(audit)).toEqual([sessionLink('claude','r1')])
  expect(lookup(product + '/' + audit)).toEqual([sessionLink('claude','r1')])
  expect(workTopics(db,url(3),[],0).topics.map(t => t.name)).toEqual([product])
  db.prepare('UPDATE tracker_run_folders SET directory = NULL WHERE run_id = ?').run(late)
  expect(workTopics(db,url(3),[],0).topics).toEqual([])
})

it('does not propagate between projects via a shared site or a stale site source', () => {
  add('r1', [{ ...base, project: audit }])
  add('r2', [{ ...base, project: 'Pages redesign' }])
  const site = objectUrl(db,'site','https://example.test/guide')
  const sources = () => [{url:url(1), label:'Published by'}]
  expect(workTopics(db, site, [], 0, sources).topics.map(t => t.name)).toContain(audit)
  expect(workTopics(db, site, [topic(url(1),audit)], 0, sources).items.map(i => i.url)).toEqual([url(1)])
  expect(workTopics(db,site,[],0).topics).toEqual([])
})

it('counts one indexed write per distinct facet with no new rows on replay and no history reads', () => {
  const run = add('r1', [])
  const rows = [{ ...base, area: 'Editor', project: audit }]
  const count = () => db.prepare('SELECT total_changes() n').get()!.n as number
  const before = count()
  recordContributions(db,run,4,rows)
  expect(count()-before).toBe(6)
  const get = vi.spyOn(StatementSync.prototype, 'get')
  const read = vi.spyOn(StatementSync.prototype, 'all')
  try {
    recordContributions(db,run,4,rows)
    expect(get).toHaveBeenCalledTimes(2)
    expect(read).not.toHaveBeenCalled()
    expect(count()-before).toBe(6)
    expect(lookup(audit)).toEqual([url(1)])
    expect(read).toHaveBeenCalledTimes(2)
    const statements = read.mock.contexts as StatementSync[]
    const sql = statements.map(s => s.sourceSQL).join(' ')
    expect(sql).not.toMatch(/\b(events|messages|turn_history)\b/i)
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + statements[1]!.sourceSQL).all(...read.mock.calls[1]!)
    expect(plan.some(row => String(row.detail).includes('idx_work_topic'))).toBe(true)
  } finally { get.mockRestore(); read.mockRestore() }
})

it('rejects invented, executable, partial, oversized or malformed label evidence', () => {
  expect(contributions([{...base, product:'Light', area:'missing', project:'https://bad.test', problem:'0123456789'}], product)).toEqual([])
  expect(contributions([{...base,role:'execute'},null,{},42], product)).toEqual([])
  expect(contributions(Array(5).fill(base),product)).toEqual([])
  expect(contributions([base], product)).toEqual([base])
  expect(contributions([{...base, area:'C++'}], 'Lighthouse C++')).toEqual([{...base,area:'C++'}])
  expect(() => workTopics(db,url(1),['bogus'],0)).toThrow()
})

it('filters providers before the candidate limit and keeps corrections out of deeper views', () => {
  const part = { ...base, area: 'Editor' }
  add('r1', [part])
  add('r2', [part])
  for (let i = 0; i < 35; i++) add('other' + i, [part], folder, 'claude')
  expect(findWork(db, folder, product, 1, 'codex')).toEqual([{url: url(2), reason: 'Changed · Lighthouse'}])
  const editor = topic(url(1), 'Editor')
  const broad = topic(url(1), product)
  dismissTopic(db, url(1), editor)
  expect(workTopics(db, url(1), [broad], 0).topics).toEqual([])
  expect(workTopics(db, url(1), [broad, editor], 0).items).toEqual([])
  expect(topic(url(2), 'Editor')).toBe(editor)
})

it('abstains on a dropped release qualifier', () => {
  const guess = { role: 'verified', project: 'Performance Audit' }
  expect(contributions([guess], 'We ran the Winter Performance Audit.')).toEqual([])
  expect(contributions([guess], 'Spring Performance Audit')).toEqual([])
})

it('distinguishes identical effort names on different products even within one folder', () => {
  add('r1', [{ ...base, project: audit }])
  add('r2', [{ ...base, product: 'Trail Map', project: audit }])
  expect(lookup(audit)).toEqual([])
  expect(lookup(product + '/' + audit)).toEqual([url(1)])
  expect(lookup('Trail Map/' + audit)).toEqual([url(2)])
  expect(topic(url(1), audit)).not.toBe(topic(url(2), audit))
  expect(workTopics(db, url(1), [topic(url(1), audit)], 0).items.map(item => item.url)).toEqual([url(1)])
})

it('excludes hidden providers before loading a page or disclosing additional topics', () => {
  add('r1', [base])
  add('r2', [{ ...base, project: audit }], folder, 'claude')
  const id = topic(url(1), product)
  setSetting(db, HIDDEN_KEY, JSON.stringify(['claude']))
  const page = workTopics(db, url(1), [id], 0)
  expect(page.items.map(item => item.url)).toEqual([url(1)])
  expect(page.topics).toEqual([])
  expect(workTopics(db, sessionLink('claude', 'r2'), [], 0).topics).toEqual([])
})

it('canonicalizes product descriptors and rejects a tool, a dropped suffix, URL and email tokens', () => {
  expect(contributions([{ ...base, product: 'Lighthouse app' }], 'Changed the Lighthouse app.')).toEqual([base])
  for (const source of ['Use the Lighthouse app to plan a trip.', 'I used Lighthouse for planning.',
    'Email me@lighthouse.test', 'Read https://lighthouse.test']) expect(contributions([base], source)).toEqual([])
  expect(contributions([{ role: 'verified', project: 'Winter Audit' }], 'Winter Audit 2027')).toEqual([])
})

it('can navigate from a task and between workers and leads without transferring project membership', () => {
  const lead = add('r1', [{ ...base, project: audit }])
  const worker = add('r2', [])
  db.prepare("INSERT INTO delegation_workers (run_id, lead_id, seq, role) VALUES (?, ?, 1, 'execute')").run(worker, lead)
  expect(delegationRelations(db, url(1))).toEqual([{ url: url(2), label: 'Delegated to' }])
  expect(delegationRelations(db, url(2))).toEqual([{ url: url(1), label: 'Delegated by' }])
  expect(workTopics(db, url(2), [], 0).topics).toEqual([])
  expect(lookup(audit)).toEqual([url(1)])
  db.exec(`INSERT INTO todos (id, text, origin, source_provider, source_ref, created_by, created_at)
    VALUES ('followup', 'Measure again', 'session', 'codex', 'r1', 'for_you', 1)`)
  const task = objectUrl(db, 'task', 'followup')
  expect(topic(task, audit)).toBe(topic(url(1), audit))
  db.exec("UPDATE todos SET deleted_at = 1 WHERE id = 'followup'")
  expect(workTopics(db, task, [], 0).topics).toEqual([])
})

it('limits repeated activity to one indexed posting per facet and role across ten thousand turns', () => {
  const part = { ...base, project: 'Invoice export' }
  const run = add('r1', [part])
  transaction(db, () => {
    for (let n = 3; n <= 10000; n++) recordContributions(db, run, n, [part])
    recordContributions(db, run, 10001, [{ ...part, role: 'verified' }])
    recordContributions(db, run, 9, [part])
  })
  expect(db.prepare('SELECT count(*) AS n, min(seq) AS oldest FROM work_evidence').get()).toEqual({ n: 4, oldest: 10000 })
  expect(findWork(db, folder, part.project, 1)).toEqual([{ url: url(1), reason: 'Verified · Invoice export' }])
})

it('resolves ambiguity only inside the eligible provider and preserves dotted release qualifiers', () => {
  add('r1', [{ ...base, area: 'Editor' }])
  add('r2', [{ ...base, area: 'Editor', product: 'Field Notes' }], folder, 'claude')
  expect(findWork(db, folder, 'Editor', 1, 'codex').map(r => r.url)).toEqual([url(1)])
  for (const version of ['1.0', '2.0', 'v1.2.3']) {
    const guess = { role: 'changed', project: 'Performance Audit' }
    expect(contributions([guess], 'Performance Audit ' + version)).toEqual([])
    expect(contributions([guess], version + ' Performance Audit')).toEqual([])
  }
})

const triage = { product, area: 'Tracker Permissions', role: 'investigated' } as const
const verify = { ...triage, role: 'verified', problem: issue } as const
const report = 'I reproduced the lost approval on reconnect. The launch context is missing.'
const verified = 'I reran the regression. The launch check now keeps the permission across restarts.'
function note(n: number, part: Contribution, text: string, provider: 'codex' | 'claude' = 'codex', root = folder) {
  const run = add('r' + n, [], root, provider)
  recordContributions(db, run, 3, [part], continuity(part, text))
  return run
}

it('finds a differently worded investigation from the verified symptom without transferring membership', () => {
  note(1, triage, report)
  note(2, { ...verify, role: 'changed' }, 'I repaired the launch check and added a regression test.')
  note(3, verify, verified)
  note(4, { ...triage, problem: 'unresponsive dialog' }, 'A permission dialog stalls on reconnect.')
  note(5, triage, 'I lost the selection on reconnect.')
  note(6, { ...triage, project: audit }, report)
  note(7, { ...triage, area: 'Account' }, report)
  note(8, { ...triage, product: 'Second app' }, report)
  const elsewhere = join(folder, 'elsewhere')
  mkdirSync(elsewhere)
  note(9, triage, report, 'codex', elsewhere)
  note(10, triage, 'Approvals unexpectedly retained after revocation on restart.')
  expect(lookup(issue)).toEqual([url(1), url(2), url(3)])
  expect(lookup(product + '/Tracker Permissions/' + issue)).toEqual([url(1), url(2), url(3)])
  expect(lookup(audit + '/' + issue)).toEqual([])
  expect(findWork(db, folder, issue, 3, 'codex').at(-1)).toEqual({
    url: url(1), reason: 'Possible match · similar behavior · investigated',
  })
  const id = topic(url(3), issue)
  expect(topic(url(1), issue)).toBe(id)
  expect(workTopics(db, url(1), [id], 0).items.map(i => i.url).sort()).toEqual([url(1), url(2), url(3)])
  expect(db.prepare('SELECT count(*) AS n FROM work_evidence WHERE topic = ?').get(id)?.n).toBe(2)
  dismissTopic(db, url(1), id)
  db.close()
  db = openDb(file)
  expect(lookup(issue)).toEqual([url(2), url(3)])
  expect(workTopics(db, url(1), [], 0).topics.some(t => t.id === id)).toBe(false)
})

it('treats source visibility, stale evidence, competing diagnoses and direct corrections as hard limits', () => {
  const run = note(1, triage, report)
  note(2, verify, verified, 'claude')
  expect(findWork(db, folder, issue, 5, 'claude').map(item => item.url)).toEqual([sessionLink('claude','r2')])
  const id = topic(url(1), issue)
  setSetting(db, HIDDEN_KEY, '["claude"]')
  expect(workTopics(db, url(1), [], 0).topics.some(t => t.id === id)).toBe(false)
  setSetting(db, HIDDEN_KEY, '[]')
  note(3, { ...verify, problem: 'different bug' }, verified)
  expect(lookup(issue)).not.toContain(url(1))
  dismissTopic(db, url(3), topic(url(3), 'different bug'))
  expect(lookup(issue)).toContain(url(1))
  recordContributions(db, run, 4, [triage])
  expect(lookup(issue)).not.toContain(url(1))
})

it('only uses a single live task or a cached ticket with matching workspace and stable identity', () => {
  db.exec("INSERT INTO todos (id, text, origin, created_by, created_at) VALUES ('retry', 'Retry', 'manual', 'chad', 1)")
  const task = 'Follow up on orbit://task/retry'
  note(1, triage, task)
  note(2, verify, task)
  expect(findWork(db, folder, issue, 4).at(-1)?.reason).toContain('same task')
  db.exec("UPDATE todos SET deleted_at = 10 WHERE id = 'retry'")
  expect(lookup(issue)).toEqual([url(2)])
  const link = 'https://linear.app/example/issue/DEMO-123'
  db.prepare('INSERT INTO linear_tickets(id, uuid, title, url) VALUES (?, ?, ?, ?)')
    .run('DEMO-123', '11111111-2222-4333-8444-555555555555', 'Example', link)
  note(3, triage, link + '/summary')
  note(4, verify, link)
  note(5, triage, link.replace('example', 'different'))
  note(6, triage, 'DEMO-123')
  note(7, triage, link + ' and DEMO-124')
  expect(lookup(issue)).toEqual([url(2),url(3),url(4)])
  expect(findWork(db, folder, issue, 4).at(-1)?.reason).toContain('same issue')
})

it('uses indexed evidence, abstains on overflow and does not scan transcripts or link through a third session', () => {
  note(1, triage, report)
  note(2, verify, verified)
  const read = vi.spyOn(StatementSync.prototype, 'all')
  try {
    expect(lookup(issue)).toHaveLength(2)
    expect(read).toHaveBeenCalledTimes(3)
    const sql = (read.mock.contexts[2] as StatementSync).sourceSQL
    expect(sql).not.toMatch(/\b(events|messages|turn_history)\b/)
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...read.mock.calls[2]!)
    for (const index of ['idx_clue_problem', 'idx_work_clue']) {
      expect(plan.some(row => String(row.detail).includes(index))).toBe(true)
    }
  } finally { read.mockRestore() }
  for (let i = 3; i <= 66; i++) note(i, triage, report)
  expect(lookup(issue)).toEqual([url(2)])
})

it('abstains on context links and retires a superseded diagnosis without losing direct facts', () => {
  expect(continuity(triage, 'See orbit://task/rollout for context')).toBeUndefined()
  expect(continuity(triage, 'I fixed this. Also see orbit://task/rollout.')).toBeUndefined()
  expect(continuity(triage, 'Unrelated issue https://linear.app/example/issue/DEMO-123')).toBeUndefined()
  const area = 'Approvals'
  const lead = note(1, { ...triage, area }, 'Lost approvals on reconnect.')
  note(2, { ...verify, area }, 'Approvals are kept across restarts.')
  expect(lookup(issue)).toEqual([url(1),url(2)])
  recordContributions(db, lead, 5, [{ ...triage, area, problem: 'Blocked launch' }])
  expect(lookup(issue)).toEqual([url(2)])
  expect(lookup('Blocked launch')).toEqual([url(1)])
})

it('does not lose a narrow match on another turn when one group overflows', () => {
  const lead = note(1, triage, report)
  const part = { ...triage, area: 'Inbox' }
  const text = 'Duplicate notifications on refresh.'
  recordContributions(db, lead, 6, [part], continuity(part, text))
  note(2, { ...verify, area: 'Inbox', problem: 'Double alerts' }, 'Alerts appeared twice on reload.')
  for (let n = 3; n <= 68; n++) note(n, verify, verified)
  expect(workTopics(db,url(1),[],0).topics.filter(t => t.kind === 'problem').map(t => t.name)).toEqual(['Double alerts'])
})

it('retains two independent investigations even with the same area posting and one crowded clue', () => {
  const lead = note(1, triage, report)
  note(2, verify, verified)
  const alerts = 'Duplicate notifications on refresh.'
  recordContributions(db, lead, 6, [triage], continuity(triage, alerts))
  const doubled = { ...verify, problem: 'Double alerts' }
  note(3, doubled, 'Alerts appeared twice on reload.')
  const names = () => workTopics(db, url(1), [], 0).topics.filter(t => t.kind === 'problem').map(t => t.name).sort()
  expect(names()).toEqual(['Double alerts',issue])
  for (let n = 4; n <= 68; n++) note(n, doubled, 'Alerts appeared twice on reload.')
  expect(names()).toEqual([issue])
  expect(lookup(issue)).toEqual([url(1),url(2)])
})
