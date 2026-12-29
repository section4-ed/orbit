import { execFile } from 'node:child_process'
import { readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { gt, valid } from 'semver'
import { CLI_CHECK_INTERVAL, type CliUpdate } from '../../shared/agents'
import { isRecord } from '../../shared/guards'
import type { CliProvider } from '../../shared/types'
import { resolveClaudeBin } from '../providers/claude/binary'
import { assertCodexBin, codexBinPath } from '../providers/codex/binary'
import { resolveCopilotBin } from '../providers/copilot/binary'
import { resolveGeminiBin } from '../providers/gemini/binary'
import { CHATGPT_APP, CHATGPT_REQUIREMENT, executableKey, matchesCli, type ConfirmedCli } from './agents'

const exec = promisify(execFile)
const stable = (v: unknown): v is string => typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v) && !!valid(v)
const feeds = {
  claude: 'https://downloads.claude.ai/claude-code-releases/',
  gemini: 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/',
  codex: 'https://persistent.oaistatic.com/codex-app-prod/appcast.xml',
  copilot: 'https://api.github.com/repos/github/copilot-cli/releases/latest',
}
type Install = Omit<CliUpdate, 'provider' | 'available'> & { url: string; cli?: ConfirmedCli }

async function metadata(url: string): Promise<string> {
  const response = await fetch(url, { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(12_000) })
  if (!response.ok || !response.body) throw new Error('Version unavailable')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) return Buffer.concat(chunks).toString('utf8').trim()
      total += value.length
      if (total > 1024 * 1024) throw new Error('Version metadata too large')
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

// Distribution metadata supplies versions only. Never run a command or open a URL from a feed.
export function releaseVersion(url: string, body: string, arch = process.arch): string | undefined {
  if (url.startsWith(feeds.claude)) return body
  if (url === feeds.codex) {
    const platform = arch === 'arm64' ? 'arm64' : 'x64'
    let newest: string | undefined
    for (const match of body.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
      const item = match[1]!
      const version = item.match(/<sparkle:shortVersionString>([\d.]+)<\/sparkle:shortVersionString>/)?.[1]
      if (!stable(version) || item.includes('<sparkle:channel>') || !item.includes(`/ChatGPT-darwin-${platform}-${version}.zip"`)) continue
      if (!newest || gt(version, newest)) newest = version
    }
    return newest
  }
  const data: unknown = JSON.parse(body)
  if (!isRecord(data)) return
  if (url === feeds.copilot) {
    if (data.draft !== false || data.prerelease !== false || typeof data.tag_name !== 'string') return
    return data.tag_name.replace(/^v/, '')
  }
  return typeof data.version === 'string' ? data.version : undefined
}

async function settings(file: string) {
  try {
    const settings: unknown = JSON.parse(await readFile(file, 'utf8'))
    if (!isRecord(settings)) throw new Error('Unknown settings')
    return settings
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw err
  }
}

export async function claudeChannel(env: NodeJS.ProcessEnv, home: string) {
  if (env.DISABLE_AUTOUPDATER || env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC || env.CLAUDE_CODE_MAX_VERSION) return
  const config = await settings(join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'settings.json'))
  const vars = config.env
  if (isRecord(vars) && (vars.DISABLE_AUTOUPDATER || vars.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC || vars.CLAUDE_CODE_MAX_VERSION)) return
  const channel = config.autoUpdatesChannel ?? 'latest'
  if (channel === 'latest' || channel === 'stable') return channel
}

const requirements = {
  claude: 'anchor apple generic and identifier "com.anthropic.claude-code" and certificate leaf[subject.OU] = "Q6L2SF6YDW"',
  gemini: 'anchor apple generic and identifier "cli" and certificate leaf[subject.OU] = "EQHXZ8M8AV"',
  copilot: 'anchor apple generic and certificate leaf[subject.O] = "GitHub, Inc."',
  codex: CHATGPT_REQUIREMENT,
}

async function signature(provider: CliProvider, file: string) {
  await exec('/usr/bin/codesign', ['--verify', '--strict', ...(provider === 'codex' ? ['--deep'] : []), `-R=${requirements[provider]}`, file], { timeout: 30_000 })
}

async function probe(p: CliProvider, file: string, active: () => boolean, identity: string) {
  const options = { cwd: homedir(), timeout: 10_000, maxBuffer: 4096 }
  if (p === 'codex') {
    const { stdout } = await exec('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', file], options)
    return stdout.trim()
  }
  await signature(p, file)
  if (!active() || !matchesCli(file, { file, identity })) return ''
  if (p === 'claude') return basename(file)
  const { stdout } = await exec(file, ['--version'], options)
  return stdout.trim().match(/^(?:GitHub Copilot CLI )?v?(\d+\.\d+\.\d+)(?:\s|$)/)?.[1] ?? ''
}

// Share successful probes until the file changes. Retry a failed probe on the next daily check.
export function versionReader(run = probe) {
  const versions = new Map<CliProvider, { identity: string; retry: number; value: Promise<string> }>()
  return async (p: CliProvider, file: string, active = () => true) => {
    const identity = executableKey(await stat(file))
    if (!active()) return
    let entry = versions.get(p)
    if (entry?.identity !== identity || Date.now() >= entry.retry) {
      const value = run(p, file, active, identity).catch(() => '')
      const next = { identity, retry: Infinity, value }
      void value.then(v => { if (!v) next.retry = Date.now() + CLI_CHECK_INTERVAL })
      entry = next
      versions.set(p, next)
    }
    const installed = await entry.value
    if (!active()) {
      if (!installed && entry === versions.get(p)) versions.delete(p)
      return
    }
    if (installed) return { installed, cli: { file, identity } }
    return
  }
}

