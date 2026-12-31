import { afterEach, describe, expect, it, vi } from 'vitest'
import { CodexAdapter } from '../../../src/main/providers/codex/adapter'
import { supportsPersistentLockdown } from '../../../src/main/providers/codex/lockdown'
import type { RunConfig } from '../../../src/main/providers/types'
import { useTempOrbitHome } from '../../processes'
import { msg } from '../helpers'
import { FakeAppServer, loadFixture, noSkills } from './fakeAppServer'

useTempOrbitHome()

const config: RunConfig = {
  runId: 'restricted-a',
  folder: '/tmp/orbit-synthetic-project',
  model: 'gpt-6.2-sol',
  permissionProfile: 'full',
  tools: 'none',
  sessionTools: true,
  chrome: true,
}

const effectiveLockdown = { approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false }, reasoningEffort: 'high' }
const allAdapters: CodexAdapter[] = []

function setup() {
  const server = new FakeAppServer(loadFixture('simple'))
  const injectSkills = vi.fn(noSkills)
  const adapter = new CodexAdapter({
    injectSkills, binPath: '/fake/codex', env: {},
    spawn: () => server, storedItemIds: () => [], lastUserTurn: () => ({
      lastUserText: 'Explain duplicate rows.', lastUserAt: new Date().toISOString(),
    }),
  })
  allAdapters.push(adapter)
  server.handlers.set('initialize', () => ({ userAgent: 'orbit/0.180.0-alpha.5.1 (Mac OS 27; arm64)' }))
  server.handlers.set('config/read', () => ({ config: { mcp_servers: { orbit: {}, project_fixture: {} } } }))
  let id = 0
  server.handlers.set('thread/start', () => ({ ...effectiveLockdown, thread: { id: `thread-${++id}`, ephemeral: false } }))
  server.handlers.set('thread/resume', p => ({ ...effectiveLockdown, thread: { id: p.threadId, ephemeral: false } }))
  server.handlers.set('turn/start', p => ({ turn: { id: `turn-${p.threadId}` } }))
  server.handlers.set('thread/unsubscribe', () => ({ status: 'unsubscribed' }))
  return { server, adapter, injectSkills }
}

afterEach(async () => {
  await Promise.all(allAdapters.splice(0).map(adapter => adapter.dispose()))
})

function expectLockdown(params: unknown) {
  expect(params).toMatchObject({
    approvalPolicy: 'never', sandbox: 'read-only',
    config: {
      agents: { enabled: false },
      features: {
        apps: false, plugins: false, shell_tool: false, unified_exec: false, multi_agent: false,
        multi_agent_v2: { enabled: false, max_concurrent_threads_per_session: 1 },
      },
      mcp_servers: { orbit: { enabled: false }, project_fixture: { enabled: false } },
      tools: { experimental_request_user_input: { enabled: false }, update_plan: { enabled: false } },
    },
  })
}

describe('persistent Codex lockdown', () => {
  it('starts two separate text-only threads and reapplies the policy on resume and reattach', async () => {
    const first = setup()
    const prompt = { ...msg('Explain duplicate rows.'), mentions: ['local-skill'] }
    const a = await first.adapter.start(config, prompt)
    const b = await first.adapter.start({ ...config, runId: 'restricted-b' }, msg('Explain missing labels.'))
    expect(a.nativeRef).not.toBe(b.nativeRef)

    const requests = first.server.received.length
    await expect(first.adapter.connectorSnapshot(config.runId)).resolves.toBeUndefined()
    expect(first.server.received).toHaveLength(requests)
    const starts = first.server.sent('thread/start')
    expect(starts).toHaveLength(2)
    for (const start of starts) {
      expectLockdown(start.params)
      expect(start.params).toMatchObject({ cwd: config.folder, ephemeral: false, environments: [] })
    }
    expect(first.server.sent('config/read').map(call => call.params)).toEqual([{ cwd: config.folder }, { cwd: config.folder }])
    expect(first.server.sent('mcpServerStatus/list')).toEqual([])
    expect(first.server.sent('skills/list')).toEqual([])
    expect(first.injectSkills).not.toHaveBeenCalled()

    const resumed = setup()
    await resumed.adapter.resume({ ...config, nativeRef: a.nativeRef })
    const delegation = vi.fn(() => msg('Delegated prompt.'))
    await resumed.adapter.send(config.runId, prompt, undefined, delegation)
    expect(delegation).not.toHaveBeenCalled()
    expect(resumed.server.sent('turn/start')[0]?.params).toMatchObject({
      environments: [],
      input: [{ type: 'text', text: prompt.text, text_elements: [] }],
    })
    expectLockdown(resumed.server.sent('thread/resume')[0]?.params)

    const reattached = setup()
    await reattached.adapter.reattach({ ...config, nativeRef: b.nativeRef })
    expectLockdown(reattached.server.sent('thread/resume')[0]?.params)
  })

  it('withholds turns when MCP configuration or read-only containment cannot be confirmed', async () => {
    const missingConfig = setup()
    missingConfig.server.handlers.set('config/read', () => ({ config: {} }))
    await expect(missingConfig.adapter.start(config, msg('Explain the sample.'))).rejects.toThrow('effective MCP configuration')
    expect(missingConfig.server.sent('thread/start')).toEqual([])
    expect(missingConfig.server.sent('mcpServerStatus/list')).toEqual([])

    const wider = setup()
    wider.server.handlers.set('thread/resume', () => ({
      ...effectiveLockdown, thread: { id: 'existing-thread', ephemeral: false },
      sandbox: { type: 'readOnly', networkAccess: true },
    }))
    await expect(wider.adapter.resume({ ...config, nativeRef: 'existing-thread' })).rejects.toThrow('network-disabled read-only')
    expect(wider.server.sent('turn/start')).toEqual([])
    expect(wider.adapter.runsAgent(config.runId)).toBe(false)
  })

  it('refuses an older native server before creating a persistent restricted thread', async () => {
    const old = setup()
    old.server.handlers.set('initialize', () => ({ userAgent: 'orbit/0.171.0-alpha.13.2 (Mac OS 27; arm64)' }))
    await expect(old.adapter.start(config, msg('Explain the sample.'))).rejects.toThrow('persistent collaboration controls')
    expect(old.server.sent('thread/start')).toEqual([])
    expect(old.server.sent('mcpServerStatus/list')).toEqual([])
  })

  it('recognizes the native builds with documented collaboration opt-out', () => {
    expect(supportsPersistentLockdown('orbit/0.180.0-alpha.5.1 (Mac OS 27; arm64)')).toBe(true)
    expect(supportsPersistentLockdown('orbit/0.172.0 (Mac OS 27; arm64)')).toBe(true)
    expect(supportsPersistentLockdown('orbit/0.171.0-alpha.13.2 (Mac OS 27; arm64)')).toBe(false)
    expect(supportsPersistentLockdown(undefined)).toBe(false)
  })
})
