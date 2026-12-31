// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StatementSync, type DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { macOSBlocks } from '../../src/main/folderGrant'
import { claudeConfigRefusal, keptClaudeArgs } from '../../src/main/keeper/keeper'
import { newKeeperGen } from '../../src/main/keeper/protocol'
import { keptChildOf } from '../../src/main/providers/claude/args'
import { FakeAdapter } from '../../src/main/providers/fake'
import { StoppedBeforeSendError, type RunConfig } from '../../src/main/providers/types'
import { runOpenWays } from '../../src/main/outside/file'
import { claudeHandoffRefusal, sessionThread, replyToSession, setSessionExtraFolders, startSession, type SessionsDeps } from '../../src/main/sessions'
import { openDb } from '../../src/main/store/db'
import { getRun } from '../../src/main/store/runs'
import { getSetting } from '../../src/main/store/settings'
import { RunSupervisor } from '../../src/main/supervisor'
import { capabilityRunKey } from '../../src/main/sessionTools/capabilityUpdates'
import { sessionToolsFor } from '../../src/main/sessionTools/launch'
import { delegationRunKey } from '../../src/shared/delegation'
import { DEFAULT_MODEL } from '../../src/shared/models'
import type { Provider } from '../../src/shared/types'
import { msg } from './helpers'

let root: string
let databasePath: string
let db: DatabaseSync
let adapters: ReturnType<typeof fakeAdapters>
let supervisor: RunSupervisor
let deps: SessionsDeps

function fakeAdapters() {
  return {
    claude: new FakeAdapter('claude'),
    codex: new FakeAdapter('codex'),
    gemini: new FakeAdapter('gemini'),
    copilot: new FakeAdapter('copilot'),
    dot: new FakeAdapter('dot'),
  }
}

function boot(): void {
  db = openDb(databasePath)
  adapters = fakeAdapters()
  supervisor = new RunSupervisor(db, adapters, vi.fn(), {}, {
    sessionTools: () => true,
    chrome: () => true,
  })
  deps = { db, supervisor, sources: [], home: root, folderChecks: macOSBlocks(async () => {}) }
}

function shutdown(): void {
  supervisor.closeForQuit()
  db.close()
}

function input(provider: Provider) {
  return {
    provider, model: DEFAULT_MODEL[provider].model, fast: false, effort: null,
    folder: root, permissionProfile: 'full', text: 'Summarize this synthetic example.', images: [],
  }
}

function restricted(provider: Provider, extra = {}) {
  return startSession(deps, { ...input(provider), ...extra }, undefined, undefined, undefined, undefined, undefined, undefined, 'none')
}

function expectRestrictedConfig(config: RunConfig) {
  expect(config).toMatchObject({ tools: 'none', chrome: false })
  expect(config).not.toHaveProperty('sessionTools')
  expect(config).not.toHaveProperty('extraFolders')
  expect(config).not.toHaveProperty('endsWithOrbit')
  expect(config).not.toHaveProperty('forkFrom')
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'orbit-restricted-execution-'))
  databasePath = join(root, 'orbit.db')
  vi.stubEnv('ORBIT_HOME', join(root, 'data'))
  boot()
})