function localReader(enabled: () => CliProvider[]) {
  const version = versionReader()
  return async (p: CliProvider, verifying = false, signal?: AbortSignal): Promise<Install | undefined> => {
    // Finish an explicitly requested verification even if the window was minimized in the meantime.
    const active = () => !signal?.aborted && (verifying || enabled().includes(p))
    if (process.env[`ORBIT_${p.toUpperCase()}_BIN`]) return
    if (p === 'codex') {
      assertCodexBin(codexBinPath())
      const bundle = await realpath(CHATGPT_APP)
      const app = await version(p, join(bundle, 'Contents/Info.plist'), active)
      if (app) return { ...app, url: feeds.codex, action: 'chatgpt' }
      return
    }
    const bin = await ({ claude: resolveClaudeBin, gemini: resolveGeminiBin, copilot: resolveCopilotBin })[p]()
    const [file, home] = await Promise.all([realpath(bin), realpath(homedir())])
    const cask = p === 'claude' ? 'claude-code' : p === 'copilot' ? 'copilot-cli' : null
    const brew = file.match(/^(\/opt\/homebrew|\/usr\/local)\/Caskroom\/([^/]+)\/([^/]+)\//)
    if (cask && brew?.[2] === cask && brew[3]) {
      return { installed: brew[3], url: `https://formulae.brew.sh/api/cask/${cask}.json`, action: 'copy', command: `${brew[1]}/bin/brew upgrade --cask ${cask}` }
    }
    if (p === 'claude') {
      if (bin !== join(homedir(), '.local/bin/claude') || dirname(file) !== join(home, '.local/share/claude/versions')) return
      const channel = await claudeChannel(process.env, home)
      if (!channel) return
      const native = await version(p, file, active)
      if (native) return { ...native, url: feeds.claude + channel, action: 'native', command: 'claude update && claude --version' }
      return
    }
    if (file !== join(home, '.local/bin', p === 'gemini' ? 'agy' : 'copilot')) return
    const native = await version(p, file, active)
    if (!native) return
    if (p === 'copilot') return { ...native, url: feeds.copilot, action: 'copy', command: 'copilot update' }
    const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
    return { ...native, url: feeds.gemini + `darwin_${arch}.json`, action: 'native', command: 'agy update && agy --version' }
  }
}

export function createCliUpdates(
  enabled: () => CliProvider[],
  local = localReader(enabled),
  read = metadata,
  now = Date.now,
) {
  const releases = new Map<string, { at: number; value: Promise<string | undefined> }>()
  const pending = new Map<CliProvider, Promise<CliUpdate | undefined>>()
  const verified = new Map<CliProvider, number>()
  async function check(p: CliProvider, signal?: AbortSignal) {
    const install = await local(p, false, signal)
    if (signal?.aborted || !install || !stable(install.installed) || !enabled().includes(p)) return
    const { url, cli, ...details } = install
    let entry = releases.get(url)
    if (!entry || now() - entry.at >= CLI_CHECK_INTERVAL) {
      entry = { at: now(), value: read(url).then(body => releaseVersion(url, body)).catch(() => undefined) }
      releases.set(url, entry)
    }
    const available = await entry.value
    if (stable(available) && gt(available, details.installed) && enabled().includes(p)) return { url, cli, notice: { provider: p, ...details, available } }
  }
  return {
    async list() {
      // Even a finished check can go stale while we wait for another provider.
      const before = new Map(verified)
      const updates = await Promise.all(enabled().map(p => {
        const current = pending.get(p)
        if (current) return current
        // Verification can supersede a check that sampled the previous install.
        const next: Promise<CliUpdate | undefined> = check(p).catch(() => undefined).then(item => {
          if (pending.get(p) !== next) return
          pending.delete(p)
          return item?.notice
        })
        pending.set(p, next)
        return next
      }))
      return updates.filter((item): item is CliUpdate => !!item && before.get(item.provider) === verified.get(item.provider))
    },
    async confirm(p: CliProvider, installed: unknown, available: unknown, signal?: AbortSignal) {
      if (signal?.aborted || !enabled().includes(p)) return
      const item = await check(p, signal).catch(() => undefined)
      if (signal?.aborted || !item || item.notice.installed !== installed || item.notice.available !== available) return
      // A feed read may have taken seconds. Resolve the selection again and bind the
      // subsequent launch to that exact file, never a path from the renderer.
      const current = await local(p, false, signal).catch(() => undefined)
      if (signal?.aborted || !current || !enabled().includes(p) || current.installed !== installed || current.url !== item.url) return
      if (current.action !== item.notice.action || current.cli?.identity !== item.cli?.identity || current.cli?.file !== item.cli?.file) return
      if (current.action === 'chatgpt') {
        if (!current.cli) return
        const file = dirname(dirname(current.cli.file))
        const executable = join(file, 'Contents/MacOS/ChatGPT')
        const bundle = [
          { file, identity: executableKey(await stat(file)) },
          current.cli,
          { file: executable, identity: executableKey(await stat(executable)) },
        ]
        await signature('codex', file)
        if (enabled().includes(p)) return { action: 'chatgpt' as const, bundle }
      }
      if (current.action === 'native' && current.cli) return { action: 'native' as const, cli: current.cli }
      return
    },
    async verify(p: CliProvider, target: string, signal?: AbortSignal) {
      if (signal?.aborted) return false
      const result = await local(p, true, signal).catch(() => undefined)
      if (!result || !stable(result.installed) || gt(target, result.installed)) return false
      verified.set(p, (verified.get(p) ?? 0) + 1)
      pending.delete(p)
      return true
    },
  }
}
