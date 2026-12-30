import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { WebContents } from 'electron'
import { HIDDEN_KEY, isHiddenProvider, parseHidden } from '../../shared/agents'
import { getSetting } from '../store/settings'
import { parentOf } from '../store/runs'
import { delegationRelations } from '../store/workTopics'
import { linearPlugin } from '../../shared/plugins/catalog'
import { pluginKey } from '../../shared/plugins/install'
import { parseCardKey, sessionRefKey } from '../../shared/board'
import { AccessError } from '../plugins/connector'
import { isRecord } from '../../shared/guards'
import type { ProjectReader, ProjectTicket, ProjectTicketPage } from '../../shared/linkedWork'
import { parseOrbitUrl, sessionLink } from '../../shared/orbitLinks'
import { isCliProvider, isProvider } from '../../shared/types'
import { linearKey } from '../projectInputs'
import { ticketsForSession } from '../store/tickets'
import { availableProjectSession, projectForSession } from '../store/nativeProjects'
import { stmt } from '../store/sqlite'
import { issueWorkspace } from './parse'
import { connectorRestriction } from './policy'
import { DifferentWorkspace, projectRead, projectFromTicket, readProject, readerIdentity, type ProjectReaders, type Read } from './projectReader'

function ancestor(db: DatabaseSync, key: string, lead: string) {
  const visited = new Set<string>()
  let parent = parentOf(db, key)
  while (parent && !visited.has(parent) && visited.size < 32) {
    if (parent === lead) return true
    visited.add(parent)
    parent = parentOf(db, parent)
  }
  return false
}

function source(db: DatabaseSync, member: string, activeSession: string, project: string, linear: string) {
  const session = typeof activeSession === 'string' && parseOrbitUrl(activeSession)
  const target = projectForSession(db, member, project)
  if (!session || !isCliProvider(session.provider) || !target?.linearUrl || target.linearUrl !== linear)
    throw new Error('Check project membership and Linear access.')
  const key = sessionRefKey(session.provider, session.ref)
  if (activeSession !== member && !projectForSession(db, activeSession, project)) {
    const lead = parseOrbitUrl(member)
    if (!lead || !availableProjectSession(db, activeSession) ||
        (!ancestor(db, key, sessionRefKey(lead.provider, lead.ref)) &&
          !delegationRelations(db, activeSession).some(r => r.label === 'Delegated by' && r.url === member)))
      throw new Error('Check project membership.')
  }
  for (const url of new Set([member, activeSession])) {
    const ref = parseOrbitUrl(url)
    if (!ref || !isCliProvider(ref.provider) ||
        connectorRestriction(db, { provider: ref.provider, nativeRef: ref.ref }, '')?.blocks('linear'))
      throw new Error('Linear access is restricted.')
  }
  return { id: target.id, key }
}

// Match a confirmed creator or an explicit ticket start. Looking up a ticket or
// mentioning its key never assigns it to the session that happened to read it.
export function ticketSessions(db: DatabaseSync, projectId: string, linear: string, tickets: ProjectTicket[]) {
  if (!tickets.length) return
  const key = linearKey(linear)
  const workspace = key.split('/')[0]
  const byUuid = new Map(tickets.map(t => [t.uuid, t]))
  const rows = stmt(db, `WITH requested AS (
    SELECT value->>'uuid' AS uuid, value->>'id' AS id FROM json_each(?)
  )
  SELECT q.uuid, s.provider, s.native_ref, t.url, t.uuid AS saved FROM requested q
    CROSS JOIN session_tickets s ON s.ticket_id=q.id CROSS JOIN linear_tickets t ON t.id=q.id
  UNION ALL
  SELECT q.uuid, r.provider, r.native_ref, NULL, s.issue_uuid FROM requested q
    CROSS JOIN project_ticket_starts s ON s.project_id=? AND s.linear_key=? AND s.issue_uuid=q.uuid
    CROSS JOIN runs r ON r.id=s.run_id WHERE r.native_ref IS NOT NULL`)
    .all(JSON.stringify(tickets.map(({ id, uuid }) => ({ id, uuid }))), projectId, key)
  for (const row of rows) {
    const ticket = byUuid.get(String(row.uuid))
    if (!ticket || !isProvider(row.provider) || typeof row.native_ref !== 'string') continue
    if (row.saved && row.saved !== ticket.uuid) continue
    if (typeof row.url === 'string' ? issueWorkspace(row.url, ticket.id) !== workspace : !row.saved) continue
    const url = sessionLink(row.provider, row.native_ref)
    if (!ticket.sessions.includes(url)) ticket.sessions.push(url)
  }
}

