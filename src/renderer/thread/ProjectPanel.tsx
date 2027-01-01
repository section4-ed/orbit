import { Button, Text } from '@orbit/design-system'
import { ChevronDown, ChevronRight, Folder, Link2 } from 'lucide-react'
import { useCallback, useId, useMemo, useState, type ReactNode } from 'react'
import { familyMembers, rowTitle, type SessionFamily } from '../../shared/outside'
import type { SessionRef } from '../../shared/thread'
import { projectLabel } from '../links/useProjectSearch'
import { SearchButton } from '../search/SearchButton'
import { useNow } from '../state/useNow'
import { Group, Row, type PanelGroup, type PanelRow } from './ConversationPanel'
import { ProjectTickets, type TicketStartRef } from './ProjectTickets'
import { rovingFocus } from '../tabs/rovingFocus'
import { ProjectActivity, sessionRow } from './ProjectActivity'
import { ProjectContext } from './ProjectContext'
import { ProjectWorkflows } from './ProjectWorkflows'
import { ProjectRuns } from './ProjectRuns'
import { PanelControls, type PanelToggle } from './PanelControls'
import { projectTabs, type PanelProject } from './useSessionProjects'
import styles from './ConversationPanel.module.css'

// Board projections keep the same family object until one of its members changes.
// Search and the list share its rows and navigation targets.
function peerRows(onSession: (ref: SessionRef) => void) {
  const cache = new WeakMap<SessionFamily, (PanelRow & { open(): void })[]>()
  return (family: SessionFamily) => {
    const found = cache.get(family)
    if (found) return found
    const rows = familyMembers(family).map(({ row, placement }, i) => ({
      ...sessionRow(row, placement),
      id: 'peer:' + row.id,
      kindLabel: i ? 'Side session of ' + rowTitle(family.row) : 'Project session',
      open: () => onSession({ type: row.kind, id: row.id }),
    }))
    cache.set(family, rows)
    return rows
  }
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

// Keep per-session relationship reads out of the initial project context load.
function WorkflowHistory({ project, onSession }: { project: PanelProject; onSession(ref: SessionRef): void }) {
  const [open, setOpen] = useState(false)
  if (!project.bridge.portable || !project.bridge.links?.list) return null
  return <details className={styles.history} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><Text variant="body-emphasis-sm" as="span">Managed workflows</Text></summary>
    {open && <ProjectRuns project={project} onSession={onSession} />}
  </details>
}

export function ProjectPanel({ ticketStart, project, outputs, top, groups, background, sessionRows, selected, onOpen, onSession, projectAction, openExternal, toggle }: {
  ticketStart: TicketStartRef
  project: PanelProject
  outputs: ReactNode
  top: Pick<SessionFamily, 'row' | 'ownPlacement'>
  groups: PanelGroup[]
  background: ReactNode
  sessionRows: PanelRow[]
  selected: string | null
  onOpen(id: string | null): void
  onSession(ref: SessionRef): void
  openExternal(url: string): Promise<void>
  projectAction?: ReactNode
  toggle: PanelToggle
}) {
  const showSessions = project.active && project.tab === 'Sessions'
  const now = useNow(30_000, showSessions)
  const [folded, setFolded] = useState(false)
  const { peers, tab, selectTab } = project
  const workflows = project.bridge.portable?.managed?.workflows
  const prefix = useId()
  const parent = useMemo(() => sessionRow(top.row, top.ownPlacement), [top.row, top.ownPlacement])
  const openParent = useCallback(() => onOpen(null), [onOpen])
  const visible = useMemo(() => groups.filter(g => g.rows.length).map(group => ({
    ...group, rows: group.rows.map(({ mark, ...row }) => ({
      ...row,
      kindLabel: mark?.label ?? 'Read-only subagent',
    })),
  })), [groups])
  const rowsFor = useMemo(() => peerRows(onSession), [onSession])
  const families = useMemo(() => peers.map(rowsFor), [peers, rowsFor])
  const searchRows = useMemo(() => families.flat(), [families])

  return (
    <aside id={prefix} className={`${styles.panel} ${styles.project}`} aria-label={project.selected ? 'Project sessions' : 'Session details'}>
      <ProjectHeader project={project} action={projectAction} openExternal={openExternal}>
        {tab === 'Sessions' && <SearchButton scope={{
          project: project.selected?.name,
          parent: parent.title,
          rows: [...sessionRows, ...searchRows],
          open(id) {
            if (id?.startsWith('peer:')) return searchRows.find(row => row.id === id)?.open()
            onOpen(id)
          },
        }} />}
        <PanelControls drawerId={project.selected ? prefix : undefined} toggle={toggle} />
      </ProjectHeader>
      {background}
      {project.selected && <div role="tablist" aria-label="Project views" className={styles.views} onKeyDown={rovingFocus}>
        {projectTabs.map(name => (name !== 'Workflows' || workflows) && <button type="button" role="tab" key={name} className={styles.view}
          id={prefix + name} aria-controls={prefix + name + '-panel'} aria-selected={tab === name}
          tabIndex={tab === name ? 0 : -1} onClick={() => selectTab(name)}>
          <Text as="span" variant="body-emphasis-sm" tone="inherit">{name}</Text>
        </button>)}
      </div>}
      <div className={styles.sessionPane} hidden={tab !== 'Sessions'} role={project.selected ? 'tabpanel' : undefined}
        id={prefix + 'Sessions-panel'} aria-labelledby={project.selected ? prefix + 'Sessions' : undefined}>
        {project.selected && showSessions && <ProjectActivity key={project.selected.id} top={top}
          groups={groups} project={project} onSession={onSession} />}
        <div className={styles.pinned}>
          <ul className={styles.rows}>
            <Row row={parent} open={selected === null} now={now} onOpen={openParent} />
          </ul>
        </div>
        <div className={styles.scroll} key={(project.selected?.id ?? '') + ':' + parent.id}>
          {!project.selected && outputs}
          {visible.length > 0 && <div className={styles.groups}>
            {visible.map(group => <Group key={group.label} group={group} openId={selected} now={now} onOpen={onOpen} />)}
          </div>}
          {(peers.length > 0 || project.more) && <section className={styles.others}>
            <button type="button" className={styles.heading} aria-expanded={!folded} onClick={() => setFolded(!folded)}>
              <Text variant="body-emphasis-sm" as="span" tone="inherit">Other project sessions</Text>
              <Text variant="body-xs" as="span" tone="tertiary" className={styles.grow}>{peers.length}{project.more && !project.failed ? '+' : ''}</Text>
              {folded ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
            </button>
            {!folded && <>
              {families.map(family => <section key={family[0]!.id} className={styles.peer} aria-label={family[0]!.title}>
                <ul className={styles.rows}>
                  {family.map(row => <Row key={row.id} row={row} open={false} now={now} onOpen={row.open} />)}
                </ul>
              </section>)}
              {project.more && <button type="button" className={styles.disclosure} onClick={project.more}>
                {project.failed ? 'Try again' : 'Show more'}
              </button>}
            </>}
          </section>}
        </div>
      </div>
      {project.selected && <>
        <div hidden={tab !== 'Tickets'} role="tabpanel" id={prefix + 'Tickets-panel'} aria-labelledby={prefix + 'Tickets'}
          className={styles.sessionPane}>
          {project.target && project.selected.native?.linearUrl && project.bridge.links?.projectTickets ? <ProjectTickets
            key={project.target.url + project.selected.url + project.selected.native.linearUrl}
            active={project.active} shown={tab === 'Tickets'} bridge={project.bridge} board={project.board} projectId={project.selected.id}
            member={project.selected.url} activeSession={project.target.url}
            projectUrl={project.selected.native.url} linearUrl={project.selected.native.linearUrl}
            start={ticketStart} onSession={onSession} />
            : <Text className={styles.others} variant="body-sm" tone="secondary">
              {project.selected.native?.linearUrl ? 'Tickets unavailable for this session.'
                : projectAction ? 'Use Project actions to link a Linear project.' : 'No Linear project linked.'}
            </Text>}
        </div>
        {workflows && <div hidden={tab !== 'Workflows'} role="tabpanel" id={prefix + 'Workflows-panel'}
          aria-labelledby={prefix + 'Workflows'} className={styles.scroll}>
          <ProjectWorkflows active={tab === 'Workflows' && project.active} key={project.selected.id}
            api={workflows} projectId={project.selected.id} onSession={onSession} />
        </div>}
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