afterEach(() => {
  shutdown()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

describe('persistent restricted execution', () => {
  it('honors only the main-process argument and suppresses delegation and session MCP authority', async () => {
    const requested = input('claude')
    const ordinary = await startSession(deps, { ...requested, tools: 'none' })
    expect(getRun(db, ordinary.id)).not.toHaveProperty('tools')
    expect(adapters.claude.callsOf('start')[0]?.cfg).toMatchObject({ sessionTools: true, chrome: true })
    expect(supervisor.agentLive(ordinary.id)).toBe(true)

    const typed = vi.fn()
    const run = await startSession(deps, { ...requested, delegation: 'balanced' }, typed,
      undefined, undefined, undefined, undefined, undefined, 'none')
    expect(typed).not.toHaveBeenCalled()
    expect(getRun(db, run.id)).toMatchObject({ tools: 'none' })
    const start = adapters.claude.callsOf('start')[1]!
    expectRestrictedConfig(start.cfg)
    expect(start.firstMessage).toBe(requested.text)
    expect(supervisor.agentLive(run.id)).toBe(false)
    expect(getSetting(db, delegationRunKey(run.id))).toBeNull()

    adapters.claude.emit(run.id, { type: 'turn.completed' })
    await supervisor.continueRun(run.id, msg('A plain follow-up.'))
    expectRestrictedConfig(adapters.claude.callsOf('resume')[0]!.cfg)
    expect(adapters.claude.callsOf('send')[0]?.text).toBe('A plain follow-up.')
    expect(getSetting(db, capabilityRunKey(run.id))).toBeNull()
  })

  it.each(['codex', 'gemini'] as const)('keeps a %s session restricted after reopening SQLite and resuming in a fresh adapter', async provider => {
    const run = await restricted(provider)
    expectRestrictedConfig(adapters[provider].callsOf('start')[0]!.cfg)
    adapters[provider].emit(run.id, { type: 'turn.completed' })
    shutdown()
    boot()

    const ref = { type: 'run', id: run.id } as const
    expect(await replyToSession(deps, ref, msg('Follow-up after restart.'))).toEqual(ref)
    const resume = adapters[provider].callsOf('resume')[0]!
    expect(resume.cfg.nativeRef).toBe(run.nativeRef)
    expectRestrictedConfig(resume.cfg)
    expect(adapters[provider].callsOf('send')[0]?.text).toBe('Follow-up after restart.')
    expect(supervisor.agentLive(run.id)).toBe(false)
  })

  it('reuses the Claude keeper configuration on restart and keeps tool flags on kept starts and resumes', async () => {
    const run = await restricted('claude')
    const start = adapters.claude.callsOf('start')[0]!.cfg
    shutdown()
    boot()

    const reattach = vi.fn(async (_cfg: RunConfig & { nativeRef: string }) => 'attached' as const)
    adapters.claude.reattach = reattach
    await supervisor.reconcileAfterRestart()
    const recovered = reattach.mock.calls[0]![0]
    expect(recovered.nativeRef).toBe(run.nativeRef)
    expectRestrictedConfig(recovered)

    const bin = join(root, 'claude')
    writeFileSync(bin, '', { mode: 0o700 })
    for (const [resume, config] of [[false, start], [true, recovered]] as const) {
      const child = keptChildOf(config, { resume })
      const keeper = {
        runId: run.id, sessionId: randomUUID(), gen: newKeeperGen(), title: 'Synthetic summary',
        cwd: root, bin, child, jobsCheckMs: 4_000,
      }
      expect(child).toMatchObject({ tools: 'none', resume })
      const transported = JSON.parse(JSON.stringify(keeper)) as typeof keeper
      // Exercise the embedded builder with the same typed fields passed over the keeper's stdin.
      expect(claudeConfigRefusal(transported)).toBeNull()
      const args = keptClaudeArgs(transported)
      expect(args.slice(args.indexOf('--tools'), args.indexOf('--tools') + 2)).toEqual(['--tools', ''])
      expect(args).toContain(resume ? '--resume' : '--session-id')
      for (const flag of ['--safe-mode', '--strict-mcp-config', '--no-chrome']) expect(args).toContain(flag)
      for (const flag of ['--mcp-config', '--add-dir', '--chrome']) expect(args).not.toContain(flag)
      expect(sessionToolsFor({ ...config, sessionTools: true }, 'claude')).toBeNull()
    }
  })

  it('keeps the policy when Send again needs a fresh native session', async () => {
    adapters.claude.startError = new StoppedBeforeSendError()
    const run = await restricted('claude')
    expect(run).toMatchObject({ nativeRef: null, status: 'interrupted' })
    adapters.claude.startError = undefined

    expect(await supervisor.resolveDelivery(run.id, 'resend')).toEqual({ ok: true })
    expect(adapters.claude.callsOf('start')).toHaveLength(2)
    const retry = adapters.claude.callsOf('start')[1]!
    expectRestrictedConfig(retry.cfg)
    expect(retry.firstMessage).toBe(input('claude').text)
    expect(supervisor.agentLive(run.id)).toBe(false)
  })

  it('checks MCP authority with one indexed lookup per live caller', async () => {
    const restrictedRun = await restricted('claude')
    const ordinaryRun = await startSession(deps, input('claude'))
    const read = vi.spyOn(StatementSync.prototype, 'get')
    try {
      expect(supervisor.agentLive('inactive')).toBe(false)
      expect(supervisor.agentLive(restrictedRun.id)).toBe(false)
      expect(supervisor.agentLive(ordinaryRun.id)).toBe(true)
      expect(read.mock.calls).toEqual([[restrictedRun.id], [ordinaryRun.id]])
    } finally {
      read.mockRestore()
    }
  })

  it.each(['copilot', 'dot'] as const)('refuses unsupported %s execution before creating a run', async provider => {
    await expect(restricted(provider)).rejects.toThrow('Tool-free sessions are unavailable')
    await expect(supervisor.startRun(provider, msg('Synthetic request'), { folder: root, tools: 'none' }))
      .rejects.toThrow('Tool-free sessions are unavailable')
    expect(db.prepare('SELECT id FROM runs').all()).toEqual([])
    expect(adapters[provider].calls).toEqual([])
  })

  it.each(['claude', 'codex', 'gemini'] as const)('offers no external resume for restricted %s sessions', async provider => {
    const {id} = await restricted(provider)
    const run = getRun(db, id)!
    const open = vi.fn(() => ({url:'https://example.invalid', resume:'resume'}))
    expect(run.nativeRef).toBeTruthy()
    expect(runOpenWays([{provider, open}], run)).toEqual({url:null, resume:null})
    expect(open).not.toHaveBeenCalled()
    deps.codexResume = vi.fn(async () => 'resume')
    const thread = await sessionThread(deps, {type:'run', id}, {probe:false})
    expect(thread.resumeCommand).toBeNull()
    expect(deps.codexResume).not.toHaveBeenCalled()
  })

  it('refuses escape paths and stops a restricted run without a tool-bearing loop cancellation', async () => {
    const run = await restricted('claude')
    const ref = { type: 'run', id: run.id } as const
    await expect(setSessionExtraFolders(deps, ref, [])).rejects.toThrow('Tool-free sessions cannot use extra folders')
    await expect(supervisor.openTerminal(run.id)).rejects.toThrow('Tool-free sessions must stay in Orbit')
    expect(claudeHandoffRefusal(run, null)).toBe('Tool-free sessions must stay in Orbit.')
    await expect(supervisor.continueRun(run.id, msg('/mcp'))).rejects.toThrow('Tool-free sessions cannot run commands')
    await expect(replyToSession(deps, ref, msg('A detached reply.'), true)).rejects.toThrow('held')
    expect(adapters.claude.callsOf('send')).toEqual([])
    await supervisor.interrupt(run.id)
    expect(adapters.claude.callsOf('stop')).toEqual([{ method: 'stop', runId: run.id }])
    expect(adapters.claude.callsOf('interrupt')).toEqual([])
    expect(getRun(db, run.id)?.status).toBe('interrupted')
  })

  it('leaves migrated runs on the default policy', async () => {
    const run = await startSession(deps, input('claude'))
    adapters.claude.emit(run.id, { type: 'turn.completed' })
    db.exec('ALTER TABLE runs DROP COLUMN tools')
    shutdown()
    boot()
    expect(getRun(db, run.id)).not.toHaveProperty('tools')
    await supervisor.continueRun(run.id, msg('A follow-up to a legacy run.'))
    expect(adapters.claude.callsOf('resume')[0]?.cfg).toMatchObject({ sessionTools: true, chrome: true })
    expect(supervisor.agentLive(run.id)).toBe(true)
  })
})
