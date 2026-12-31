import { Button, HoverTooltip, Text } from '@orbit/design-system'
import { Bot, ChevronDown, ChevronRight, CircleMinus, Plus, UserRoundPlus } from 'lucide-react'
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react'
import { checkGroupLabel } from '../../shared/board'
import { loadAgentGroups, storageKey, type AgentGroup } from './groupStorage'
import type { DraftList } from '../../shared/portableAgents'
import { ColumnHead, ColumnIcon } from '../board/status'
import board from '../board/Board.module.css'
import { GroupSection } from '../grouping/GroupSection'
import { defaultGroupLabel, onCard, useGroupDrag } from '../grouping/useGroupDrag'
import { useDragDrop } from '../state/useDragDrop'
import { useAction } from '../state/useAction'
import { sectionOrder, groups, type Group } from './overview'
import type { Summary } from './weekly'
import { plural } from '../../shared/text'
import type { LandOn } from '../state/useFocusFlash'
import { TeamDialog } from './TeamDialog'
import chart from './AgentChart.module.css'
import styles from './Agents.module.css'

const agentKey = (row: Summary) => row.id

function useAgentGroups({ drafts, unreadableIds, problems }: DraftList, loading: boolean) {
  // Moving a branch changes display order only. Keep the roster and row actions
  // stable, and apply later edits to the latest saved order.
  const [layout, setLayout] = useState(loadAgentGroups)
  const [roster, setRoster] = useState(layout)
  const latest = useRef(layout)
  const [naming, setNaming] = useState<string | null>(null)
  const { run, error } = useAction()
  const actions = useMemo(() => {
    const membership = new Map<string, string>()
    // Only a complete local draft list can establish an archive. Standing keys
    // (source:id) can disappear even on a successful read while the cloud list loads.
    if (roster.length) {
      const incomplete = loading || (problems.length > 0 && !unreadableIds)
      const local = new Set(drafts.map(d => d.id))
      for (const id of unreadableIds ?? []) local.add(id)
      for (const group of roster) {
        const members = group.members.filter(id => incomplete || id.includes(':') || local.has(id))
        if (group.keepEmpty === true || members.length >= 2) for (const id of members) membership.set(id, group.id)
      }
    }
    function save(next: AgentGroup[], orderOnly = false) {
      const json = JSON.stringify(next)
      try { localStorage.setItem(storageKey, json) }
      catch { throw new Error('Could not save agent groups on this device.') }
      void window.orbit?.mobile?.updateWork?.('groups', json)
      latest.current = next
      setLayout(next)
      if (!orderOnly) setRoster(next)
    }
    function without(ids: string[]) {
      const removed = new Set(ids)
      return latest.current.map(g => ({ ...g, members: g.members.filter(m => !removed.has(m)) }))
        .filter(g => g.keepEmpty === true || g.members.length >= 2)
    }
    async function move(row: Summary, to: string | null) {
      save(without([row.id]).map(g => g.id === to ? { ...g, members: [...g.members, row.id] } : g))
    }
    return {
      membership, move, reorder: (next: AgentGroup[]) => save(next, true),
      // Explicit teams can be prepared before the first agent joins. Quick drag pairs
      // retain their existing lifetime, including cleanup after an archive.
      add: async (team: AgentGroup | undefined, label: string, members: string[]) => {
        const next = without(members)
        if (team) save(next.map(g => g.id === team.id ? { ...g, members: [...g.members, ...members] } : g))
        else save([...next, { id: crypto.randomUUID(), label: checkGroupLabel(label), members, keepEmpty: true }])
      },
      pair: async (a: Summary, b: Summary) => {
        const id = crypto.randomUUID()
        const label = defaultGroupLabel(a.snapshot?.folder ?? null, b.snapshot?.folder ?? null)
        save([...without([a.id, b.id]), { id, label, members: [a.id, b.id] }])
        setNaming(id)
      },
      onNamed: () => setNaming(null),
      onRename: async (id: string, label: string) => save(latest.current.map(g => g.id === id ? { ...g, label: checkGroupLabel(label) } : g)),
      onDissolve: async (id: string) => save(latest.current.filter(g => g.id !== id)),
      leave: (row: Summary) => void run(() => move(row, null)),
    }
  }, [roster, run, drafts, unreadableIds, problems, loading])
  const drag = useGroupDrag<Summary>({
    type: 'application/x-orbit-agent', key: agentKey, run,
    groupOf: row => actions.membership.get(row.id) ?? null, refusesSection: onCard,
    pair: actions.pair, move: actions.move,
  })
  // Outside a drag, a coverage or session update must not wake every draggable row.
  const source = drag.source
  const target = drag.dragging ? drag.item : undefined
  const items = useMemo(() => ({ source, target, membership: actions.membership, leave: actions.leave }), [source, target, actions])
  return { layout, roster, drag, run, naming, error, items, ...actions }
}

