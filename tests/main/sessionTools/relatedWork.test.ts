// @vitest-environment node
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StatementSync, type DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HIDDEN_KEY } from '../../../src/shared/agents'
import { sessionRefKey } from '../../../src/shared/board'
import { sessionLink } from '../../../src/shared/orbitLinks'
import { macOSBlocks } from '../../../src/main/folderGrant'
import { directoryIdentity } from '../../../src/main/paths'
import { bindSessionTools } from '../../../src/main/sessionTools/bind'
import { answerMcp, FIND_RELATED_WORK_TOOL, NOT_LIVE, type SessionToolHandlers } from '../../../src/main/sessionTools/mcp'
import { TurnWaits } from '../../../src/main/sessionTools/waits'
import { openDb } from '../../../src/main/store/db'
import { markDismissed, markFiled, upsertExternalSession } from '../../../src/main/store/external'
import { createRun, type NewRun } from '../../../src/main/store/runs'
import { setSetting } from '../../../src/main/store/settings'
import { findWork } from '../../../src/main/store/workTopics'

vi.mock('../../../src/main/store/workTopics', () => ({ findWork: vi.fn() }))

const lookup = vi.mocked(findWork)
const supervisor = { startRun: vi.fn(), continueRun: vi.fn(), readHistory: vi.fn(), connectorSnapshot: vi.fn(), agentLive: vi.fn(() => true) }
const providerShown = vi.fn(() => true)
let db: DatabaseSync
let root: string
let folder: string
let waits: TurnWaits
let tools: SessionToolHandlers
let caller: string

function session(nativeRef: string, over: Partial<NewRun> = {}, verified = true) {
  const run = createRun(db, {
    provider: 'codex', folder, nativeRef, model: 'fixture-model', effort: null, status: 'idle',
    instruction: 'Fixture instructions', permissionProfile: 'auto', ...over,
  })
  if (verified) {
    db.prepare('INSERT INTO tracker_run_folders (run_id, directory) VALUES (?, ?)').run(run.id, directoryIdentity(run.folder))
  }
  return run
}

function outside(nativeRef: string) {
  return upsertExternalSession(db, {
    provider: 'codex', nativeRef, folder, title: 'Fixture outside session', firstMessage: '', lastActivityAt: Date.now(), startedIn: 'codex_app',
  })
}

function hit(ref: string, reason = 'Matched invoice export') {
  return { url: sessionLink('codex', ref), reason }
}

async function search(args: Record<string, unknown> = { query: 'invoice export' }, runId = caller) {
  const reply = await answerMcp(runId, {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: FIND_RELATED_WORK_TOOL, arguments: args },
  }, tools, 'test') as { result: { content: { text: string }[]; isError?: true } }
  const text = reply.result.content[0]!.text
  if (reply.result.isError) throw new Error(text)
  return JSON.parse(text)
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-related-work-')))
  folder = join(root, 'work')
  mkdirSync(folder)
  db = openDb(':memory:')
  waits = new TurnWaits(db, () => false)
  lookup.mockReset().mockReturnValue([])
  supervisor.agentLive.mockReset().mockReturnValue(true)
  supervisor.readHistory.mockClear()
  providerShown.mockReset().mockReturnValue(true)
  caller = session('caller').id
  bindSessionTools({ db, home: root, supervisor, providerShown, sources: [], folderChecks: macOSBlocks(async () => {}) }, {
    ready: Promise.resolve(), server: { bind: bound => { tools = bound } }, waits, readUsage: vi.fn(), supervisor,
    saveAgent: vi.fn(), listDrafts: vi.fn(), conversation: { call: vi.fn() }, confirmProjectApproval: vi.fn(),
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  waits.close()
  db.close()
  rmSync(root, { recursive: true, force: true })
})

