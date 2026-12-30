import { isRecord, isUuid, trimmedText } from '../../shared/guards'
import type { ProjectReader, ProjectTicket } from '../../shared/linkedWork'
import { isTicketId } from '../../shared/tickets'
import { openManagedClaude } from '../plugins/claudeSession'
import { AccessError, connectProvider } from '../plugins/connector'
import { linearKey } from '../projectInputs'
import { openAppServer } from '../providers/codex/appServer'
import { issueWorkspace } from './parse'

const tools = ['GetCurrentUser', 'RetrieveEntities', 'ListIssues']
export type Read = (name: string, args: Record<string, unknown>) => Promise<unknown>
const unavailable = () => new Error('Could not verify the linked Linear project.')

export async function readerIdentity(read: Read, workspace: string | undefined) {
  const result = await read('GetCurrentUser', { select: { id: true, organization: true } })
  const user = isRecord(result) && result.user
  const org = isRecord(user) && user.organization
  if (!isRecord(user) || !isUuid(user.id) || !isRecord(org) || !isUuid(org.id) ||
      typeof org.slug !== 'string' || org.url !== 'https://linear.app/' + org.slug) throw unavailable()
  return org.slug === workspace ? org.id + '/' + user.id : null
}

export class DifferentWorkspace extends Error {}

async function identity(read: Read, workspace: string | undefined) {
  const account = await readerIdentity(read, workspace)
  if (!account) throw new DifferentWorkspace()
  return account
}

export async function projectFromTicket(id: string, url: string, read: Read, verified?: (account: string) => void) {
  const workspace = issueWorkspace(url, id)
  if (!workspace) throw unavailable()
  const account = await identity(read, workspace)
  verified?.(account)
  const result = await read('RetrieveEntities', {
    entities: [{ type: 'Issue', id: url }],
    selectByType: { Issue: { identifier: true, url: true, project: { select: { name: true, url: true } } } },
  })
  const row = isRecord(result) && Array.isArray(result.entities) && result.entities.length === 1 && result.entities[0]
  if (!isRecord(row) || row.identifier !== id || typeof row.url !== 'string' || issueWorkspace(row.url, id) !== workspace ||
      !isRecord(row.project) || typeof row.project.url !== 'string' || !linearKey(row.project.url).startsWith(workspace + '/') ||
      !trimmedText(row.project.name) || await identity(read, workspace) !== account) throw unavailable()
  return { name: String(row.project.name), url: row.project.url }
}

export async function readProject(url: string, read: Read, verified?: (account: string) => void) {
  const key = linearKey(url)
  const workspace = key.split('/')[0]
  const account = await identity(read, workspace)
  verified?.(account)
  const result = await read('RetrieveEntities', {
    entities: [{ type: 'Project', id: url }], selectByType: { Project: { id: true, url: true } },
  })
  const project = isRecord(result) && Array.isArray(result.entities) && result.entities.length === 1 && result.entities[0]
  if (!isRecord(project) || !isUuid(project.id) || linearKey(project.url) !== key) throw unavailable()
  const tickets = new Map<string, ProjectTicket>()
  const limit = 50
  for (;;) {
    const skip = tickets.size
    const data = await read('ListIssues', {
      view: { type: 'Project', projectId: project.id }, skip, limit, archiveMode: 'all',
      select: { id: true, identifier: true, title: true, url: true, project: true, parentIssue: true, status: true },
    })
    if (!isRecord(data) || !Array.isArray(data.issues) || !isRecord(data.page) ||
        data.page.offset !== skip || data.page.count !== data.issues.length || data.issues.length > limit) throw unavailable()
    for (const row of data.issues) {
      if (!isRecord(row) || !isUuid(row.id) || tickets.has(row.id) || !isRecord(row.project) || row.project.id !== project.id ||
          !isTicketId(row.identifier) || typeof row.url !== 'string' || !row.url.startsWith('https://linear.app/') ||
          issueWorkspace(row.url, row.identifier) !== workspace || !trimmedText(row.title)) throw unavailable()
      tickets.set(row.id, {
        uuid: row.id, id: row.identifier, title: String(row.title), url: row.url,
        status: typeof row.status === 'string' ? row.status : '',
        parent: isRecord(row.parentIssue) && isUuid(row.parentIssue.id) ? row.parentIssue.id : null, sessions: [],
      })
    }
    const total = data.totalCount
    if (total !== undefined && (typeof total !== 'number' || !Number.isSafeInteger(total) || total < tickets.size ||
        (data.page.hasMore !== undefined && data.page.hasMore !== (tickets.size < total)))) throw unavailable()
    const more = typeof total === 'number' ? tickets.size < total : data.page.hasMore
    if (typeof more !== 'boolean') throw unavailable()
    if (!more) break
    if (!data.issues.length) throw unavailable()
  }
  if (await identity(read, workspace) !== account) throw unavailable()
  return [...tickets.values()]
}

// The native panel has no guest, user-selected tool names or plugin grant. Pin all
// three read operations to a single provider connection for the entire read.
function binding(catalog: Awaited<ReturnType<typeof connectProvider>>['tools']) {
  const links = tools.map(tool => {
    const name = 'linear.' + tool
    const entry = catalog?.[name]
    if (!entry) throw new AccessError('unavailable', 'Linear connector unavailable.')
    const meta = entry._meta
    const hints = entry.annotations
    if (entry.name !== name || !isRecord(hints) || hints.readOnlyHint !== true || hints.destructiveHint !== false ||
        !isRecord(meta) || !trimmedText(meta.connector_id) || !trimmedText(meta.link_id)) throw unavailable()
    return JSON.stringify([meta.connector_id, meta.link_id])
  })
  if (new Set(links).size !== 1) throw unavailable()
  return links[0]
}

export type ProjectReaders = Record<ProjectReader, () => Promise<string | null>>

export async function projectRead<T>(readers: ProjectReaders, provider: keyof ProjectReaders, run: (read: Read) => Promise<T>,
  signal: AbortSignal, check: () => void) {
  const bin = await readers[provider]()
  check()
  if (!bin) throw new AccessError('unavailable', 'Provider unavailable.')
  const guarded = (call: Read): Read => async (tool, args) => {
    check()
    const data = await call(tool, args)
    check()
    return data
  }
  if (provider === 'claude') {
    const session = await openManagedClaude(bin, signal, 'https://mcp.linear.app/mcp', tools)
    const rows = await run(guarded(session.call))
    await session.verify()
    check()
    return rows
  }
  const server = await openAppServer(bin, signal, 'Orbit reads Linear project tickets')
  try {
    const session = await connectProvider(server.rpc, server.cwd, signal)
    const link = binding(session.tools)
    const rows = await run(guarded(async (name, args) => {
      if (binding(await session.catalog()) !== link) throw unavailable()
      check()
      return session.call('linear.' + name, args)
    }))
    if (binding(await session.catalog()) !== link) throw unavailable()
    check()
    return rows
  } finally {
    await server.close()
  }
}
