import { ChevronDown, ChevronLeft, ChevronRight, Search } from 'lucide-react'
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { sessionCardKey } from '../../shared/board'
import { rowTitle, type SessionFamily } from '../../shared/outside'
import { openTaskCounts, sectionOpenTodos } from '../../shared/todos'
import type { OrbitBridge, OutsideRow, Todo } from '../../shared/types'
import { useDraftValue } from '../composer/drafts'
import { RelatedWorkIcon, requestOpenLink } from '../links/LinkActions'
import { projectLabel } from '../links/useProjectSearch'
import { useDocumentVisible } from '../state/attended'
import { useCovered } from '../state/covered'
import { Row } from '../thread/ConversationPanel'
import { sessionRow } from '../thread/ProjectActivity'
import { usePeers } from '../thread/useSessionProjects'
import { HomeTask, HomeTasks, type HomeTasksProps } from './HomeTasks'
import { memberPlacement, useHomeProjects, type ProjectBoard, type ProjectSummary } from './homeProjectIndex'
import { StatusIcon } from './status'
import { useOrderedCards } from './useSessionCards'
import styles from './HomeProjects.module.css'

const PAGE = 20
type Position = { scroll: number; focus?: string }

/** The shell keeps only navigation state across visits. Saved links are read when the drawer is visible. */
export class ProjectVisit {
  list: Position = { scroll: 0 }
  detail: Position = { scroll: 0 }
  query = ''
  selected?: string
  others = false
  limit = PAGE
  sessionLimit = PAGE
  childLimits = new Map<string, number>()
  collapsed = new Set<string>()
  order = new Map<string, number>()
}

type Props = Omit<HomeTasksProps, 'counts'> & {
  bridge: OrbitBridge
  board: ProjectBoard
  visit: ProjectVisit
  onSession(row: OutsideRow, projectId: string): void
}

export const HomeProjects = memo(function HomeProjects(props: Props) {
  const { bridge, board, visit } = props
  const shown = useDocumentVisible()
  const covered = useCovered()
  const active = shown && !covered
  const { projects, retry } = useHomeProjects(bridge, board, active)
  const [id, setId] = useState(visit.selected)
  const root = useRef<HTMLDivElement>(null)
  const arrival = useRef(document.activeElement)
  // Preserve order through detail and Back. Re-rank on a fresh visit to the list.
  useLayoutEffect(() => () => {
    if (!visit.selected) visit.order.clear()
  }, [visit])
  const ready = !!projects
  const selected = id ? projects?.get(id) : undefined
  useLayoutEffect(() => {
    const panel = root.current
    const home = panel?.closest('[data-home-board]')?.parentElement
    if (!panel || !home || !ready) return
    const position = id ? visit.detail : visit.list
    home.scrollTop = position.scroll
    const focused = document.activeElement
    if (position.focus && (focused === arrival.current || focused === document.body || panel.contains(focused))) {
      const target = [...panel.querySelectorAll<HTMLElement>('[data-return]')].find(el => el.dataset.return === position.focus)
      const control = target ?? panel.querySelector<HTMLElement>('input, button')
      control?.focus({ preventScroll: true })
    }
    return () => { position.scroll = home.scrollTop }
  }, [ready, id, visit])
  const open = useCallback((key: string) => {
    visit.list.focus = key
    visit.selected = key
    visit.detail = { scroll: 0, focus: 'back' }
    visit.collapsed.clear()
    visit.childLimits.clear()
    visit.sessionLimit = PAGE
    setId(key)
  }, [visit])
  const back = () => {
    visit.selected = undefined
    setId(undefined)
  }
  return <div ref={root} className={styles.drawer}>
    {projects === null ? <div role="alert">Couldn’t load projects. <button onClick={retry}>Try again</button></div>
      : !projects ? <span role="status">Loading projects…</span>
      : !id ? <ProjectList projects={projects} visit={visit} open={open} todos={props.todos} />
      : <>
        <div className={styles.top}>
          <button data-return="back" aria-label="Back to projects" onClick={back}><ChevronLeft size={14} />Projects</button>
          {selected && <button onClick={() => requestOpenLink(selected.url)}><RelatedWorkIcon size={14} />Related work</button>}
        </div>
        {selected ? <Detail {...props} key={id} project={selected} name={projectLabel(selected, [...projects.values()])} active={active} />
          : <p role="status">Project unavailable.</p>}
      </>}
  </div>
})

type ListProps = Pick<Props, 'visit' | 'todos'> & {
  projects: Map<string, ProjectSummary>
  open(id: string): void
}