function isReader(value: unknown): value is ProjectReader {
  return value === 'codex' || value === 'claude'
}

type Binding = { generation: string; hint: ProjectReader | null; provider: ProjectReader | null; account: string | null }

function binding(db: DatabaseSync, id: string) {
  return stmt(db, 'SELECT generation, hint, provider, account FROM project_linear_readers WHERE project_id=?')
    .get(id) as Binding | undefined
}

function readerEnabled(db: DatabaseSync, provider: ProjectReader) {
  return !isHiddenProvider(parseHidden(getSetting(db, HIDDEN_KEY)), provider)
}

// Match Orbit's host-owned Linear connection fingerprint. Plugin data and grants
// never enter the native reader. Every route still verifies live identity.
function accountHash(identity: string, workspace: string) {
  const [org, user] = identity.toLowerCase().split('/')
  return createHash('sha256').update(JSON.stringify([org, user, workspace])).digest('hex')
}

function associated(db: DatabaseSync) {
  const row = stmt(db, `SELECT c.provider, c.account_hash, c.revision FROM plugin_connections c
    JOIN plugin_installations i ON c.source=i.plugin_id
    WHERE c.source=? AND json_extract(i.state,'$.enabled')=1`).get(pluginKey(linearPlugin.source))
  if (!row) return
  if (!isReader(row.provider) || typeof row.account_hash !== 'string') throw new Error()
  return { provider: row.provider, account: row.account_hash, revision: row.revision }
}

function unavailable(error: unknown) {
  return (error instanceof AccessError && error.kind === 'unavailable') ||
    (error instanceof Error && error.message === 'unavailable')
}

class Declined extends Error {
  constructor() { super('Linear declined this project read.') }
}