const Grouping = createContext<ReturnType<typeof useAgentGroups>['items'] | null>(null)

/** Keep drag feedback outside the memoized agent content and its session lookups. */
export function AgentItem({ row, itemRef, detail, bandActions, children }: {
  row: Summary; itemRef: Ref<HTMLLIElement>; detail?: boolean; bandActions?: ReactNode; children: ReactNode
}) {
  const grouping = useContext(Grouping)
  const from = grouping?.membership.get(row.id) ?? null
  const drop = from === null ? grouping?.target?.(row) : undefined
  return <li ref={itemRef} aria-label={row.name} data-state={row.external?.state} data-land-key={detail ? undefined : row.id}
    {...grouping?.source(row)} {...drop?.props}
    className={drop?.active ? `${styles.item} ${board.dropTarget}` : styles.item}>
    {children}
    {(bandActions || from !== null) && <span className={styles.remove} data-two-actions={(!!bandActions && from !== null) || undefined}>
      {bandActions}
      {grouping && from !== null && <HoverTooltip content="Remove from group" focusable={false}>
        <Button hierarchy="ghost" size="xs" iconOnly startIcon={<CircleMinus />} aria-label={`Remove ${row.name} from group`}
          onClick={() => grouping.leave(row)} />
      </HoverTooltip>}
    </span>}
  </li>
}

export type OverviewCards = Record<Group, { row?: Summary; assistant?: boolean; card: ReactNode }[]>
type Filter = 'needs-you' | 'running'

function partition(cards: OverviewCards, layout: AgentGroup[], membership: Map<string, string>, filter: Filter | null) {
  const teams = new Map(layout.map(g => [g.id, { items: [] as ReactNode[], total: 0, waiting: 0 }]))
  const sections = new Map(sectionOrder.map(key => [key, [] as ReactNode[]]))
  const available: Summary[] = []
  let agents = 0
  for (const section of sectionOrder) {
    if (section === 'assistants') continue
    for (const { row, assistant, card } of cards[section]) {
      const show = !filter || section === filter
      const id = row && membership.get(row.id)
      const team = id && teams.get(id)
      if (row) agents++
      if (team) {
        team.total++
        if (section === 'needs-you') team.waiting++
        if (show) team.items.push(card)
      } else {
        if (row) available.push(row)
        if (show) sections.get(assistant ? 'assistants' : section)!.push(card)
      }
    }
  }
  return { teams, sections, agents, available }
}

