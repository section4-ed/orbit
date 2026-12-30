import { Button, Text } from '@orbit/design-system'
import { ChevronDown, ChevronRight, Folder, Link2 } from 'lucide-react'
import { memo, useCallback, useMemo, useState, type ReactNode } from 'react'
import { activityAt, familyMembers, rowTitle, type SessionFamily } from '../../shared/outside'
import type { SessionRef } from '../../shared/thread'
import { projectLabel } from '../links/useProjectSearch'
import { SearchButton } from '../search/SearchButton'
import { useNow } from '../state/useNow'
import { Group, Row, type PanelGroup, type PanelRow } from './ConversationPanel'
import { sideLook } from './sessionLook'
import { ProjectTickets, type TicketStartRef } from './ProjectTickets'
import type { PanelProject } from './useSessionProjects'
import styles from './ConversationPanel.module.css'

type Family = { parent: PanelRow; children: PanelRow[] }

function peerRows(family: SessionFamily): Family {
  const [parent, ...children] = familyMembers(family).map(({ row, placement }, i) => ({
    id: row.id,
    title: rowTitle(row),
    look: sideLook(placement),
    lastActivityAt: activityAt(row),
    latestLine: null,
    kindLabel: i ? 'Side session of ' + rowTitle(family.row) : 'Project session',
  }))
  return { parent: parent!, children }
}

function ProjectHeader({ project, action, openExternal, children }: {
  project: PanelProject; action?: ReactNode; openExternal(url: string): Promise<void>; children: ReactNode
}) {
  const [failed, setFailed] = useState<string>()
  const linear = project.selected?.native?.linearUrl
  const { projects, selected, choose } = project
  const label = (p: typeof projects[number]) => p.native ? projectLabel(p.native, projects) : p.name
  if (!selected) return (
    <div className={styles.projectHeader}>
      <div className={styles.header}>
        <Text variant="body-emphasis-md" as="span" className={styles.grow}>Session details</Text>
        {action}
        {children}
      </div>
    </div>
  )
  return (
    <div className={styles.projectHeader}>
      <div className={styles.header}>
        {action ?? <Folder size={16} aria-hidden />}
        <div className={styles.projectTitle} title={label(selected)}>
          <Text variant="body-emphasis-md" as="span" tone="inherit" className={styles.title}>{label(selected)}</Text>
          {projects.length > 1 && <>
            <ChevronDown size={14} aria-hidden />
            <select aria-label="Project" value={selected.id} onChange={e => choose(e.target.value)}>
              {projects.map(p => <option key={p.id} value={p.id}>{[label(p), ...p.context].join(' · ')}</option>)}
            </select>
          </>}
        </div>
        {children}
      </div>
      {selected.native && <div className={styles.projectDetail}>
        <Text variant="body-xs" tone="secondary" as="span">Orbit project</Text>
        {linear && <Button size="xs" hierarchy="ghost" startIcon={<Link2 />} title={linear}
          onClick={() => {
            setFailed(undefined)
            void openExternal(linear).catch(() => setFailed(linear))
          }}>Linear</Button>}
        {linear && linear === failed && <span role="alert">Couldn’t open link.</span>}
      </div>}
      {selected.context.length > 0 && (
        <Text variant="body-xs" tone="secondary" as="span" className={styles.context}>{selected.context.join(' · ')}</Text>
      )}
    </div>
  )
}

function Disclosure({ parent, rows, open, toggle }: {
  parent: PanelRow; rows: PanelRow[]; open: boolean; toggle(id: string): void
}) {
  if (!rows.length) return null
  const needs = rows.filter(row => row.look === 'needs_you').length
  const working = rows.filter(row => row.look === 'working').length
  const count = rows.length === 1 ? '1 child' : rows.length + ' children'
  const summary = needs ? needs + ' needs you' : working ? working + ' working' : ''
  const Chevron = open ? ChevronDown : ChevronRight
  return (
    <button type="button" className={styles.disclosure} aria-expanded={open} onClick={() => toggle(parent.id)}
      aria-label={`${open ? 'Collapse' : 'Expand'} ${parent.title}, ${count}${!open && summary ? ', ' + summary : ''}`}>
      <Chevron size={14} aria-hidden />
      <Text variant="body-xs" tone="inherit" as="span" className={styles.grow}>{count}</Text>
      {!open && summary && <Text variant="body-xs" as="span" tone="inherit" className={needs ? styles.needs : undefined}>{summary}</Text>}
    </button>
  )
}