export function projectTicketPanel(db: DatabaseSync, readers?: ProjectReaders) {
  type Page = { member: string; activeSession: string; project: string; linear: string; generation: string; tickets: ProjectTicket[] }
  const denied = new Set<string>()
  const pages = new WeakMap<WebContents, Page>()
  const active = new WeakMap<WebContents, { token: string; controller: AbortController }>()
  // Before identity is known, stop retrying in this process. After verification,
  // remember a refusal across restarts without storing connector credentials.
  async function permitted<T>(provider: ProjectReader, destination: string, signal: AbortSignal,
    run: (verified: (account: string) => void) => Promise<T>) {
    if (denied.has(destination)) throw new Declined()
    const operation = createHash('sha256').update(destination).digest('hex')
    const refusal = stmt(db, 'SELECT 1 FROM project_read_refusals WHERE scope=?')
    if (refusal.get(operation)) throw new Declined()
    let verified = false
    try {
      return await run(account => {
        verified = true
        if (refusal.get(operation)) throw new Declined()
        // Continue honoring the original account-specific refusal records.
        const scope = JSON.stringify([provider, destination])
        const fingerprint = createHash('sha256').update(JSON.stringify([scope, account])).digest('hex')
        const other = JSON.stringify([provider === 'claude' ? 'codex' : 'claude', destination])
        const alternate = createHash('sha256').update(JSON.stringify([other, account])).digest('hex')
        if (stmt(db, 'SELECT 1 FROM project_read_refusals WHERE scope IN (?,?)').get(fingerprint, alternate)) {
          stmt(db, 'INSERT OR IGNORE INTO project_read_refusals(scope) VALUES(?)').run(operation)
          throw new Declined()
        }
      })
    } catch (error) {
      if (signal.aborted || !((error instanceof AccessError && error.kind === 'denied' && !error.itemOnly) ||
          (error instanceof Error && error.message === 'denied'))) throw error
      if (verified) stmt(db, 'INSERT OR IGNORE INTO project_read_refusals(scope) VALUES(?)').run(operation)
      else denied.add(destination)
      throw new Declined()
    }
  }
  async function connected<T>(session: string, workspace: string, destination: string, saved: Binding | undefined,
    signal: AbortSignal, check: () => void, run: (read: Read, verified: (identity: string) => void) => Promise<T>) {
    if (!readers) throw new Error()
    const ref = parseOrbitUrl(session)!
    const parent = parseCardKey(parentOf(db, sessionRefKey(ref.provider, ref.ref)) ?? '')
    const linked = saved?.provider ? undefined : associated(db)
    const expected = saved?.account ?? linked?.account
    // Opening an older project from a different provider doesn't associate that
    // provider with the project. An individual ticket lookup has its own creator.
    const preferred = saved?.provider ?? linked?.provider ?? saved?.hint ??
      (parent?.kind === 'session' && isReader(parent.provider) ? parent.provider :
        destination.startsWith('ticket/') && isReader(ref.provider) ? ref.provider : null)
    const guard = (reader: ProjectReader) => {
      signal.throwIfAborted()
      check()
      if (!readerEnabled(db, reader) || (linked && associated(db)?.revision !== linked.revision)) throw new Error()
    }

    // Without an association, compare only identities. Never send a project or
    // issue URL to a candidate during discovery, or switch after a refusal.
    const candidates: { provider: ProjectReader; account: string }[] = []
    if (!preferred) {
      for (const provider of ['codex', 'claude'] as const) {
        if (!readerEnabled(db, provider)) continue
        const stop = new AbortController()
        const probe = AbortSignal.any([signal, stop.signal])
        try {
          const identity = await permitted(provider, destination, probe, verified =>
            projectRead(readers, provider, async read => {
              const identity = await readerIdentity(read, workspace)
              if (identity) verified(identity)
              return identity
            }, probe, () => guard(provider)))
          if (identity) candidates.push({ provider, account: accountHash(identity, workspace) })
        } catch (error) {
          if (!unavailable(error)) throw error
        } finally { stop.abort() }
      }
      if (new Set(candidates.map(c => c.account)).size !== 1) throw new Error()
    }
    let required: string | undefined = expected ?? candidates[0]?.account
    const first = preferred ?? candidates[0]!.provider
    // Only an unverified hint can be unavailable. After an identity matches,
    // never send the requested URL to a second connector.
    const routes: ProjectReader[] = saved?.provider || candidates.length ? [first] : [first, first === 'codex' ? 'claude' : 'codex']
    for (const reader of routes) {
      if (!readerEnabled(db, reader)) {
        if (required) throw new Error()
        continue
      }
      let account: string | undefined
      guard(reader)
      const stop = new AbortController()
      const attempt = AbortSignal.any([signal, stop.signal])
      try {
        const result = await permitted(reader, destination, attempt, verified =>
          projectRead(readers, reader, read => run(read, identity => {
            verified(identity)
            account = accountHash(identity, workspace)
            if (required && required !== account) throw new Error()
            guard(reader)
          }), attempt, () => guard(reader)))
        guard(reader)
        if (!account) throw new Error()
        return { reader, account, result }
      } catch (error) {
        if (account) throw error
        // A global association may serve another workspace. Only a verified
        // mismatch can disqualify it in favor of this workspace's connector.
        if (error instanceof DifferentWorkspace) required = undefined
        else if (required || !unavailable(error)) throw error
      } finally { stop.abort() }
    }
    throw new Error()
  }
  return {
    async find(member: string, id: string) {
      const session = typeof member === 'string' && parseOrbitUrl(member)
      if (!session || !isCliProvider(session.provider)) throw new Error('Use a local session.')
      const { provider, ref } = session
      const ticket = ticketsForSession(db, provider, ref).find(t => t.id === id)
      const url = ticket?.url
      if (!url) throw new Error('Ticket unavailable.')
      const stop = new AbortController()
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(30_000)])
      const check = () => {
        signal.throwIfAborted()
        if (!availableProjectSession(db, member) || connectorRestriction(db, { provider, nativeRef: ref }, '')?.blocks('linear'))
          throw new Error('Linear access is restricted.')
      }
      try {
        check()
        const workspace = issueWorkspace(url, id)
        if (!workspace) throw new Error()
        const found = await connected(member, workspace, 'ticket/' + workspace + '/' + id, undefined, signal, check,
          (read, verified) => projectFromTicket(id, url, read, verified))
        return found.result
      } catch (error) {
        if (error instanceof Declined) throw error
        throw new Error('Could not verify a Linear project for this ticket.')
      } finally { stop.abort() }
    },
    stop(owner: WebContents, token: string) {
      const current = active.get(owner)
      if (current && current.token === token) current.controller.abort()
    },
    async list(owner: WebContents, member: string, activeSession: string, project: string, linear: string, token: string): Promise<ProjectTicketPage> {
      active.get(owner)?.controller.abort()
      pages.delete(owner)
      const controller = new AbortController()
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)])
      active.set(owner, { token, controller })
      const close = () => controller.abort()
      owner.once('destroyed', close)
      try {
        const { id } = source(db, member, activeSession, project, linear)
        const saved = binding(db, id)
        const generation = saved?.generation ?? randomUUID()
        if (!saved) stmt(db, 'INSERT INTO project_linear_readers(project_id, generation) VALUES (?,?)').run(id, generation)
        const check = () => {
          source(db, member, activeSession, project, linear)
          const now = binding(db, id)
          if (now?.generation !== generation || now.provider !== (saved?.provider ?? null) || now.account !== (saved?.account ?? null))
            throw new Error()
        }
        const key = linearKey(linear)
        const { reader, account, result: tickets } = await connected(activeSession, key.split('/')[0]!, 'issues/' + key,
          saved, signal, check, (read, verified) => readProject(linear, read, verified))
        signal.throwIfAborted()
        check()
        if (!saved?.provider) stmt(db, `UPDATE project_linear_readers SET provider=?, account=?
          WHERE project_id=? AND generation=? AND provider IS NULL`).run(reader, account, id, generation)
        ticketSessions(db, id, linear, tickets)
        pages.set(owner, { member, activeSession, project, linear, generation, tickets })
        return { reader, tickets }
      } catch (error) {
        if (error instanceof Declined) throw error
        throw new Error('Unable to verify Linear project tickets.')
      } finally {
        close()
        owner.off('destroyed', close)
        if (active.get(owner)?.controller === controller) active.delete(owner)
      }
    },
    start(owner: WebContents, input: unknown) {
      return (run: { id: string }) => {
        const page = pages.get(owner)
        const ticket = isRecord(input) && input.ticket
        const prior = isRecord(ticket) && page?.tickets.find(t => t.uuid === ticket.uuid && t.id === ticket.id && t.url === ticket.url)
        if (!prior || !page || !isRecord(input) || input.member !== page.member || input.activeSession !== page.activeSession ||
            input.projectUrl !== page.project || input.linearUrl !== page.linear)
          throw new Error('Reopen the project and refresh tickets before starting.')
        const { id, key } = source(db, page.member, page.activeSession, page.project, page.linear)
        const reader = binding(db, id)
        if (reader?.generation !== page.generation || !reader.provider || !readerEnabled(db, reader.provider))
          throw new Error('Refresh the project connection before starting.')
        // A creator can be recorded while the draft is open.
        const current: ProjectTicket = { ...prior, sessions: [] }
        ticketSessions(db, id, page.linear, [current])
        const target = linearKey(page.linear)
        // Refreshing Tickets can replace the cached page while an earlier draft is open.
        if (prior.sessions.length || current.sessions.length || stmt(db, `SELECT 1 FROM project_ticket_starts s
          JOIN runs r ON r.id=s.run_id WHERE s.project_id=? AND s.linear_key=? AND s.issue_uuid=?
          AND (r.native_ref IS NOT NULL OR r.status IN ('starting','running')) LIMIT 1`).get(id, target, prior.uuid))
          throw new Error('A session already started for this ticket. Refresh the project.')
        stmt(db, 'INSERT INTO project_ticket_starts(run_id, project_id, linear_key, issue_uuid, source_key) VALUES(?,?,?,?,?)')
          .run(run.id, id, target, prior.uuid, key)
      }
    },
  }
}
