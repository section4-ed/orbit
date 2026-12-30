import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { WebContents } from 'electron'
import { sessionRefKey } from '../../shared/board'
import { AccessError } from '../plugins/connector'
import { isRecord } from '../../shared/guards'
import type { ProjectTicket } from '../../shared/linkedWork'
import { parseOrbitUrl, sessionLink } from '../../shared/orbitLinks'
import { isCliProvider, isProvider } from '../../shared/types'
import { linearKey } from '../projectInputs'
import { ticketsForSession } from '../store/tickets'
import { availableProjectSession, projectForSession } from '../store/nativeProjects'
import { stmt } from '../store/sqlite'
import { issueWorkspace } from './parse'
import { connectorRestriction } from './policy'
import { projectRead, projectFromTicket, readProject, type ProjectReaders } from './projectReader'

function source(db: DatabaseSync, member: string, activeSession: string, project: string, linear: string) {
  const session = typeof activeSession === 'string' && parseOrbitUrl(activeSession)
  const target = projectForSession(db, member, project)
  if (!session || (activeSession !== member && !availableProjectSession(db, activeSession)) || !target?.linearUrl || target.linearUrl !== linear ||
      (session.provider !== 'codex' && session.provider !== 'claude'))
    throw new Error('Check project membership and Linear access.')
  for (const url of new Set([member, activeSession])) {
    const ref = parseOrbitUrl(url)
    if (!ref || !isCliProvider(ref.provider) ||
        connectorRestriction(db, { provider: ref.provider, nativeRef: ref.ref }, '')?.blocks('linear'))
      throw new Error('Linear access is restricted.')
  }
  return { provider: session.provider, id: target.id, key: sessionRefKey(session.provider, session.ref) } as const
}

// Match a confirmed creator or an explicit ticket start. Looking up a ticket or
// mentioning its key never assigns it to the session that happened to read it.
export function ticketSessions(db: DatabaseSync, projectId: string, linear: string, tickets: ProjectTicket[]) {
  const key = linearKey(linear)
  const workspace = key.split('/')[0]
  const byUuid = new Map(tickets.map(t => [t.uuid, t]))
  const rows = stmt(db, `WITH requested AS (
    SELECT value->>'uuid' AS uuid, value->>'id' AS id FROM json_each(?)
  )
  SELECT q.uuid, s.provider, s.native_ref, t.url, t.uuid AS saved FROM requested q
    JOIN session_tickets s ON s.ticket_id=q.id JOIN linear_tickets t ON t.id=q.id
  UNION ALL
  SELECT s.issue_uuid, r.provider, r.native_ref, NULL, s.issue_uuid FROM project_ticket_starts s
    JOIN runs r ON r.id=s.run_id WHERE s.project_id=? AND s.linear_key=? AND r.native_ref IS NOT NULL`)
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

class Declined extends Error {
  constructor() { super('Linear declined this project read.') }
}

export function projectTicketPanel(db: DatabaseSync, readers?: ProjectReaders) {
  type Page = { member: string; activeSession: string; project: string; linear: string; tickets: ProjectTicket[] }
  const denied = new Set<string>()
  const pages = new WeakMap<WebContents, Page>()
  const active = new WeakMap<WebContents, { token: string; controller: AbortController }>()
  // Before identity is known, stop retrying in this process. After verification,
  // remember a refusal across restarts without storing connector credentials.
  async function permitted<T>(provider: string, destination: string, signal: AbortSignal,
    run: (verified: (account: string) => void) => Promise<T>) {
    const scope = JSON.stringify([provider, destination])
    if (denied.has(scope)) throw new Declined()
    let fingerprint: string | undefined
    try {
      return await run(account => {
        fingerprint = createHash('sha256').update(JSON.stringify([scope, account])).digest('hex')
        if (stmt(db, 'SELECT 1 FROM project_read_refusals WHERE scope=?').get(fingerprint)) throw new Declined()
      })
    } catch (error) {
      if (signal.aborted || !((error instanceof AccessError && error.kind === 'denied' && !error.itemOnly) ||
          (error instanceof Error && error.message === 'denied'))) throw error
      if (fingerprint) stmt(db, 'INSERT OR IGNORE INTO project_read_refusals(scope) VALUES(?)').run(fingerprint)
      else denied.add(scope)
      throw new Declined()
    }
  }
  return {
    async find(member: string, id: string) {
      const session = typeof member === 'string' && parseOrbitUrl(member)
      if (!readers || !session || (session.provider !== 'codex' && session.provider !== 'claude')) throw new Error('Use Codex or Claude.')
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
        return await permitted(provider, 'ticket/' + issueWorkspace(url, id) + '/' + id, signal, verified =>
          projectRead(readers, provider, read => projectFromTicket(id, url, read, verified), signal, check))
      } catch (error) {
        if (error instanceof Declined) throw error
        throw new Error('Could not verify a Linear project for this ticket.')
      } finally { stop.abort() }
    },
    stop(owner: WebContents, token: string) {
      const current = active.get(owner)
      if (current && current.token === token) current.controller.abort()
    },
    async list(owner: WebContents, member: string, activeSession: string, project: string, linear: string, token: string) {
      active.get(owner)?.controller.abort()
      pages.delete(owner)
      const controller = new AbortController()
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)])
      active.set(owner, { token, controller })
      const close = () => controller.abort()
      owner.once('destroyed', close)
      const check = () => {
        signal.throwIfAborted()
        return source(db, member, activeSession, project, linear)
      }
      try {
        const { provider, id } = check()
        if (!readers) throw new Error()
        const tickets = await permitted(provider, 'issues/' + linearKey(linear), signal, verified =>
          projectRead(readers, provider, read => readProject(linear, read, verified), signal, check))
        check()
        ticketSessions(db, id, linear, tickets)
        pages.set(owner, { member, activeSession, project, linear, tickets })
        return tickets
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
        const starts = stmt(db, `SELECT r.native_ref, r.provider FROM project_ticket_starts s JOIN runs r ON r.id=s.run_id
          WHERE s.project_id=? AND s.linear_key=? AND s.issue_uuid=?
          AND (r.native_ref IS NOT NULL OR r.status IN ('starting','running'))`)
          .all(id, linearKey(page.linear), prior.uuid)
        if (starts.some(row => !isProvider(row.provider) || typeof row.native_ref !== 'string' ||
            !prior.sessions.includes(sessionLink(row.provider, row.native_ref)))) throw new Error('A session already started for this ticket. Refresh the project.')
        stmt(db, 'INSERT INTO project_ticket_starts(run_id, project_id, linear_key, issue_uuid, source_key) VALUES(?,?,?,?,?)')
          .run(run.id, id, linearKey(page.linear), prior.uuid, key)
      }
    },
  }
}