const Peer = memo(function Peer({ family, open, toggle, now, onSession }: {
  family: SessionFamily; open: boolean; toggle(id: string): void; now: number; onSession(ref: SessionRef): void
}) {
  const { parent, children } = useMemo(() => peerRows(family), [family])
  const onOpen = useCallback((id: string | null) => {
    const row = id === family.row.id ? family.row : family.children.find(c => c.row.id === id)?.row
    if (row) onSession({ type: row.kind, id: row.id })
  }, [family, onSession])
  return (
    <section className={styles.peer} aria-label={parent.title}>
      <ul className={styles.rows}>
        <Row row={parent} open={false} now={now} onOpen={onOpen} />
      </ul>
      <Disclosure parent={parent} rows={children} open={open} toggle={toggle} />
      {open && <ul className={styles.rows}>
        {children.map(row => <Row key={row.id} row={row} open={false} now={now} onOpen={onOpen} />)}
      </ul>}
    </section>
  )
})

export function ProjectPanel({ ticketStart, project, outputs, top, groups, selected, onOpen, onSession, projectAction, openExternal, close }: {
  ticketStart: TicketStartRef
  project: PanelProject
  outputs: ReactNode
  top: Pick<SessionFamily, 'row' | 'ownPlacement'>
  groups: PanelGroup[]
  selected: string | null
  onOpen(id: string | null): void
  onSession(ref: SessionRef): void
  openExternal(url: string): Promise<void>
  projectAction?: ReactNode
  close: ReactNode
}) {
  const now = useNow(30_000)
  const [folded, setFolded] = useState(false)
  const { peers, isOpen, toggle } = project
  const parent: PanelRow = {
    id: top.row.id, title: rowTitle(top.row), look: sideLook(top.ownPlacement), lastActivityAt: null, latestLine: null,
  }
  const open = isOpen(parent.id)
  const visible = useMemo(() => groups.filter(g => g.rows.length).map(group => ({
    ...group, rows: group.rows.map(({ mark, ...row }) => ({ ...row, kindLabel: mark?.label ?? 'Read-only subagent' })),
  })), [groups])
  const rows = visible.flatMap(group => group.rows)
  const destinations = useMemo(() => {
    const map = new Map<string, SessionRef>()
    for (const peer of peers) {
      for (const { row } of familyMembers(peer)) map.set(row.id, { id: row.id, type: row.kind })
    }
    return map
  }, [peers])
  const openPeer = useCallback((id: string | null) => {
    const ref = id && destinations.get(id)
    if (ref) onSession(ref)
  }, [destinations, onSession])
  const searchRows = useMemo(() => peers.flatMap(family => {
    const { parent, children } = peerRows(family)
    return [parent, ...children].map(row => ({ ...row, id: 'peer:' + row.id }))
  }), [peers])

  return (
    <aside className={`${styles.panel} ${styles.project}`} aria-label={project.selected ? 'Project sessions' : 'Session details'}>
      <ProjectHeader project={project} action={projectAction} openExternal={openExternal}>
        <SearchButton scope={{
          project: project.selected?.name,
          parent: parent.title,
          rows: [...rows, ...searchRows],
          open(id) {
            if (id?.startsWith('peer:')) return openPeer(id.slice(5))
            if (id && !open) toggle(parent.id)
            onOpen(id)
          },
        }} />
        {close}
      </ProjectHeader>
      <div className={styles.pinned}>
        <ul className={styles.rows}>
          <Row row={parent} open={selected === null} now={now} onOpen={() => onOpen(null)} />
        </ul>
        <Disclosure parent={parent} rows={rows} open={open} toggle={toggle} />
      </div>
      <div className={styles.scroll} key={(project.selected?.id ?? '') + ':' + parent.id}>
        {outputs}
        {open && rows.length > 0 && <div className={styles.groups}>
          {visible.map(group => <Group key={group.label} group={group} openId={selected} now={now} onOpen={onOpen} />)}
        </div>}
        {project.target && project.selected?.native?.linearUrl && <ProjectTickets
          key={project.target.url + project.selected.url + project.selected.native.linearUrl}
          active={project.active} bridge={project.bridge} board={project.board} projectId={project.selected.id}
          member={project.selected.url} activeSession={project.target.url}
          projectUrl={project.selected.native.url} linearUrl={project.selected.native.linearUrl}
          start={ticketStart} onSession={onSession} />}
        {(peers.length > 0 || project.more) && <section className={styles.others}>
          <button type="button" className={styles.heading} aria-expanded={!folded} onClick={() => setFolded(!folded)}>
            <Text variant="body-emphasis-sm" as="span" tone="inherit">Other project sessions</Text>
            <Text variant="body-xs" as="span" tone="tertiary" className={styles.grow}>{peers.length}{project.more && !project.failed ? '+' : ''}</Text>
            {folded ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
          </button>
          {!folded && <>
            {peers.map(family => <Peer key={family.row.id} family={family} open={isOpen(family.row.id)}
              toggle={toggle} now={now} onSession={onSession} />)}
            {project.more && <button type="button" className={styles.disclosure} onClick={project.more}>
              {project.failed ? 'Try again' : 'Show more'}
            </button>}
          </>}
        </section>}
      </div>
    </aside>
  )
}
