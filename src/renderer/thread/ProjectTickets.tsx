import { Button, Input, Text } from '@orbit/design-system'
import { ChevronRight, ExternalLink, RefreshCw } from 'lucide-react'
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import { HIDDEN_KEY } from '../../shared/agents'
import { PROVIDER_NAME } from '../../shared/providerNames'
import { rowUrl } from '../../shared/board'
import type { ProjectReader, ProjectTicket, ProjectTicketStart } from '../../shared/linkedWork'
import { familyMembers, rowTitle } from '../../shared/outside'
import type { SessionRef } from '../../shared/thread'
import type { OutsideRow } from '../../shared/types'
import { Row } from './ConversationPanel'
import { sideLook } from './sessionLook'
import { usePeers, type PanelProject } from './useSessionProjects'
import styles from './ConversationPanel.module.css'
import ticketStyles from './ProjectTickets.module.css'

export type TicketStartRef = MutableRefObject<((start: ProjectTicketStart) => void) | null>
const empty: ProjectTicket[] = []
const sessionCount = (count: number) => count === 1 ? '1 session' : `${count} sessions`
const issueCount = (count: number) => count === 1 ? '1 issue' : `${count} issues`

export const ProjectTickets = memo(function ProjectTickets({ bridge, board, active, shown, projectId, member, activeSession,
  projectUrl, linearUrl, start, onSession, onInspect }: Pick<PanelProject, 'bridge' | 'board' | 'active'> & {
  shown: boolean; projectId: string; member: string; activeSession: string; projectUrl: string; linearUrl: string
  start: TicketStartRef; onSession(ref: SessionRef): void
  onInspect?(row: OutsideRow, trigger: HTMLButtonElement): void
}) {
  const scroller = useRef<HTMLElement>(null)
  const position = useRef(0)
  const expanded = useRef(new Set<string>())
  const [denied, setDenied] = useState(false)
  const [reader, setReader] = useState<ProjectReader>()
  const [page, setPage] = useState<ProjectTicket[] | null>()
  const [filter, setFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const [coverageFilter, setCoverageFilter] = useState('')
  const [warning, setWarning] = useState('')
  const visible = active && shown
  const read = bridge.links?.projectTickets
  useLayoutEffect(() => {
    if (visible && page && scroller.current) scroller.current.scrollTop = position.current
  }, [visible, page])
  // A completed page also validates the pending ticket draft in the main process.
  // Reuse it across drawer tabs. A covered session must revalidate on return.
  useEffect(() => {
    if (!active) {
      if (!denied) setPage(undefined)
      return
    }
    if (denied) return
    return bridge.onChange(event => {
      if (event.kind === 'settings' && event.key === HIDDEN_KEY) {
        setPage(undefined)
        return
      }
      if (event.kind !== 'sessionProjects' || !event.ticketUuid || !event.projectIds.includes(projectId)) return
      setPage(old => old?.map(t => t.uuid === event.ticketUuid && !t.sessions.includes(event.url)
        ? { ...t, sessions: [...t.sessions, event.url] } : t) ?? old)
    })
  }, [bridge, active, denied, projectId])
  useEffect(() => {
    if (!visible || page !== undefined || denied || !linearUrl || !read) return
    let live = true
    const token = crypto.randomUUID()
    setReader(undefined)
    setWarning('')
    queueMicrotask(() => {
      if (live) void read(member, activeSession, projectUrl, linearUrl, token).then(
        result => {
          if (!live) return
          setReader(result.reader)
          setPage(result.tickets)
        },
        error => {
          if (!live) return
          setDenied(String(error).includes('Linear declined'))
          setPage(null)
        },
      )
    })
    return () => {
      live = false
      void bridge.links?.stopProjectTickets?.(token).catch(() => {})
    }
  }, [bridge, visible, page, denied, read, member, activeSession, projectUrl, linearUrl])

  const tickets = page ?? empty
  const urls = useMemo(() => tickets.flatMap(t => t.sessions), [tickets])
  const families = usePeers(visible ? board : undefined, urls)
  const sessions = useMemo(() => {
    const byUrl = new Map<string, ReturnType<typeof familyMembers>[number]>()
    for (const family of families) for (const item of familyMembers(family)) {
      const url = rowUrl(item.row)
      if (url) byUrl.set(url, item)
    }
    return byUrl
  }, [families])
  const query = filter.toLowerCase().trim()
  const { parents, statuses } = useMemo(() => ({
    parents: new Map(tickets.map(t => [t.uuid, t.id])),
    statuses: [...new Set(tickets.map(t => t.status))].sort((a, b) => a.localeCompare(b)),
  }), [tickets])
  const { issues, linkedCount, unavailableCount } = useMemo(() => {
    let linkedCount = 0
    let unavailableCount = 0
    const issues = tickets.map(ticket => {
      const linked = ticket.sessions.flatMap(link => sessions.get(link) ?? [])
      const unavailable = ticket.sessions.length - linked.length
      if (ticket.sessions.length) linkedCount++
      if (unavailable) unavailableCount++
      return { ticket, linked, unavailable }
    })
    return { issues, linkedCount, unavailableCount }
  }, [tickets, sessions])
  const rows = useMemo(() => issues.filter(({ ticket: t }) =>
    (!statusFilter || '=' + t.status === statusFilter) &&
    (!coverageFilter || (t.sessions.length ? 'linked' : 'unlinked') === coverageFilter) &&
    (!query || [t.id, t.title, t.status, t.parent && parents.get(t.parent)].some(value => value?.toLowerCase().includes(query))),
  ), [issues, parents, statusFilter, coverageFilter, query])
  const filtered = !!(query || statusFilter || coverageFilter)
  if (!read || !linearUrl) return null
  return <section ref={scroller} className={styles.ticketList} aria-label="Linear tickets"
    onScroll={event => { if (visible && page) position.current = event.currentTarget.scrollTop }}>
    <div className={styles.header}>
      <Text variant="body-xs" tone="secondary" as="span" className={styles.grow}>
        {page && <>{issueCount(tickets.length)} visible in this project
          {reader && (reader === 'codex' ? ' · via Codex' : ' · via Claude')}
        </>}
      </Text>
      <Button size="xs" hierarchy="ghost" iconOnly startIcon={<RefreshCw />} aria-label="Refresh tickets"
        disabled={page === undefined || denied} onClick={() => setPage(undefined)} />
    </div>
    {visible && <>
      {!page && <Text variant="body-sm" tone="secondary" role="status">{denied ? 'Linear declined this project read.' : page === null
        ? 'Tickets unavailable. Check the project’s Linear account and workspace. Run Refresh tickets after reconnecting.' : 'Loading tickets…'}</Text>}
      {page && !tickets.length && <Text variant="body-sm" tone="secondary" role="status">This connection returned no project tickets.</Text>}
      {!!tickets.length && <>
        {(tickets.length > 6 || filter) && <Input type="search" aria-label="Filter tickets" placeholder="Filter tickets"
          value={filter} onChange={e => setFilter(e.target.value)} />}
        <div className={ticketStyles.filters} role="group" aria-label="Ticket filters">
          <select aria-label="Ticket status" value={statusFilter} onChange={event => setStatusFilter(event.target.value)}>
            <option value="">All statuses</option>
            {statusFilter && !statuses.includes(statusFilter.slice(1)) &&
              <option value={statusFilter}>{statusFilter.slice(1) || 'No status'}</option>}
            {statuses.map(status => <option key={status} value={'=' + status}>{status || 'No status'}</option>)}
          </select>
          <select aria-label="Session coverage" value={coverageFilter} onChange={event => setCoverageFilter(event.target.value)}>
            <option value="">All session links</option>
            <option value="linked">Linked issues</option>
            <option value="unlinked">Unlinked issues</option>
          </select>
        </div>
        <div className={ticketStyles.counts} role="status">
          <Text variant="body-xs" tone="secondary">On this Mac · {issueCount(linkedCount)} linked · {tickets.length - linkedCount} unlinked
            {unavailableCount > 0 && ` · ${unavailableCount} with unavailable sessions`}
          </Text>
          {filtered && <Text variant="body-xs" tone="secondary">Showing {rows.length} of {tickets.length} issues</Text>}
          {filtered && !rows.length && <Text variant="body-sm" tone="secondary">No matching tickets.</Text>}
        </div>
      </>}
      {warning && <Text role="alert" variant="body-sm" tone="secondary">{warning}</Text>}
      {rows.map(({ ticket, linked, unavailable }) => {
        const { id, uuid, title, url, status, parent } = ticket
        const summary = unavailable
          ? `${linked.length ? `${sessionCount(linked.length)} · ` : ''}${sessionCount(unavailable)} unavailable`
          : linked.length ? sessionCount(linked.length) : 'Unlinked'
        return <details key={uuid} className={styles.ticket} open={expanded.current.has(uuid)}
          onToggle={event => {
            if (event.currentTarget.open) expanded.current.add(uuid)
            else expanded.current.delete(uuid)
          }}>
          <summary title={title}>
            <ChevronRight size={14} aria-hidden />
            <span>
              <Text as="span" variant="body-emphasis-sm">{id}</Text>
              <Text as="span" variant="body-xs" tone="secondary"> {status}</Text>
            </span>
            <Text as="span" variant="body-xs" tone={linked.length ? 'inherit' : 'secondary'} className={ticketStyles.coverage}>{summary}</Text>
            <Text as="span" variant="body-sm" tone="inherit" className={styles.ticketTitle}>{title}</Text>
          </summary>
          {parent && <Text variant="body-xs" tone="secondary">{parents.has(parent) ? `Subticket of ${parents.get(parent)}` : 'Parent issue unavailable'}</Text>}
          {!!linked.length && <ul className={styles.rows}>
            {linked.map(({ row, placement }) => <Row key={row.id} row={{
              id: row.id, title: rowTitle(row), look: sideLook({ ...placement, unseen: false }), latestLine: PROVIDER_NAME[row.provider], lastActivityAt: null,
            }} open={activeSession === rowUrl(row)} now={0} onOpen={() => onSession({ type: row.kind, id: row.id })}
              onInspect={onInspect && (trigger => onInspect(row, trigger))} />)}
          </ul>}
          <div className={styles.projectDetail}>
            <Button size="xs" hierarchy="ghost" startIcon={<ExternalLink />} onClick={() => {
              void bridge.openExternal(url).catch(() => setWarning('Could not open ' + id))
            }}>Open issue</Button>
            {!ticket.sessions.length && <Button size="xs" hierarchy="secondary" onClick={() => {
              if (!start.current) return setWarning('Finish the current draft or return to the conversation first.')
              setWarning('')
              start.current({ projectUrl, member, activeSession, linearUrl, ticket: { id, uuid, url } })
            }}>Start session</Button>}
          </div>
        </details>
      })}
    </>}
  </section>
})
