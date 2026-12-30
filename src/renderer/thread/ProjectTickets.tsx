import { Button, Input, Text } from '@orbit/design-system'
import { ChevronDown, ChevronRight, ExternalLink, RefreshCw } from 'lucide-react'
import { memo, useEffect, useMemo, useState, type MutableRefObject } from 'react'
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

export const ProjectTickets = memo(function ProjectTickets({ bridge, board, active, projectId, member, activeSession,
  projectUrl, linearUrl, start, onSession }: Pick<PanelProject, 'bridge' | 'board' | 'active'> & {
  projectId: string; member: string; activeSession: string; projectUrl: string; linearUrl: string
  start: TicketStartRef; onSession(ref: SessionRef): void
}) {
  const [open, setOpen] = useState(true)
  const [revision, refresh] = useState(0)
  const [denied, setDenied] = useState(false)
  const [reader, setReader] = useState<ProjectReader>()
  const [page, setPage] = useState<ProjectTicket[] | null>()
  const [filter, setFilter] = useState('')
  const [warning, setWarning] = useState('')
  const read = bridge.links?.projectTickets
  const visible = active && open
  useEffect(() => {
    if (!visible || denied || !linearUrl || !read) return
    let live = true
    const token = crypto.randomUUID()
    setPage(undefined)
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
    const unsubscribe = bridge.onChange(event => {
      if (event.kind !== 'sessionProjects' || !event.ticketUuid || !event.projectIds.includes(projectId)) return
      setPage(old => old?.map(t => t.uuid === event.ticketUuid && !t.sessions.includes(event.url)
        ? { ...t, sessions: [...t.sessions, event.url] } : t) ?? old)
    })
    return () => {
      unsubscribe()
      live = false
      void bridge.links?.stopProjectTickets?.(token).catch(() => {})
    }
  }, [bridge, visible, denied, read, member, activeSession, projectId, projectUrl, linearUrl, revision])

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
  return <section className={styles.others} aria-label="Linear tickets">
    <div className={styles.header}>
      <button type="button" className={styles.heading} aria-expanded={open} onClick={() => setOpen(!open)}>
        <Text variant="body-emphasis-sm" as="span">Tickets</Text>
        <Text variant="body-xs" tone="secondary" as="span" className={styles.grow}>{page && tickets.length}{reader && (reader === 'codex' ? ' · via Codex' : ' · via Claude')}</Text>
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      </button>
      {open && <Button size="xs" hierarchy="ghost" iconOnly startIcon={<RefreshCw />} aria-label="Refresh tickets"
        disabled={page === undefined || denied} onClick={() => refresh(r => r + 1)} />}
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
        return <details key={uuid} className={styles.ticket}>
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
              id: row.id, title: rowTitle(row), look: sideLook(placement), latestLine: null, lastActivityAt: null,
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