const ProjectList = memo(function ProjectList({ projects, visit, open, todos }: ListProps) {
  const [query, setQuery] = useState(visit.query)
  const tasks = useMemo(() => new Set(todos.filter(t => t.state === 'open' && t.kind === 'yours').map(t => t.id)), [todos])
  const rows = useMemo(() => {
    const names = new Map<string, ProjectSummary[]>()
    for (const project of projects.values()) {
      const group = names.get(project.name) ?? []
      group.push(project)
      names.set(project.name, group)
    }
    const items = [...projects.values()].map(project => {
      const count = project.taskIds.filter(id => tasks.has(id)).length
      const rank = project.attention ? 0 : project.working ? 1 : project.recent || count ? 2 : 3
      return { project, label: projectLabel(project, names.get(project.name)!), count, rank }
    })
    // Keep live changes under the pointer. A new drawer visit ranks urgent work first.
    return items.sort((a, b) =>
      (visit.order.get(a.project.id) ?? Infinity) - (visit.order.get(b.project.id) ?? Infinity)
      || a.rank - b.rank || b.project.last.localeCompare(a.project.last) || a.label.localeCompare(b.label))
  }, [projects, tasks, visit])
  useLayoutEffect(() => {
    visit.order = new Map(rows.map(({ project }, i) => [project.id, i]))
  }, [rows, visit])
  const term = query.trim().toLowerCase()
  const matches = rows.filter(row => row.label.toLowerCase().includes(term))
  const flight = matches.filter(row => row.rank < 3)
  const other = matches.filter(row => row.rank === 3)
  const [others, setOthers] = useState(() => visit.others || other.some(row => row.project.id === visit.list.focus))
  const [limit, setLimit] = useState(() => {
    const index = (term ? matches : other).findIndex(row => row.project.id === visit.list.focus)
    return Math.max(visit.limit, index + 1)
  })
  const list = (items: typeof rows) => items.slice(0, limit).map(({ project, count, label }) =>
    <ProjectButton key={project.id} project={project} count={count} label={label} open={open} />)
  if (!rows.length) return <p>No saved projects yet. Open a session and use the folder button to create one.</p>
  return <>
    <label className={styles.search}><Search size={14} /><input type="search" aria-label="Search all projects"
      placeholder="Search all projects" value={query} onChange={event => {
        setQuery(visit.query = event.target.value)
        setLimit(visit.limit = PAGE)
      }} /></label>
    {term ? matches.length ? list(matches) : <p>No matching projects.</p> : <>
      <h3>In flight <span>{flight.length}</span></h3>
      {flight.length ? list(flight) : <p>No projects in flight.</p>}
      {!!other.length && <>
        <button className={styles.other} aria-expanded={others} onClick={() => setOthers(visit.others = !others)}>
          {others ? <ChevronDown size={14} /> : <ChevronRight size={14} />}Other projects {other.length}
        </button>
        {others && list(other)}
      </>}
    </>}
    {(term ? matches.length : Math.max(flight.length, others ? other.length : 0)) > limit &&
      <button onClick={() => setLimit(visit.limit = limit + PAGE)}>Show more projects</button>}
  </>
})

const ProjectButton = memo(function ProjectButton({ project, label, count, open }: {
  project: ProjectSummary; label: string; count: number; open: ListProps['open']
}) {
  const { attention, working, available } = project
  return <button className={styles.project} data-return={project.id} onClick={() => open(project.id)}>
    <span className={styles.body}>
      <span className={styles.top}><strong>{label}</strong>
        {attention ? <span className={styles.alert}><StatusIcon status="needs_you" />{attention} needs you</span>
          : working ? <span className={styles.busy}><StatusIcon status="working" />{working} working</span> : null}
      </span>
      <span>{available} {available === 1 ? 'session' : 'sessions'}{count ? ' · ' + count + (count === 1 ? ' open task' : ' open tasks') : ''}
        {available < project.keys.size && ' · Partial'}</span>
    </span>
    <ChevronRight size={14} />
  </button>
})

