import { mkdtemp, realpath, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { deferred } from '../deferred'
import { CLI_CHECK_INTERVAL } from '../../src/shared/agents'
import type { CliProvider } from '../../src/shared/types'
import { executableKey, matchesCli } from '../../src/main/install/agents'
import { claudeChannel, createCliUpdates, releaseVersion, versionReader } from '../../src/main/install/cliUpdates'

const url = 'https://downloads.claude.ai/claude-code-releases/latest'
const native = { cli: { file: '/fixture/claude', identity: 'test' }, installed: '2.1.350', action: 'native' as const, url }

describe('native provider updates', () => {
  it('shares checks, caches feeds, revalidates an external update and skips hidden providers', async () => {
    let active: CliProvider[] = []
    let now = 0
    const read = vi.fn(async () => '2.1.358')
    const local = vi.fn(async () => ({ ...native }))
    const service = createCliUpdates(() => active, local, read, () => now)
    expect(await service.list()).toEqual([])
    expect(local).not.toHaveBeenCalled()
    active = ['claude']
    const [first, second] = await Promise.all([service.list(), service.list()])
    expect(first).toEqual([{ provider: 'claude', installed: '2.1.350', available: '2.1.358', action: 'native' }])
    expect(second).toEqual(first)
    expect(local).toHaveBeenCalledTimes(1)
    expect(await service.confirm('claude', '2.1.350', '2.1.358')).toEqual({ action: 'native', cli: native.cli })
    expect(await service.verify('claude', '2.1.358')).toBe(false)
    local.mockResolvedValue({ ...native, installed: '2.1.358' })
    expect(await service.confirm('claude', '2.1.350', '2.1.358')).toBeUndefined()
    expect(await service.list()).toEqual([])
    expect(await service.verify('claude', '2.1.358')).toBe(true)
    expect(read).toHaveBeenCalledTimes(1)
    now += CLI_CHECK_INTERVAL
    await service.list()
    expect(read).toHaveBeenCalledTimes(2)
    active = []
    local.mockClear()
    expect(await service.confirm('claude', '2.1.350', '2.1.358')).toBeUndefined()
    expect(local).not.toHaveBeenCalled()
  })

  it('discards pending offers for a replaced CLI and lets a fresh check run after verification', async () => {
    const feed = deferred<string>()
    const started = deferred()
    const local = vi.fn(async () => ({ ...native }))
    const service = createCliUpdates(() => ['claude'], local, () => {
      started.resolve()
      return feed.promise
    })
    const before = service.list()
    await started.promise
    local.mockResolvedValue({ ...native, installed: '2.1.358' })
    expect(await service.verify('claude', '2.1.358')).toBe(true)
    const after = service.list()
    feed.resolve('2.1.358')
    expect(await Promise.all([before, after])).toEqual([[], []])
    expect(local).toHaveBeenCalledTimes(3)
  })

  it('omits a completed offer while a slower provider holds the list open', async () => {
    const other = deferred<string>()
    const enabled: CliProvider[] = ['claude']
    const service = createCliUpdates(() => enabled,
      async (p, verifying) => ({ ...native, url: p === 'claude' ? url : 'gemini', installed: verifying ? '2.1.358' : native.installed }),
      async feed => feed === url ? '2.1.358' : other.promise)
    const fast = service.list()
    enabled.push('gemini')
    const both = service.list()
    expect(await fast).toHaveLength(1)
    expect(await service.verify('claude', '2.1.358')).toBe(true)
    other.resolve('{"version":"2.1.358"}')
    expect(await both).toEqual([expect.objectContaining({ provider: 'gemini' })])
  })

  it('carries Stop through both confirmation reads and prevents a cancelled launch', async () => {
    const stop = new AbortController()
    const reads: (AbortSignal | undefined)[] = []
    const service = createCliUpdates(() => ['gemini'], async (_p, _verifying, signal) => {
      reads.push(signal)
      if (reads.length === 2) stop.abort()
      return native
    }, async () => '2.1.358')
    expect(await service.confirm('gemini', native.installed, '2.1.358', stop.signal)).toBeUndefined()
    expect(reads).toEqual([stop.signal, stop.signal])
  })

  it('rejects a different Claude channel during confirmation', async () => {
    let selected = native
    const service = createCliUpdates(() => ['claude'], async () => selected, async () => {
      selected = { ...native, url: url.replace('latest', 'stable') }
      return '2.1.358'
    })
    expect(await service.confirm('claude', '2.1.350', '2.1.358')).toBeUndefined()
  })

  it('rejects a repointed link or replacement at the same path before launching', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cli-link-'))
    try {
      const bin = join(dir, 'bin')
      const target = join(dir, 'target')
      await writeFile(target, 'old')
      await symlink(target, bin)
      const cli = { file: await realpath(bin), identity: executableKey(await stat(bin)) }
      expect(matchesCli(bin, cli)).toBe(true)
      await writeFile(target, 'different')
      expect(matchesCli(bin, cli)).toBe(false)
      await unlink(bin)
      await symlink(dir, bin)
      expect(matchesCli(bin, cli)).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('isolates unsupported, offline and malformed feeds without treating preview versions as old', async () => {
    const service = createCliUpdates(() => ['claude', 'codex', 'gemini', 'copilot'], async p => {
      if (p === 'codex') throw new Error('custom path')
      return { ...native, url: p === 'claude' ? url : p, installed: p === 'gemini' ? '1.0.0-alpha.1' : '1.0.0' }
    }, async feed => {
      if (feed === 'copilot') throw new Error('offline')
      return feed === url ? '1.10.0' : '{"version":"2.0.0"}'
    })
    expect(await service.list()).toEqual([expect.objectContaining({ provider: 'claude', available: '1.10.0' })])
    for (const body of ['1.0.1-beta', '2.1.351 && something', '2.1.3', '<html>']) {
      expect(await createCliUpdates(() => ['claude'], async () => native, async () => body).list()).toEqual([])
    }
  })

  it('runs one probe for an unchanged file even when the probe fails, and retries on replacement', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cli-probe-'))
    try {
      const file = join(dir, 'fake')
      await writeFile(file, 'fixture')
      const probe = vi.fn(async () => '1.2.3').mockRejectedValueOnce(new Error('not available'))
      const read = versionReader(probe)
      await Promise.all([read('gemini', file), read('gemini', file)])
      await read('gemini', file)
      expect(probe).toHaveBeenCalledTimes(1)
      await writeFile(file, 'new fixture')
      expect((await read('gemini', file))?.installed).toBe('1.2.3')
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + CLI_CHECK_INTERVAL * 2)
      try {
        await read('gemini', file)
        await writeFile(file, 'different again')
        expect(await read('gemini', file, () => false)).toBeUndefined()
      } finally {
        clock.mockRestore()
      }
      expect(probe).toHaveBeenCalledTimes(2)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('uses the native Claude channel and respects disabled checks', async () => {
    const home = await mkdtemp(join(tmpdir(), 'cli-check-'))
    try {
      const env = { CLAUDE_CONFIG_DIR: home }
      expect(await claudeChannel(env, home)).toBe('latest')
      await writeFile(join(home, 'settings.json'), '{"autoUpdatesChannel":"stable"}')
      expect(await claudeChannel(env, home)).toBe('stable')
      expect(await claudeChannel({ ...env, DISABLE_AUTOUPDATER: '1' }, home)).toBeUndefined()
      await writeFile(join(home, 'settings.json'), '{"autoUpdatesChannel":"custom"}')
      expect(await claudeChannel(env, home)).toBeUndefined()
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('matches only ChatGPT app releases for the right platform and ignores Copilot previews', () => {
    const feed = 'https://persistent.oaistatic.com/codex-app-prod/appcast.xml'
    const xml = '<item><sparkle:shortVersionString>26.10.123</sparkle:shortVersionString><enclosure url="https://example.test/ChatGPT-darwin-arm64-26.10.123.zip"/></item>'
    expect(releaseVersion(feed, xml, 'arm64')).toBe('26.10.123')
    expect(releaseVersion(feed, xml.replace('<item>', '<item><sparkle:channel>preview</sparkle:channel>') + xml, 'arm64')).toBe('26.10.123')
    expect(releaseVersion(feed, xml, 'x64')).toBeUndefined()
    expect(releaseVersion(feed, xml.replace('ChatGPT', 'Codex'), 'arm64')).toBeUndefined()
    const gh = 'https://api.github.com/repos/github/copilot-cli/releases/latest'
    expect(releaseVersion(gh, '{"prerelease":true,"draft":false,"tag_name":"v1.2.3"}')).toBeUndefined()
    expect(releaseVersion(gh, '{"prerelease":false,"draft":false,"tag_name":"v1.2.3"}')).toBe('1.2.3')
  })
})
