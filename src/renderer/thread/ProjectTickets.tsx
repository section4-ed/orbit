import { Button, Input, Text } from '@orbit/design-system'
import { ChevronRight, ExternalLink, RefreshCw } from 'lucide-react'
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import { HIDDEN_KEY } from '../../shared/agents'
import { PROVIDER_NAME } from '../../shared/providerNames'
import { rowUrl } from '../../shared/board'
import type { ProjectReader, ProjectTicket, ProjectTicketStart } from '../../shared/linkedWork'
import { familyMembers, rowTitle } from '../../shared/outside'
import type { SessionRef } from '../../shared/thread'
import { Row } from './ConversationPanel'
import { sideLook } from './sessionLook'
import { usePeers, type PanelProject } from './useSessionProjects'
import styles from './ConversationPanel.module.css'

export type TicketStartRef = MutableRefObject<((start: ProjectTicketStart) => void) | null>
const empty: ProjectTicket[] = []

export const ProjectTickets = memo(function ProjectTickets({ bridge, board, active, shown, projectId, member, activeSession,
  projectUrl, linearUrl, start, onSession }: Pick<PanelProject, 'bridge' | 'board' | 'active'> & {
  shown: boolean; projectId: string; member: string; activeSession: string; projectUrl: string; linearUrl: string
  start: TicketStartRef; onSession(ref: SessionRef): void
}) {
  const scroller = useRef<HTMLElement>(null)
  const position = useRef(0)
  const expanded = useRef(new Set<string>())
  const [denied, setDenied] = useState(false)
  const [reader, setReader] = useState<ProjectReader>()
  const [page, setPage] = useState<ProjectTicket[] | null>()
  const [filter, setFilter] = useState('')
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
  const { rows, parents } = useMemo(() => {
    const parents = new Map(tickets.map(t => [t.uuid, t.id]))
    const rows = tickets.filter(t => !query || [t.id, t.title, t.status, t.parent && parents.get(t.parent)]
      .some(value => value?.toLowerCase().includes(query)))
    return { rows, parents }
  }, [tickets, query])
  if (!read || !linearUrl) return null
  return <section ref={scroller} className={styles.ticketList} aria-label="Linear tickets"
    onScroll={event => { if (visible && page) position.current = event.currentTarget.scrollTop }}>
    <div className={styles.header}>
      <Text variant="body-xs" tone="secondary" as="span" className={styles.grow}>
        {page && (tickets.length === 1 ? '1 issue' : tickets.length + ' issues')}{reader && (reader === 'codex' ? ' · via Codex' : ' · via Claude')}
      </Text>
      <Button size="xs" hierarchy="ghost" iconOnly startIcon={<RefreshCw />} aria-label="Refresh tickets"
        disabled={page === undefined || denied} onClick={() => setPage(undefined)} />
    </div>
    {visible && <>
      {!page && <Text variant="body-sm" tone="secondary" role="status">{denied ? 'Linear declined this project read.' : page === null
        ? 'Tickets unavailable. Check the project’s Linear account and workspace. Run Refresh tickets after reconnecting.' : 'Loading tickets…'}</Text>}
      {page && !tickets.length && <Text variant="body-sm" tone="secondary">No tickets in this project.</Text>}
      {(tickets.length > 6 || filter) && <Input type="search" aria-label="Filter tickets" placeholder="Filter tickets"
        value={filter} onChange={e => setFilter(e.target.value)} />}
      {query && page && !rows.length && <Text variant="body-sm" tone="secondary">No matching tickets.</Text>}
      {warning && <Text role="alert" variant="body-sm" tone="secondary">{warning}</Text>}
      {rows.map(ticket => {
        const { id, uuid, title, url, status, parent } = ticket
        const linked = ticket.sessions.flatMap(link => sessions.get(link) ?? [])
        const summary = linked.length ? linked.length === 1 ? '1 session' : linked.length + ' sessions' : 'Unlinked'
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
            <Text as="span" variant="body-xs" tone={linked.length ? 'inherit' : 'secondary'}>{summary}</Text>
            <Text as="span" variant="body-sm" tone="inherit" className={styles.ticketTitle}>{title}</Text>
          </summary>
          {parent && parents.has(parent) && <Text variant="body-xs" tone="secondary">Subticket of {parents.get(parent)}</Text>}
          {!!linked.length && <ul className={styles.rows}>
            {linked.map(({ row, placement }) => <Row key={row.id} row={{
              id: row.id, title: rowTitle(row), look: sideLook(placement), latestLine: PROVIDER_NAME[row.provider], lastActivityAt: null,
            }} open={activeSession === rowUrl(row)} now={0} onOpen={() => onSession({ type: row.kind, id: row.id })} />)}
          </ul>}
          <div className={styles.projectDetail}>
            <Button size="xs" hierarchy="ghost" startIcon={<ExternalLink />} onClick={() => {
              void bridge.openExternal(url).catch(() => setWarning('Could not open ' + id))
            }}>Open issue</Button>
            {!linked.length && <Button size="xs" hierarchy="secondary" onClick={() => {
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
