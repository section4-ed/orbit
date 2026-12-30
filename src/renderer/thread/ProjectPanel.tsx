import { Button, Text } from '@orbit/design-system'
import { ChevronDown, ChevronRight, Folder, Link2 } from 'lucide-react'
import { memo, useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { activityAt, familyMembers, isLive, rowTitle, type SessionFamily } from '../../shared/outside'
import type { SessionRef } from '../../shared/thread'
import { projectLabel } from '../links/useProjectSearch'
import { SearchButton } from '../search/SearchButton'
import { useNow } from '../state/useNow'
import { Group, Row, type PanelGroup, type PanelRow } from './ConversationPanel'
import { sideLook } from './sessionLook'
import { ProjectTickets, type TicketStartRef } from './ProjectTickets'
import { PROVIDER_NAME } from '../../shared/providerNames'
import { rovingFocus } from '../tabs/rovingFocus'
import { ProjectActivity, projectState } from './ProjectActivity'
import { ProjectInspection } from './ProjectInspection'
import { ProjectContext } from './ProjectContext'
import { ProjectRuns } from './ProjectRuns'
import { ProjectResize } from './ProjectResize'
import { stepLine } from './toolViews'
import { projectTabs, type PanelProject } from './useSessionProjects'
import styles from './ConversationPanel.module.css'

type Family = { parent: PanelRow; children: PanelRow[] }

export function sessionRow(row: SessionFamily['row'], placement: SessionFamily['ownPlacement']): PanelRow {
  const state = projectState(row, placement)
  const ticket = row.provider !== 'dot' && row.tickets?.find(t => t.url)?.id
  return {
    id: row.id, session: row, attention: state.attention ? state.label ?? undefined : undefined,
    title: rowTitle(row),
    look: sideLook({ ...placement, unseen: false }),
    lastActivityAt: activityAt(row),
    sourceLabel: [PROVIDER_NAME[row.provider], ticket, state.label].filter(Boolean).join(' · '),
    latestLine: isLive(placement) ? (stepLine(row.provider, row.step ?? null, true)?.line ?? null) : null,
  }
}

function peerRows(family: SessionFamily): Family {
  const [parent, ...children] = familyMembers(family).map(({ row, placement }, i) => ({
    ...sessionRow(row, placement),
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
        {linear && <Button size="xs" hierarchy="ghost" iconOnly aria-label="Linear" startIcon={<Link2 />} title={linear}
          onClick={() => {
            setFailed(undefined)
            void openExternal(linear).catch(() => setFailed(linear))
          }} />}
        {children}
      </div>
      {linear && linear === failed && <span role="alert">Couldn’t open link.</span>}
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

const Peer = memo(function Peer({ family, open, toggle, now, onSession, inspect }: {
  inspect: PanelProject['inspect']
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
        <Row row={parent} open={false} now={now} onOpen={onOpen} onInspect={trigger => inspect(family.row, trigger)} />
      </ul>
      <Disclosure parent={parent} rows={children} open={open} toggle={toggle} />
      {open && <ul className={styles.rows}>
        {children.map(row => <Row key={row.id} row={row} open={false} now={now} onOpen={onOpen}
          onInspect={trigger => inspect(row.session!, trigger)} />)}
      </ul>}
    </section>
  )
})

// Keep per-session relationship reads out of the initial project context load.
function WorkflowHistory({ project, onSession }: { project: PanelProject; onSession(ref: SessionRef): void }) {
  const [open, setOpen] = useState(false)
  if (!project.bridge.portable || !project.bridge.links?.list) return null
  return <details className={styles.history} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><Text variant="body-emphasis-sm" as="span">Managed workflows</Text></summary>
    {open && <ProjectRuns project={project} onSession={onSession} />}
  </details>
}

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
  const { inspecting, inspect } = project
  const showSessions = project.active && project.tab === 'Sessions' && !inspecting
  const now = useNow(30_000, showSessions)
  const panel = useRef<HTMLElement>(null)
  const restore = useRef<HTMLButtonElement>()
  useLayoutEffect(() => {
    const button = restore.current
    if (!button || inspecting) return
    restore.current = undefined
    const drawer = panel.current
    const fallback = drawer?.querySelector<HTMLButtonElement>('[role=tab][aria-selected=true]')
    const match = Array.from(drawer?.querySelectorAll<HTMLButtonElement>('[data-inspect-id]') ?? [])
      .find(b => b.dataset.inspectId === button.dataset.inspectId && !b.closest('[hidden]'))
    const target = button.isConnected ? button : match ?? fallback
    target?.focus({ preventScroll: true })
  }, [inspecting])
  const [folded, setFolded] = useState(false)
  const { peers, isOpen, toggle, tab, selectTab } = project
  const prefix = useId()
  const parent = sessionRow(top.row, top.ownPlacement)
  const open = isOpen(parent.id)
  const visible = useMemo(() => groups.filter(g => g.rows.length).map(group => ({
    ...group, rows: group.rows.map(({ mark, ...row }) => ({
      ...row, look: row.look === 'ready_to_review' ? 'ready' as const : row.look,
      kindLabel: mark?.label ?? 'Read-only subagent',
    })),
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
    <aside ref={panel} id={prefix} className={`${styles.panel} ${styles.project}`} aria-label={project.selected ? 'Project sessions' : 'Session details'}>
      {project.selected && <ProjectResize drawerId={prefix} />}
      <ProjectHeader project={project} action={projectAction} openExternal={openExternal}>
        {tab === 'Sessions' && !inspecting && <SearchButton scope={{
          project: project.selected?.name,
          parent: parent.title,
          rows: [...rows, ...searchRows],
          open(id) {
            if (id?.startsWith('peer:')) return openPeer(id.slice(5))
            if (id && !open) toggle(parent.id)
            onOpen(id)
          },
        }} />}
        {close}
      </ProjectHeader>
      {inspecting && project.active && <ProjectInspection project={project} row={inspecting.row}
        back={() => { restore.current = inspecting.trigger; project.back() }}
        open={ref => { project.back(); onSession(ref) }} />}
      {project.selected && !inspecting && <div role="tablist" aria-label="Project views" className={styles.views} onKeyDown={rovingFocus}>
        {projectTabs.map(name => <button type="button" role="tab" key={name} className={styles.view}
          id={prefix + name} aria-controls={prefix + name + '-panel'} aria-selected={tab === name}
          tabIndex={tab === name ? 0 : -1} onClick={() => selectTab(name)}>
          <Text as="span" variant="body-emphasis-sm" tone="inherit">{name}</Text>
        </button>)}
      </div>}
      <div className={styles.sessionPane} hidden={tab !== 'Sessions' || !!inspecting} role={project.selected ? 'tabpanel' : undefined}
        id={prefix + 'Sessions-panel'} aria-labelledby={project.selected ? prefix + 'Sessions' : undefined}>
        {project.selected && showSessions && <ProjectActivity key={project.selected.id} top={top}
          groups={groups} project={project} onSession={onSession} />}
        <div className={styles.pinned}>
          <ul className={styles.rows}>
            <Row row={parent} open={selected === null} now={now} onOpen={() => onOpen(null)}
              onInspect={project.selected ? trigger => inspect(top.row, trigger) : undefined} />
          </ul>
          <Disclosure parent={parent} rows={rows} open={open} toggle={toggle} />
        </div>
        <div className={styles.scroll} key={(project.selected?.id ?? '') + ':' + parent.id}>
          {!project.selected && outputs}
          {open && rows.length > 0 && <div className={styles.groups}>
            {visible.map(group => <Group key={group.label} group={group} openId={selected} now={now} onOpen={onOpen} onInspect={project.selected && inspect} />)}
          </div>}
          {(peers.length > 0 || project.more) && <section className={styles.others}>
            <button type="button" className={styles.heading} aria-expanded={!folded} onClick={() => setFolded(!folded)}>
              <Text variant="body-emphasis-sm" as="span" tone="inherit">Other project sessions</Text>
              <Text variant="body-xs" as="span" tone="tertiary" className={styles.grow}>{peers.length}{project.more && !project.failed ? '+' : ''}</Text>
              {folded ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
            </button>
            {!folded && <>
              {peers.map(family => <Peer key={family.row.id} family={family} open={isOpen(family.row.id)}
                toggle={toggle} now={now} onSession={onSession} inspect={inspect} />)}
              {project.more && <button type="button" className={styles.disclosure} onClick={project.more}>
                {project.failed ? 'Try again' : 'Show more'}
              </button>}
            </>}
          </section>}
        </div>
      </div>
      {project.selected && <>
        <div hidden={tab !== 'Tickets' || !!inspecting} role="tabpanel" id={prefix + 'Tickets-panel'} aria-labelledby={prefix + 'Tickets'}
          className={styles.sessionPane}>
          {project.target && project.selected.native?.linearUrl && project.bridge.links?.projectTickets ? <ProjectTickets
            key={project.target.url + project.selected.url + project.selected.native.linearUrl}
            active={project.active} shown={tab === 'Tickets' && !inspecting} onInspect={inspect} bridge={project.bridge} board={project.board} projectId={project.selected.id}
            member={project.selected.url} activeSession={project.target.url}
            projectUrl={project.selected.native.url} linearUrl={project.selected.native.linearUrl}
            start={ticketStart} onSession={onSession} />
            : <Text className={styles.others} variant="body-sm" tone="secondary">
              {project.selected.native?.linearUrl ? 'Tickets unavailable for this session.'
                : projectAction ? 'Use Project actions to link a Linear project.' : 'No Linear project linked.'}
            </Text>}
        </div>
        <div hidden={tab !== 'Context'} role="tabpanel" id={prefix + 'Context-panel'} aria-labelledby={prefix + 'Context'}
          className={styles.scroll} tabIndex={0}>
          {tab === 'Context' && project.active && <>
            <ProjectContext project={project} top={top} outputs={outputs} />
            <WorkflowHistory key={project.selected.id} project={project} onSession={onSession} />
          </>}
        </div>
      </>}
    </aside>
  )
}