function Detail({ project, name, board, visit, active, onSession, ...tasks }: Props & {
  project: ProjectSummary; name: string; active: boolean
}) {
  const [limit, setLimit] = useState(visit.sessionLimit)
  const [showSessions, setShowSessions] = useState(!visit.collapsed.has('sessions'))
  const families = usePeers(board, project.sessions, undefined, !active || !showSessions)
  const cards = useOrderedCards(families, board.layout)
  const [error, setError] = useState(false)
  const ordered = useMemo(() => cards.flatMap(card => card.kind === 'session' ? [card.family] : card.members), [cards])
  const older = project.older
  const navigate = useCallback((key: string) => {
    const row = board.byCard.get(key)
    if (!row) return setError(true)
    visit.detail.focus = key
    onSession(row, project.id)
  }, [board, onSession, visit, project.id])
  const total = ordered.length + older.length
  return <>
    <h2>{name}</h2>
    <h3><button className={styles.expand} aria-expanded={showSessions} onClick={() => {
      if (showSessions) visit.collapsed.add('sessions')
      else visit.collapsed.delete('sessions')
      setShowSessions(!showSessions)
    }}>{showSessions ? <ChevronDown size={14} /> : <ChevronRight size={14} />}Sessions <span>{project.available}</span></button></h3>
    {showSessions && <>
      {error && <span role="alert">Session unavailable.</span>}
      {project.available < project.keys.size && <span role="status">Some linked sessions are unavailable.</span>}
      {!project.keys.size && <p>No linked sessions yet. Add one in Related work.</p>}
      {ordered.slice(0, limit).map(family =>
        <Family key={family.row.cardKey} family={family} members={project.keys} visit={visit} navigate={navigate} now={board.now} />)}
      {older.slice(0, Math.max(0, limit - ordered.length)).map(row =>
        <ul key={row.cardKey} className={styles.family}>
          <Session row={row} placement={memberPlacement(board, row)} navigate={navigate} now={board.now} />
        </ul>)}
      {total > limit && <button onClick={() => setLimit(visit.sessionLimit = limit + PAGE)}>Show more sessions</button>}
    </>}
    <ProjectTasks {...tasks} visit={visit} project={project} board={board} />
  </>
}

type Navigate = (key: string) => void
const Family = memo(function Family({ family, members, visit, navigate, now }: {
  family: SessionFamily; members: Set<string>; visit: ProjectVisit; navigate: Navigate; now: number
}) {
  const key = family.row.cardKey
  const [limit, setLimit] = useState(visit.childLimits.get(key) ?? PAGE)
  const [folded, setFolded] = useState(visit.collapsed.has(key))
  const children = family.children.filter(c => members.has(c.row.cardKey))
  const title = rowTitle(family.row)
  return <ul className={styles.family}>
    {members.has(key) ? <Session row={family.row} placement={family.ownPlacement} navigate={navigate} now={now} />
      : <li className={styles.parent}>Parent · {title}</li>}
    {!!children.length && <li>
      <button aria-expanded={!folded} className={styles.expand} onClick={() => {
        if (folded) visit.collapsed.delete(key)
        else visit.collapsed.add(key)
        setFolded(!folded)
      }}>
        {folded ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
        {children.length} side {children.length === 1 ? 'session' : 'sessions'}
      </button>
      {!folded && <ul>{children.slice(0, limit).map(child =>
        <Session key={child.row.cardKey} {...child} navigate={navigate} now={now} />)}
        {children.length > limit && <li><button className={styles.expand} onClick={() => {
          visit.childLimits.set(key, limit + PAGE)
          setLimit(limit + PAGE)
        }}>Show more side sessions</button></li>}
      </ul>}
    </li>}
  </ul>
})

function Session({ row, placement, navigate, now }: SessionFamily['children'][number] & { navigate: Navigate; now: number }) {
  const item = useMemo(() => ({ ...sessionRow(row, placement), id: row.cardKey }), [row, placement])
  return <Row showStatus row={item} open={false} now={now} onOpen={navigate} />
}

function ProjectTasks({ project, board, visit, todos, ...props }: Omit<Props, 'bridge' | 'onSession'> & { project: ProjectSummary }) {
  const sending = useDraftValue(props.draft, 'sending')
  const { direct, related } = useMemo(() => {
    const ids = new Set(project.taskIds)
    const direct: Todo[] = [], related: Todo[] = []
    for (const todo of todos) {
      if (todo.state !== 'open') continue
      if (ids.has(todo.id)) direct.push(todo)
      else if (todo.kind === 'yours' && (
        (todo.source && project.keys.has(sessionCardKey(todo.source.provider, todo.source.nativeRef))) ||
        (todo.sent && project.keys.has(board.byRun.get(todo.sent.runId)?.cardKey ?? ''))
      )) related.push(todo)
    }
    return { direct, related }
  }, [project.taskIds, project.keys, todos, board])
  const counts = openTaskCounts(direct, props.today)
  const sorted = sectionOpenTodos(related, props.today)
  const open = useCallback((id: string) => {
    visit.detail.focus = 'task:' + id
    props.onOpen(id)
  }, [visit, props.onOpen])
  return <>
    <h3>Open tasks <span>{counts.yours}</span></h3>
    <HomeTasks {...props} onOpen={open} todos={direct} counts={counts} />
    {!!related.length && <>
      <h3>From linked sessions <span>{related.length}</span></h3>
      <ul className={styles.related}>{[...sorted.due, ...sorted.open].map(todo =>
        <HomeTask key={todo.id} todo={todo} group={undefined} today={props.today} onOpen={open}
          onStart={sending ? undefined : props.onStart} onClose={props.onClose} />)}</ul>
    </>}
  </>
}