export function AgentSections({ cards, list, loading, focus, onWorkflows }: {
  onWorkflows?(ids: string[]): void
  cards: OverviewCards; list: DraftList; loading: boolean; focus?: LandOn | null
}) {
  const grouping = useAgentGroups(list, loading)
  const { layout, roster, membership, drag, naming, onNamed, onRename, onDissolve, error } = grouping
  const [editing, edit] = useState<AgentGroup | 'new' | null>(null)
  const opener = useRef<HTMLButtonElement>(null)
  const addButton = useRef<HTMLButtonElement | null>(null)
  const [status, setStatus] = useState<Filter | null>(null)
  const [folded, fold] = useState(() => new Set<string>())
  // Search and notification landings must find the actual card on the first render.
  const filter = focus ? null : status
  const reveal = focus?.key.startsWith('agent:') ? focus.key.slice(6) : focus && membership.get(focus.key)
  const expand = (id: string) => fold(current => {
    if (!current.has(id)) return current
    const next = new Set(current)
    next.delete(id)
    return next
  })
  useEffect(() => {
    if (focus) setStatus(null)
    if (reveal) expand(reveal)
  }, [focus, reveal])
  const { teams, sections, agents, available } = useMemo(
    () => partition(cards, roster, membership, filter), [cards, roster, membership, filter])
  const isVisible = (team: AgentGroup) => team.keepEmpty === true || teams.get(team.id)!.total
  const visible = layout.filter(isVisible)
  const order = useDragDrop<AgentGroup, AgentGroup>({
    type: 'application/x-orbit-agent-team', targetId: team => team.id, run: grouping.run,
    actionFor: (from, to) => from === to ? null : async () => {
      const start = visible.indexOf(from)
      if (start < 0) return
      const next = visible.slice()
      next.splice(start, 1)
      next.splice(visible.indexOf(to), 0, from)
      // Leave hidden quick groups in their saved slots.
      let index = 0
      grouping.reorder(layout.map(team => isVisible(team) ? next[index++]! : team))
    },
  })
  const branches = visible.map(team => {
    const { items, total, waiting } = teams.get(team.id)!
    const closed = reveal !== team.id && folded.has(team.id)
    return <GroupSection key={team.id} group={team} linkKey={`agent:${team.id}`} count={items.length}
      className={chart.branch} headingClassName={chart.head}
      dragHandle={visible.length > 1 ? order.source(team, team.id) : undefined}
      drop={order.dragging ? order.target(team) : drag.group(team)}
      naming={naming === team.id} onNamed={onNamed} onRename={onRename} onDissolve={onDissolve}
      actions={<>
        {closed && waiting > 0 && <span className={chart.waiting} title={`${waiting} need attention`}><ColumnIcon column="needs_you" />{waiting}</span>}
        {onWorkflows && team.members.length > 0 && <Button size="xs" hierarchy="ghost"
          aria-label={`Workflows for ${team.label}`} onClick={() => onWorkflows(team.members)}>Workflows</Button>}
        {available.length > 0 && <Button size="xs" hierarchy="ghost" iconOnly startIcon={<UserRoundPlus />}
          aria-label={`Add agents to ${team.label}`} title="Add agents" onClick={e => { addButton.current = e.currentTarget; edit(team) }} />}
        <Button size="xs" hierarchy="ghost" iconOnly startIcon={closed ? <ChevronRight /> : <ChevronDown />}
          aria-expanded={!closed} aria-label={`${closed ? 'Expand' : 'Collapse'} ${team.label}`}
          onClick={() => closed ? expand(team.id) : fold(new Set(folded).add(team.id))} />
      </>}>
      {!closed && (items.length ? <ul className={chart.reports} aria-label={`Agents in ${team.label}`}>{items}</ul>
        : <Text className={chart.empty} variant="body-sm" tone="tertiary">
          {total || team.members.length ? 'No matching agents' : 'Drag agents here'}
        </Text>)}
    </GroupSection>
  })
  const other = [...sections].flatMap(([section, items]) => {
    if (!items.length) return []
    const { label, column } = groups[section]
    const drop = drag.section(section)
    return <section key={section} aria-label={label} {...drop.props} className={drop.active ? `${chart.branch} ${board.dropSpace}` : chart.branch}>
      <ColumnHead icon={column ? <ColumnIcon column={column} spin={section === 'running'} /> : <Bot size={14} aria-hidden />}
        label={label} count={items.length} className={chart.head} />
      <ul className={chart.reports}>{items}</ul>
    </section>
  })
  return <Grouping.Provider value={grouping.items}>
    {error && <Text variant="body-sm" tone="system-destructive" role="alert">{error}</Text>}
    <div className={chart.chart}>
      <div className={chart.tools}>
        <div className={chart.filters}>
          {(['needs-you', 'running'] as const).map(key => (
            <button key={key} aria-pressed={filter === key} disabled={!cards[key].length && filter !== key}
              onClick={() => { setStatus(filter === key ? null : key); fold(new Set()) }}>
              <ColumnIcon column={groups[key].column} />{groups[key].label} {cards[key].length}
            </button>
          ))}
        </div>
        <div className={chart.owner}>
          <Text as="span" variant="body-emphasis-sm">You</Text>
          <Text as="span" variant="body-xs" tone="secondary">
            {plural(visible.length, 'team', 'teams')} · {plural(agents, 'agent', 'agents')}
          </Text>
        </div>
        <Button ref={opener} startIcon={<Plus />} onClick={() => edit('new')}>New team</Button>
      </div>
      {!!branches.length && <div className={chart.tree}>{branches}</div>}
      {!branches.length && !other.length && filter && <Button hierarchy="ghost" onClick={() => setStatus(null)}>No matching work. Clear filter</Button>}
      {!!branches.length && !!other.length &&
        <Text as="h2" variant="body-emphasis-sm" tone="secondary" className={chart.outside}>Outside teams</Text>}
      {!!other.length && <div className={branches.length ? chart.other : chart.tree}>{other}</div>}
    </div>
    {editing && <TeamDialog team={editing === 'new' ? undefined : editing} available={available} close={() => edit(null)}
      restoreFocus={() => (editing !== 'new' && addButton.current?.isConnected ? addButton.current : opener.current)?.focus()}
      submit={async (label, ids) => {
        await grouping.add(editing === 'new' ? undefined : editing, label, ids)
        setStatus(null)
        if (editing !== 'new') expand(editing.id)
      }} />}
  </Grouping.Provider>
}
