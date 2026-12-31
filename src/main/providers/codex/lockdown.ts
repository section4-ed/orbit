import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isRecord } from '../../../shared/guards'
import { allPages } from './pages'
import type { ListMcpServerStatusResponse } from './protocol/v2/ListMcpServerStatusResponse'
import type { McpServerStatus } from './protocol/v2/McpServerStatus'
import type { ThreadStartParams } from './protocol/v2/ThreadStartParams'

/**
 * Feature flags turned off on every housekeeping thread: connectors, plugins (their code tools claim to be
 * read-only), shell and exec, image viewing and generation, browsers, computer use, subagents, memories, goals,
 * and lifecycle hooks.
 * apply_patch, functions.exec and collaboration.* have no flag; the read-only sandbox rejects apply_patch, exec has
 * no tools left to call, and spawn_agent fails on an ephemeral thread (probed, docs/feasibility.md).
 */
export const DISABLED_FEATURES = [
  'apps',
  'plugins',
  'shell_tool',
  'unified_exec',
  'view_image',
  'image_generation',
  'browser_use',
  'browser_use_external',
  'in_app_browser',
  'computer_use',
  'multi_agent',
  'multi_agent_v2',
  'code_mode_host',
  'memories',
  'tool_suggest',
  'skill_search',
  'sleep_tool',
  'goals',
  'hooks',
] as const

const disabledFeatures = Object.fromEntries(DISABLED_FEATURES.map((feature) => [feature, false]))

/** The one request method userMcpServers needs: the caller picks the deadline policy (the adapter's timed path). */
export type RequestFn = (method: string, params: unknown) => Promise<unknown>

/**
 * The MCP servers from the user's config.toml (not plugins, not the connector server), all pages, each with its tools
 * and sign-in state: the lockdown turns them off by name, and the Sites page reads their tools.
 */
export async function userMcpServerStatuses(request: RequestFn): Promise<McpServerStatus[]> {
  const servers = await allPages('mcpServerStatus/list', (cursor) =>
    request('mcpServerStatus/list', { cursor, detail: 'toolsAndAuthOnly' }) as Promise<ListMcpServerStatusResponse>,
  )
  return servers.filter((s) => s.pluginId === null && s.name !== 'codex_apps')
}

/** The names of userMcpServerStatuses. */
export async function userMcpServers(request: RequestFn): Promise<string[]> {
  return (await userMcpServerStatuses(request)).map((s) => s.name)
}

/** Codex's home folder: $CODEX_HOME when set and not empty, else ~/.codex. */
export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
  return env['CODEX_HOME'] || join(homedir(), '.codex')
}

/** Where Codex reads the user's servers from: $CODEX_HOME/config.toml, else ~/.codex/config.toml. */
export function codexConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(codexHome(env), 'config.toml')
}

/** A stamp that changes when the file's content or mtime does; null when the file cannot be read (never cached). */
function configStamp(path: string): string | null {
  try {
    const { mtimeMs, size } = statSync(path)
    return `${mtimeMs}:${size}`
  } catch {
    return null
  }
}

/**
 * A cache of userMcpServers for one owner (a housekeeper, an adapter). The status listing runs on an app-server, so
 * it is cached; but a server added to config.toml must be disabled from the next call on (its tools can be
 * pre-approved there), so the cache holds only while the file's mtime and size are unchanged. The stamp is read
 * before the listing, so an edit during it relists on the next call. A missing or unreadable file is never cached,
 * and a failed listing is retried.
 */
export function mcpServerCache(): (request: RequestFn, configPath: string) => Promise<string[]> {
  let cached: { path: string; stamp: string; names: Promise<string[]> } | null = null
  return (request, configPath) => {
    const stamp = configStamp(configPath)
    if (stamp !== null && cached?.path === configPath && cached.stamp === stamp) return cached.names
    const names = userMcpServers(request)
    if (stamp === null) {
      cached = null
      return names
    }
    const entry = { path: configPath, stamp, names }
    cached = entry
    names.catch(() => {
      if (cached === entry) cached = null
    })
    return names
  }
}

/**
 * The thread settings of a run with no tools: read-only sandbox, approvals never asked, every DISABLED_FEATURES flag
 * off, and the user's own MCP servers off. Housekeeping adds ephemeral: true; the Tasks session keeps its thread.
 */
export function codexLockdown(userServers: readonly string[]): Pick<ThreadStartParams, 'sandbox' | 'approvalPolicy' | 'config'> {
  return {
    sandbox: 'read-only',
    approvalPolicy: 'never',
    config: {
      // config.toml's `notify` program (Chad's computer-use client) runs after every turn unless replaced (probed).
      notify: [],
      web_search: 'disabled',
      features: { ...disabledFeatures },
      mcp_servers: Object.fromEntries(userServers.map((name) => [name, { enabled: false }])),
    },
  }
}

/** The app-server identifies its own build in the first token, before the client and platform details. */
export function supportsPersistentLockdown(userAgent: string | undefined): boolean {
  const version = /^\S+\/(\d+)\.(\d+)\.(\d+)([^\s]*)/.exec(userAgent ?? '')
  if (!version) return false
  const [, major, minor, patch, tag] = version
  // 0.172.0 is the first release for which we have upstream confirmation of the native collaboration opt-out.
  return Number(major) > 0 || Number(minor) > 172 || (Number(minor) === 172 && (Number(patch) > 0 || !tag))
}

/** Read effective configuration without starting an MCP server to inventory its tools. */
export function configuredMcpServerNames(response: unknown): string[] {
  const config = isRecord(response) && response.config
  if (isRecord(config)) {
    const servers = config.mcp_servers
    if (servers === null) return []
    if (isRecord(servers)) return Object.keys(servers)
  }
  throw new Error('Codex did not report its effective MCP configuration. The tool-free session was withheld.')
}

/** A durable thread needs native collaboration disabled even when the model selects a multi-agent runtime. */
export function persistentCodexLockdown(servers: readonly string[]): ReturnType<typeof codexLockdown> {
  const base = codexLockdown(servers)
  return {
    ...base,
    config: {
      ...base.config,
      agents: { enabled: false },
      features: {
        ...disabledFeatures,
        code_mode: false,
        code_mode_only: false,
        // The root consumes the only slot if a managed setting requires the V2 runtime.
        multi_agent_v2: { enabled: false, max_concurrent_threads_per_session: 1 },
      },
      tools: {
        experimental_request_user_input: { enabled: false },
        update_plan: { enabled: false },
      },
    },
  }
}