it('filters candidates before limiting the response using only keyed scope reads', async () => {
  const elsewhere = join(root, 'extra')
  const below = join(folder, 'nested')
  mkdirSync(elsewhere)
  mkdirSync(below)
  db.prepare('UPDATE runs SET extra_folders = ? WHERE id = ?').run(JSON.stringify([elsewhere]), caller)
  session('extra', { folder: elsewhere, parentRef: sessionRefKey('codex', 'caller') })
  session('nested', { folder: below })
  session('unverified', {}, false)
  const stale = session('stale-identity')
  db.prepare('UPDATE tracker_run_folders SET directory = ? WHERE run_id = ?').run(directoryIdentity(elsewhere), stale.id)
  session('cross-provider', { provider: 'claude' })
  session('valid', { status: 'completed' })
  session('also-valid', { status: 'completed' })
  outside('outside-only')
  session('dismissed')
  markDismissed(db, outside('dismissed').id)
  markFiled(db, outside('old-run').id, session('old-run').id)
  session('old-run')
  lookup.mockReturnValue([
    hit('caller'), hit('extra'), hit('nested'), hit('unverified'), hit('stale-identity'),
    hit('outside-only'), hit('dismissed'), hit('old-run'), hit('missing'),
    { url: sessionLink('claude', 'cross-provider'), reason: 'Private cross-provider candidate' },
    { url: 'orbit://task/example-task', reason: 'Non-session candidate' },
    hit('valid', 'Matched\ninvoice export'), hit('also-valid'),
  ])
  const all = vi.spyOn(StatementSync.prototype, 'all')
  const iterate = vi.spyOn(StatementSync.prototype, 'iterate')
  const write = vi.spyOn(StatementSync.prototype, 'run')
  expect(await search({ query: 'invoice export', limit: 1 })).toEqual([hit('valid')])
  expect(lookup).toHaveBeenCalledExactlyOnceWith(db, folder, 'invoice export', 30, 'codex')
  expect(all).not.toHaveBeenCalled()
  expect(iterate).not.toHaveBeenCalled()
  expect(write).not.toHaveBeenCalled()
  expect(supervisor.readHistory).not.toHaveBeenCalled()
})

it('gives no candidate to an unknown, superseded, inactive or newly detached caller', async () => {
  await expect(search(undefined, 'unknown')).rejects.toThrow('requires a current Orbit session')
  supervisor.agentLive.mockReturnValueOnce(false)
  await expect(search()).rejects.toThrow(NOT_LIVE)
  supervisor.agentLive.mockReturnValueOnce(true).mockReturnValueOnce(false)
  await expect(search()).rejects.toThrow(NOT_LIVE)
  session('caller')
  await expect(search()).rejects.toThrow('requires a current Orbit session')
  expect(lookup).not.toHaveBeenCalled()
})

it('refuses delegated workers and side sessions started outside their inherited folder reach', async () => {
  const child = { parentRef: sessionRefKey('codex', 'caller') }
  const worker = session('worker', child)
  db.prepare("INSERT INTO delegation_workers (run_id, lead_id, seq, role) VALUES (?, ?, 1, 'execute')").run(worker.id, caller)
  await expect(search(undefined, worker.id)).rejects.toThrow('Delegated workers cannot search for related work')
  const elsewhere = join(root, 'away')
  mkdirSync(elsewhere)
  const away = session('away', { ...child, folder: elsewhere })
  await expect(search(undefined, away.id)).rejects.toThrow('launch folder is unavailable')
  expect(lookup).not.toHaveBeenCalled()
  const nearby = session('nearby', child)
  lookup.mockReturnValue([hit('caller')])
  expect(await search(undefined, nearby.id)).toEqual([hit('caller')])
})

it('refuses a hidden provider and a launch folder replaced at the same path', async () => {
  providerShown.mockReturnValue(false)
  await expect(search()).rejects.toThrow('requires a current Orbit session')
  providerShown.mockReturnValue(true)
  setSetting(db, HIDDEN_KEY, '["codex"]')
  await expect(search()).rejects.toThrow('requires a current Orbit session')
  setSetting(db, HIDDEN_KEY, '[]')
  renameSync(folder, join(root, 'original'))
  mkdirSync(folder)
  await expect(search()).rejects.toThrow('launch folder is unavailable')
  expect(lookup).not.toHaveBeenCalled()
})
