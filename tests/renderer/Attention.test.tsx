import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { expect, it, onTestFinished, vi } from 'vitest'
import { Board, type BoardOrder } from '../../src/renderer/board/Board'
import * as cards from '../../src/renderer/board/SessionCard'
import * as sessionCards from '../../src/renderer/board/useSessionCards'
import * as chips from '../../src/renderer/board/TicketChip'
import { createBoardProjection } from '../../src/renderer/board/boardProjection'
import { SideVisits } from '../../src/renderer/board/sideVisits'
import * as brands from '../../src/renderer/board/brands'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { SHOW_LINKS, type LinkRequest } from '../../src/renderer/links/LinkActions'
import { Attention, type AttentionProps } from '../../src/renderer/plan/Attention'
import { attentionTabs, tabPage, type PinOrder } from '../../src/renderer/plan/AttentionRows'
import * as attentionRows from '../../src/renderer/plan/AttentionRows'
import { useOrbit } from '../../src/renderer/state/useOrbit'
import { childPinKey, EMPTY_LAYOUT, groupCardKey, pinnedOnBoard } from '../../src/shared/board'
import * as board from '../../src/shared/board'
import * as outside from '../../src/shared/outside'
import type { BoardLayout, OutsideRow } from '../../src/shared/types'
import { broadcasts, outsideRow } from './helpers'

const actions = () => ({
  onViewSession: vi.fn(),
  onSetRowDone: vi.fn(async () => {}),
  onOpenOutside: vi.fn(async () => {}),
  board: { pin: vi.fn(async () => {}) },
  now: Date.now(),
} satisfies Omit<AttentionProps, 'families' | 'layout'>)

const session = (id: string, title: string, options?: Partial<OutsideRow>): OutsideRow => outsideRow({ id, title, ...options })
const tab = (name: string) => screen.getByRole('tab', { name })
const select = (name: string) => fireEvent.click(tab(name))
const row = (name: string) => within(screen.getByRole('listitem', { name }))
const view = (rows: OutsideRow[], props = actions(), layout: BoardLayout = EMPTY_LAYOUT) =>
  <Attention families={outside.sessionFamilies(rows, Date.now(), pinnedOnBoard(layout))} layout={layout} {...props} />

it('keeps every tab usable at zero with keyboard navigation and one panel', () => {
  render(view([]))
  expect(screen.getAllByRole('tab')).toEqual(['Needs You', 'Working', 'Recent', 'Pinned'].map(tab))
  for (const item of screen.getAllByRole('tab')) expect(item).toHaveAccessibleDescription('0')
  expect(tab('Needs You')).toHaveAttribute('aria-selected', 'true')
  tab('Needs You').focus()
  fireEvent.keyDown(tab('Needs You'), { key: 'ArrowRight' })
  expect(tab('Working')).toHaveFocus()
  select('Working')
  expect(screen.getByRole('tabpanel', { name: 'Working' })).toHaveTextContent('No sessions are working right now.')
  select('Pinned')
  expect(screen.getByRole('tabpanel', { name: 'Pinned' })).toHaveTextContent('No pinned sessions.')
  expect(screen.getAllByRole('tabpanel')).toHaveLength(1)
})

it('opens Working on arrival when nothing needs attention and respects a later selection', () => {
  const working = session('work', 'Review draft', { lastTurn: 'in_progress', processRunning: true })
  const app = render(view([working]))
  expect(tab('Working')).toHaveAttribute('aria-selected', 'true')
  select('Needs You')
  app.rerender(view([working]))
  expect(tab('Needs You')).toHaveAttribute('aria-selected', 'true')
})

it('routes the family to Needs You, opens each request and returns it to Working when clear', () => {
  const parent = session('parent', 'Parent analysis', { lastTurn: 'in_progress', processRunning: true })
  const question = session('question', 'Decision on options', { parentId: parent.id, needsYou: true, waitingReason: 'question' })
  const approval = session('approval', 'Approve source read', { parentId: parent.id, needsYou: true, waitingReason: 'approval' })
  const other = session('other', 'Independent work', { lastTurn: 'in_progress', processRunning: true })
  const props = actions()
  const { rerender } = render(view([parent, question, approval, other], props))
  expect(tab('Needs You')).toHaveAccessibleDescription('1')
  expect(tab('Working')).toHaveAccessibleDescription('1')
  const card = row('Parent analysis')
  fireEvent.click(card.getByRole('button', { name: 'Review Approve source read' }))
  expect(props.onViewSession).toHaveBeenCalledExactlyOnceWith(approval)
  fireEvent.click(card.getByRole('button', { name: '2 side sessions awaiting you' }))
  fireEvent.click(card.getByRole('button', { name: 'Open Decision on options' }))
  expect(props.onViewSession).toHaveBeenLastCalledWith(question)

  select('Working')
  expect(screen.queryByRole('listitem', { name: 'Parent analysis' })).toBeNull()
  fireEvent.click(row('Independent work').getByRole('button', { name: 'Open Independent work' }))
  expect(props.onViewSession).toHaveBeenLastCalledWith(other)

  const resumed = { ...question, needsYou: false, lastTurn: 'in_progress', processRunning: true } satisfies OutsideRow
  rerender(view([parent, resumed, approval, other], props))
  select('Needs You')
  expect(screen.getAllByRole('listitem')).toHaveLength(1)
  expect(row('Parent analysis').getByRole('button', { name: 'Review Approve source read' })).toHaveAccessibleDescription('Approval')
  rerender(view([parent, resumed, other], props))
  expect(tab('Needs You')).toHaveAccessibleDescription('0')
  select('Working')
  expect(tab('Working')).toHaveAccessibleDescription('2')
  fireEvent.click(row('Parent analysis').getByRole('button', { name: '1 side session working' }))
  expect(row('Parent analysis').getByRole('button', { name: 'Open Decision on options' })).toBeVisible()
})

it('distinguishes idle, final reply and marked done and includes direct child and group-member pins', async () => {
  const idle = session('idle', 'Idle work', { lastTurn: null, seenAt: new Date(Date.now() + 60_000).toISOString() })
  const final = session('outcome', 'Finished reply')
  const done = session('done', 'Reviewed work', { markedDoneAt: new Date(Date.now() + 60_000).toISOString() })
  const child = session('child', 'Pinned side session', { parentId: idle.id })
  const archived = session('archive', 'Unpinned done work', { markedDoneAt: done.markedDoneAt })
  const groupId = 'research'
  const layout = {
    groups: [{ id: groupId, label: 'Research' }],
    groupOf: { [done.cardKey]: groupId },
    pinned: [childPinKey(child.cardKey), groupCardKey(groupId)],
  }
  const props = actions()
  render(view([idle, final, done, child, archived], props, layout))

  select('Recent')
  expect(tab('Recent')).toHaveAccessibleDescription('4')
  expect(row('Idle work').getByText('New output')).toBeVisible()
  expect(screen.queryByRole('listitem', { name: 'Pinned side session' })).toBeNull()
  expect(row('Finished reply').getByText('New output')).toBeInTheDocument()
  expect(row('Reviewed work').getByRole('button', { name: 'Unpin Research', pressed: true })).toBeVisible()
  expect(row('Unpinned done work').getByRole('button', { name: 'Mark Unpinned done work done', pressed: true })).toBeVisible()
  expect(row('Idle work').getByRole('button', { name: 'Pin Idle work', pressed: false })).toBeVisible()
  await act(async () => fireEvent.click(row('Reviewed work').getByRole('button', { name: 'Mark Reviewed work done', pressed: true })))
  await act(async () => fireEvent.click(row('Idle work').getByRole('button', { name: 'Mark Idle work done', pressed: false })))
  expect(props.onSetRowDone.mock.calls).toEqual([[done, false], [idle, true]])

  select('Pinned')
  expect(screen.getAllByRole('listitem')).toHaveLength(2)
  fireEvent.click(row('Pinned side session').getByRole('button', { name: 'Open Pinned side session' }))
  expect(props.onViewSession).toHaveBeenCalledExactlyOnceWith(child)
  await act(async () => fireEvent.click(row('Pinned side session').getByRole('button', { name: 'Unpin Pinned side session' })))
  await act(async () => fireEvent.click(row('Reviewed work').getByRole('button', { name: 'Unpin Research' })))
  expect(props.board.pin.mock.calls).toEqual([[childPinKey(child.cardKey), false], [groupCardKey(groupId), false]])
})

it('shares the session menu, durable links and updated callbacks without offering reply imports', async () => {
  const final = session('outcome', 'Finished reply', { provider: 'codex' })
  const starting = session('run-start', 'Starting work', { kind: 'run', cardKey: 'run:run-start', lastTurn: null, opensIn: null })
  const before = actions()
  const current = actions()
  const { rerender } = render(view([final, starting], before))
  select('Recent')
  const show = vi.fn((event: Event) => (event as CustomEvent<LinkRequest>).detail.address)
  window.addEventListener(SHOW_LINKS, show)
  onTestFinished(() => window.removeEventListener(SHOW_LINKS, show))
  expect(screen.queryByRole('button', { name: /Use latest reply/ })).toBeNull()
  expect(row('Starting work').queryByRole('button', { name: /More actions/ })).toBeNull()
  fireEvent.click(row('Finished reply').getByRole('button', { name: /More actions/ }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Related work' }))
  expect(show).toHaveReturnedWith({ url: 'orbit://session/codex/outcome' })
  rerender(view([final, starting], current))
  fireEvent.click(row('Finished reply').getByRole('button', { name: 'Open Finished reply' }))
  expect(current.onViewSession).toHaveBeenCalledExactlyOnceWith(final)
  expect(before.onViewSession).not.toHaveBeenCalled()
})

it('keeps Home and Plan in the same working order through tool calls, navigation and new arrivals', () => {
  const order: BoardOrder = new Map()
  const props = actions()
  const working = (id: string, seconds: number) => {
    const at = new Date(props.now - seconds * 1000).toISOString()
    return session(id, id, { lastTurn: 'in_progress', processRunning: true, recordActivityAt: at, lastActivityAt: at })
  }
  const a = working('Alpha', 1), b = working('Beta', 2), c = working('Gamma', 3)
  const renderView = (home: boolean, rows: OutsideRow[]) => {
    const shared = { ...props, order, families: outside.sessionFamilies(rows, props.now, pinnedOnBoard(EMPTY_LAYOUT)), layout: EMPTY_LAYOUT }
    return home ? <Board {...shared} board={undefined} /> : <Attention {...shared} />
  }
  const { rerender } = render(renderView(true, [a, b, c]))
  const titles = () => Array.from(document.querySelectorAll('[data-card-key]'), li => li.getAttribute('aria-label'))
  const initial = ['Alpha', 'Beta', 'Gamma']
  expect(titles()).toEqual(initial)
  const homeClass = screen.getByRole('listitem', { name: 'Alpha' }).className
  rerender(renderView(false, [a, b, working('Gamma', 0)]))
  select('Working')
  expect(titles()).toEqual(initial)
  expect(screen.getByRole('listitem', { name: 'Alpha' }).className).toBe(homeClass)
  expect(screen.queryByText('Use reply')).toBeNull()
  rerender(renderView(false, [a, working('Beta', 0), c]))
  expect(titles()).toEqual(initial)
  const d = working('Delta', 4)
  rerender(renderView(false, [a, b, c, d]))
  expect(titles()).toEqual(['Delta', ...initial])
  rerender(renderView(true, [a, b, working('Gamma', 0), d]))
  expect(titles()).toEqual(['Delta', ...initial])
})

it('shows seven working sessions as two cards and keeps their order as children become active', () => {
  const props = actions()
  const working = (id: string, seconds: number, parentId?: string) => {
    const at = new Date(props.now - seconds * 1000).toISOString()
    return session(id, id, { parentId, lastTurn: 'in_progress', processRunning: true, lastActivityAt: at })
  }
  const show = (age: number) => view([
    working('Alpha', 3), working('Beta', 4), working('One', 1, 'Alpha'), working('Two', 5, 'Alpha'),
    working('Three', 6, 'Alpha'), working('Four', 7, 'Alpha'), working('Five', age, 'Beta'),
  ], props)
  const { rerender } = render(show(2))
  select('Working')
  const titles = () => screen.getAllByRole('listitem').map(li => li.getAttribute('aria-label'))
  expect(tab('Working')).toHaveAccessibleDescription('2')
  expect(titles()).toEqual(['Alpha', 'Beta'])
  rerender(show(0))
  expect(titles()).toEqual(['Alpha', 'Beta'])
  fireEvent.click(row('Alpha').getByRole('button', { name: '4 side sessions working' }))
  expect(row('Alpha').getAllByRole('listitem')).toHaveLength(4)
  fireEvent.click(row('Alpha').getByRole('button', { name: 'Open Two' }))
  expect(props.onViewSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'Two' }))
})

it('lifts an idle parent into Working and keeps completed children and the last visit under it in Recent', () => {
  const props = actions()
  const parent = session('parent', 'Parent')
  const child = session('child', 'Child', { parentId: parent.id, lastTurn: 'in_progress', processRunning: true })
  const visits = new SideVisits()
  const show = (side: OutsideRow) => <Attention {...props} layout={EMPTY_LAYOUT} sideVisits={visits}
    families={outside.sessionFamilies([parent, side], props.now)} />
  const { rerender } = render(show(child))
  select('Working')
  expect(tab('Recent')).toHaveAccessibleDescription('0')
  expect(row('Parent').getByRole('button', { name: '1 side session working' })).toBeVisible()
  visits.record(child.id, child.cardKey, parent.cardKey)
  rerender(show({ ...child, processRunning: false, lastTurn: 'completed', markedDoneAt: new Date(props.now + 1000).toISOString() }))
  expect(tab('Working')).toHaveAccessibleDescription('0')
  select('Recent')
  expect(tab('Recent')).toHaveAccessibleDescription('1')
  expect(row('Parent').getByText(/Last visited side session/)).toBeVisible()
  expect(row('Parent').getByRole('button', { name: 'Mark Child done', pressed: true })).toBeVisible()
})

it('keeps a completed child reachable under its older parent in Recent', () => {
  const props = actions()
  const parent = session('older', 'Older', { lastActivityAt: new Date(props.now - 2 * outside.RECENT_MS).toISOString() })
  const child = session('done', 'Done', { parentId: parent.id, markedDoneAt: new Date(props.now + 1000).toISOString() })
  render(view([parent, child], props))
  select('Recent')
  expect(tab('Recent')).toHaveAccessibleDescription('1')
  fireEvent.click(row('Older').getByRole('button', { name: '1 side session' }))
  expect(row('Older').getByRole('button', { name: 'Open Done' })).toBeVisible()
})

it.each([true, false])('keeps pins in order and opens the exact child when its parent leaves (direct pin %s)', direct => {
  const props = actions()
  const parent = session('parent', 'Parent')
  const first = session('first', 'First', { parentId: parent.id })
  const second = session('second', 'Second', { parentId: parent.id })
  const request = session('request', 'Request', { parentId: first.id, needsYou: true })
  const layout = { ...EMPTY_LAYOUT, pinned: [second.cardKey, direct ? childPinKey(first.cardKey) : first.cardKey] }
  const { rerender } = render(view([parent, first, second, request], props, layout))
  select('Pinned')
  const titles = () => screen.getAllByRole('listitem').map(li => li.getAttribute('aria-label'))
  expect(titles()).toEqual(['Second', 'First'])
  rerender(view([parent, first, { ...second, recordActivityAt: new Date(props.now + 1000).toISOString() }, request], props, layout))
  expect(titles()).toEqual(['Second', 'First'])
  rerender(view([first, second, request], props, layout))
  expect(titles()).toEqual(['Second', 'First'])
  fireEvent.click(row('First').getByRole('button', { name: 'Open First' }))
  expect(props.onViewSession).toHaveBeenCalledExactlyOnceWith(first)
  select('Needs You')
  fireEvent.click(row('First').getByRole('button', { name: 'Review Request' }))
  expect(props.onViewSession).toHaveBeenLastCalledWith(request)
})

it('advances unchanged cards across a minute boundary only on the board tick', () => {
  const props = actions()
  const projection = createBoardProjection(props.now, true)
  const at = new Date(props.now - 59_000).toISOString()
  const parent = session('parent', 'Parent', { lastActivityAt: at })
  const child = session('child', 'Child', { parentId: parent.id, lastActivityAt: at })
  const other = session('other', 'Other')
  const show = () => <Attention {...props} families={projection.families} layout={projection.layout} now={projection.clockAt} />
  projection.updateRows('outside', [parent, child, other], undefined, props.now)
  const { rerender } = render(show())
  select('Recent')
  const card = vi.spyOn(cards, 'SessionCard')
  onTestFinished(() => { card.mockRestore() })
  projection.updateRows('outside', [{ ...other, title: 'Renamed' }], new Set([other.id]), props.now + 2000)
  rerender(show())
  expect(card.mock.calls.map(([props]) => props.row.id)).toEqual(['other'])
  expect(row('Parent').getByText(/Just now/)).toBeVisible()
  projection.clock(props.now + 2000, true)
  rerender(show())
  expect(row('Parent').getByText(/1m ago/)).toBeVisible()
})

it('skips child comparisons when a compact pin crosses a minute boundary', () => {
  const props = actions()
  const at = new Date(props.now - 59_000).toISOString()
  const seenAt = new Date(props.now).toISOString()
  const parent = session('parent', 'Parent', { lastActivityAt: at, seenAt })
  const child = session('child', 'Child', { lastActivityAt: at, seenAt, parentId: parent.id })
  const layout = { ...EMPTY_LAYOUT, pinned: [parent.cardKey] }
  const families = outside.sessionFamilies([parent, child], props.now, pinnedOnBoard(layout))
  const show = (offset: number) => <Attention {...props} now={props.now + offset} families={families} layout={layout} />
  const { rerender } = render(show(0))
  select('Pinned')
  const side = families[0]!.children[0]!
  const read = vi.fn(() => child)
  Object.defineProperty(side, 'row', { get: read })
  rerender(show(5000))
  expect(read).not.toHaveBeenCalled()
  fireEvent.click(row('Parent').getByRole('button', { name: 'Details for Parent' }))
  fireEvent.click(row('Parent').getByRole('button', { name: '1 side session' }))
  expect(read).toHaveBeenCalled()
  expect(screen.getByRole('list', { name: 'Side sessions' })).toHaveTextContent('1m ago')
})

it('keeps a live timer and its closed side list untouched across a minute tick', () => {
  const props = actions()
  const at = new Date(props.now - 59_000).toISOString()
  const parent = session('parent', 'Parent', { lastActivityAt: at, lastTurn: 'in_progress', processRunning: true,
    step: { tool: null, text: 'Running', startedAt: at } })
  const child = session('child', 'Child', { parentId: parent.id, lastActivityAt: at })
  const families = outside.sessionFamilies([parent, child], props.now)
  const show = (offset: number) => <Attention {...props} now={props.now + offset} families={families} layout={EMPTY_LAYOUT} />
  const { rerender } = render(show(0))
  select('Working')
  const card = vi.spyOn(cards, 'SessionCard')
  const activity = vi.spyOn(outside, 'activityAt')
  onTestFinished(() => { vi.restoreAllMocks() })
  rerender(show(5000))
  expect(card).not.toHaveBeenCalled()
  expect(activity).not.toHaveBeenCalledWith(child)
  fireEvent.click(row('Parent').getByRole('button', { name: '1 side session' }))
  expect(screen.getByRole('list', { name: 'Side sessions' })).toHaveTextContent('1m ago')
})

it('shows new child output on a read parent in a pinned group', () => {
  const parent = session('parent', 'Parent', { seenAt: new Date(Date.now() + 60_000).toISOString() })
  const child = session('child', 'Child', { parentId: parent.id })
  const other = session('other', 'Other')
  render(view([parent, child, other], actions(), {
    groups: [{ id: 'research', label: 'Research' }],
    groupOf: { [parent.cardKey]: 'research', [other.cardKey]: 'research' }, pinned: [groupCardKey('research')],
  }))
  select('Recent')
  expect(row('Parent').getByText('New output')).toBeVisible()
  expect(row('Parent').getByRole('button', { name: '1 side session with new output' })).toBeVisible()
})

it('checks child ages only for open lists when the parent age stays the same', () => {
  const props = actions()
  const parent = session('parent', 'Parent', { lastActivityAt: new Date(props.now - 5000).toISOString() })
  const child = session('child', 'Child', { parentId: parent.id, lastActivityAt: new Date(props.now - 58000).toISOString() })
  const families = outside.sessionFamilies([parent, child], props.now)
  const show = (offset: number) => <Attention {...props} now={props.now + offset} families={families} layout={EMPTY_LAYOUT} />
  const { rerender } = render(show(0))
  select('Recent')
  const activity = vi.spyOn(outside, 'activityAt')
  onTestFinished(() => { activity.mockRestore() })
  rerender(show(1000))
  expect(activity).not.toHaveBeenCalledWith(child)
  fireEvent.click(row('Parent').getByRole('button', { name: '1 side session' }))
  const sides = within(screen.getByRole('list', { name: 'Side sessions' }))
  expect(sides.getByText('Just now')).toBeVisible()
  rerender(show(3000))
  expect(sides.getByText('1m ago')).toBeVisible()
})

it('keeps pinned group order across parent changes and navigation and unpins the actual group', async () => {
  const props = { ...actions(), pinOrder: { current: new Map() } }
  const child = session('child', 'Independent child', { parentId: 'missing-parent', lastActivityAt: new Date(props.now + 100).toISOString() })
  const other = session('other', 'Other', { parentId: 'missing-parent' })
  const group = groupCardKey('research')
  const layout = {
    groups: [{ id: 'research', label: 'Research' }],
    groupOf: { [other.cardKey]: 'research', [child.cardKey]: 'research' }, pinned: [group],
  }
  const { rerender } = render(view([child, other], props, layout))
  select('Pinned')
  expect(row('Independent child').getByRole('button', { name: 'Unpin Research' })).toBeVisible()
  const parent = session('missing-parent', 'Returned')
  const titles = () => screen.getAllByRole('listitem').map(li => li.getAttribute('aria-label'))
  rerender(view([child, other, parent], props, layout))
  expect(titles()).toEqual(['Independent child', 'Other'])
  const newer = { ...other, recordActivityAt: new Date(props.now + 1000).toISOString() }
  const folded = outside.sessionFamilies([child, newer, parent], props.now, pinnedOnBoard(layout))
  const show = (name: string) => <Attention {...props} layout={layout}
    families={[...folded, ...outside.sessionFamilies([session('unrelated', name)], props.now)]} />
  rerender(show('Before'))
  expect(titles()).toEqual(['Independent child', 'Other'])
  const keep = vi.spyOn(board, 'keepPlaces')
  onTestFinished(() => { keep.mockRestore() })
  rerender(show('After'))
  expect(keep).not.toHaveBeenCalled()
  rerender(<div />)
  rerender(show('After'))
  select('Pinned')
  expect(titles()).toEqual(['Independent child', 'Other'])
  rerender(view([child, newer], props, layout))
  expect(titles()).toEqual(['Independent child', 'Other'])
  await act(async () => fireEvent.click(row('Independent child').getByRole('button', { name: 'Unpin Research' })))
  expect(props.board.pin).toHaveBeenCalledExactlyOnceWith(group, false)
})

it('classifies one affected family and renders one changed child at scale, including hidden catch-up', async () => {
  const rows = new Map<string, OutsideRow>()
  for (let i = 0; i < 20; i++) {
    const parent = session(`parent-${i}`, `Parent ${i}`, { needsYou: true })
    rows.set(parent.id, parent)
    for (let j = 0; j < (i < 10 ? 8 : 7); j++) {
      const child = session(`child-${i}-${j}`, `Child ${i}.${j}`, { parentId: parent.id, needsYou: true })
      rows.set(child.id, child)
    }
  }
  for (let i = 0; i < 1_830; i++) {
    const history = session(`history-${i}`, `History ${i}`, { markedDoneAt: new Date(Date.now() + 60_000).toISOString() })
    rows.set(history.id, history)
  }
  const bridge = createFixtureBridge()
  const fire = broadcasts(bridge)
  const list = vi.spyOn(bridge.outside, 'list').mockImplementation(async ids => ids ? ids.flatMap(id => rows.get(id) ?? []) : [...rows.values()])
  const familyReads = vi.spyOn(sessionCards, 'familyCardProps')
  const arrange = vi.spyOn(board, 'arrangeBoard')
  const activity = vi.spyOn(outside, 'activityAt')
  const cardRenders = vi.spyOn(cards, 'SessionCard')
  const chipRenders = vi.spyOn(chips, 'TicketChip')
  const rowRenders = vi.spyOn(brands, 'HostBadge')
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  onTestFinished(() => { vi.restoreAllMocks() })
  const props = actions()
  function ProjectedAttention() {
    const { projection } = useOrbit(bridge)
    return <Attention families={projection.families} layout={projection.layout} {...props} now={projection.clockAt} />
  }
  await act(async () => { render(<ProjectedAttention />) })
  expect(rows.size).toBe(2_000)
  expect(screen.getAllByRole('listitem')).toHaveLength(20)
  expect(tab('Recent')).toHaveAccessibleDescription('1830')
  expect(familyReads).toHaveBeenCalledTimes(1_850)
  expect(cardRenders).toHaveBeenCalledTimes(20)
  expect(rowRenders).toHaveBeenCalledTimes(20)

  for (const button of screen.getAllByRole('button', { name: /^\d+ side sessions$/ })) fireEvent.click(button)
  expect(screen.getAllByRole('listitem')).toHaveLength(170)
  const rename = (id: string, title: string) => rows.set(id, { ...rows.get(id)!, title })
  const clear = () => {
    for (const spy of [activity, chipRenders, arrange, list, familyReads, cardRenders, rowRenders]) spy.mockClear()
  }
  clear()
  rename('child-3-5', 'Visible update')
  await fire({ kind: 'outside', outsideIds: ['child-3-5'] })
  expect(list.mock.calls).toEqual([[['child-3-5']]])
  expect(activity.mock.calls.filter(([row]) => 'parentId' in row && row.parentId && row.parentId !== 'parent-3')).toHaveLength(0)
  expect(familyReads.mock.calls.map(([family]) => family.row.id)).toEqual(['parent-3'])
  expect(arrange).not.toHaveBeenCalled()
  expect(cardRenders).toHaveBeenCalledTimes(1)
  expect(rowRenders).toHaveBeenCalledTimes(1)
  expect(chipRenders).toHaveBeenCalledTimes(2) // the parent and the one changed child
  expect(screen.getByRole('button', { name: 'Open Visible update' })).toBeInTheDocument()

  clear()
  hidden.mockReturnValue(true)
  for (const title of ['Pending update', 'Caught up']) {
    rename('child-12-6', title)
    await fire({ kind: 'outside', outsideIds: ['child-12-6'] })
  }
  expect(list).not.toHaveBeenCalled()
  expect(familyReads).not.toHaveBeenCalled()
  expect(cardRenders).not.toHaveBeenCalled()
  expect(rowRenders).not.toHaveBeenCalled()
  expect(chipRenders).not.toHaveBeenCalled()
  hidden.mockReturnValue(false)
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(list).toHaveBeenCalledTimes(1)
  expect(familyReads.mock.calls.map(([family]) => family.row.id)).toEqual(['parent-12'])
  expect(arrange).not.toHaveBeenCalled()
  expect(cardRenders).toHaveBeenCalledTimes(1)
  expect(rowRenders).toHaveBeenCalledTimes(1)
  expect(chipRenders).toHaveBeenCalledTimes(2) // the parent and the one changed child
  expect(screen.getByRole('button', { name: 'Open Caught up' })).toBeInTheDocument()

  select('Working')
  clear()
  rename('child-19-6', 'Off-tab update')
  await fire({ kind: 'outside', outsideIds: ['child-19-6'] })
  expect(familyReads.mock.calls.map(([family]) => family.row.id)).toEqual(['parent-19'])
  expect(arrange).not.toHaveBeenCalled()
  expect(cardRenders).not.toHaveBeenCalled()
  expect(rowRenders).not.toHaveBeenCalled()
  expect(chipRenders).not.toHaveBeenCalled()
})

function countIndexedReads<T>(items: T[], read: () => void): T[] {
  for (let i = 0; i < items.length; i++) {
    const value = items[i]!
    Object.defineProperty(items, i, { get() { read(); return value }, configurable: true })
  }
  return items
}

it.each([200, 2_000])('reads only the changed ordered card and skips tab reindexing among %i families', async (size) => {
  onTestFinished(() => { vi.restoreAllMocks() })
  const props = actions()
  const bridge = createFixtureBridge()
  const fire = broadcasts(bridge)
  let working = session('working', 'Before', { lastTurn: 'in_progress', processRunning: true })
  const archived = Array.from({ length: size - 1 }, (_, i) => session(`archive-${i}`, `Archive ${i}`, {
    markedDoneAt: new Date(props.now + 60_000).toISOString(),
  }))
  vi.spyOn(bridge.outside, 'list').mockImplementation(async ids => ids ? [working] : [working, ...archived])
  const reads = { families: 0, priorCards: 0, tabBoardCards: 0 }
  let measuring = false
  let patching = false
  const arrange = vi.spyOn(board, 'arrangeBoard')
  const order = board.steadyOrder
  const patch = board.patchSteadyCards
  const ordered = vi.spyOn(board, 'steadyOrder').mockImplementation((...args) =>
    countIndexedReads(order(...args), () => {
      if (measuring) reads[patching ? 'priorCards' : 'tabBoardCards']++
    }),
  )
  const patched = vi.spyOn(board, 'patchSteadyCards').mockImplementation((...args) => {
    patching = true
    try {
      return Reflect.apply(patch, undefined, args)
    } finally {
      patching = false
    }
  })
  const seen = new WeakSet<outside.SessionFamily[]>()
  function ProjectedAttention() {
    const { projection } = useOrbit(bridge)
    const families = projection.families
    if (!seen.has(families)) {
      seen.add(families)
      countIndexedReads(families, () => { if (measuring && patching) reads.families++ })
    }
    return <Attention {...props} families={families} layout={projection.layout} now={projection.clockAt} />
  }

  await act(async () => { render(<ProjectedAttention />) })
  expect(tab('Working')).toHaveAccessibleDescription('1')
  expect(tab('Recent')).toHaveAccessibleDescription(String(size - 1))
  select('Working')
  arrange.mockClear()
  ordered.mockClear()
  patched.mockClear()
  measuring = true
  try {
    working = { ...working, title: 'After' }
    await fire({ kind: 'outside', outsideIds: [working.id] })
  } finally {
    measuring = false
  }
  expect(patched).toHaveBeenCalledTimes(1)
  expect(arrange).not.toHaveBeenCalled()
  expect(ordered).not.toHaveBeenCalled()
  expect(reads).toEqual({ families: 0, priorCards: 1, tabBoardCards: 0 })
  expect(row('After').getByRole('button', { name: 'Open After' })).toBeVisible()
  expect(tab('Recent')).toHaveAccessibleDescription(String(size - 1))
})

it('keeps Working group members in place as activity advances beside 2,000 completed families', async () => {
  onTestFinished(() => { vi.restoreAllMocks() })
  const props = actions()
  const bridge = createFixtureBridge()
  const fire = broadcasts(bridge)
  const date = (offset: number) => new Date(props.now + offset).toISOString()
  const work = (id: string, title: string, offset: number) => session(id, title, {
    lastTurn: 'in_progress', processRunning: true, recordActivityAt: date(offset), lastActivityAt: date(offset),
  })
  const first = work('first', 'First', -2_000)
  let second = work('second', 'Second', -3_000)
  const archived = Array.from({ length: 2_000 }, (_, i) => session(`archive-${i}`, `Archive ${i}`, {
    markedDoneAt: date(60_000),
  }))
  const id = 'research'
  const layout = {
    groups: [{ id, label: 'Research' }],
    groupOf: { [first.cardKey]: id, [second.cardKey]: id },
    pinned: [groupCardKey(id)],
  }
  vi.spyOn(bridge.board, 'layout').mockResolvedValue(layout)
  vi.spyOn(bridge.outside, 'list').mockImplementation(async ids => ids ? [second] : [first, second, ...archived])
  const arrange = vi.spyOn(board, 'arrangeBoard')
  const classify = vi.spyOn(sessionCards, 'familyCardProps')
  const renders = vi.spyOn(cards, 'SessionCard')
  const build = vi.fn()
  const makeRows = attentionTabs
  vi.spyOn(attentionRows, 'attentionTabs').mockImplementation(layout => {
    const rows = makeRows(layout)
    return { ...rows, build: (...args) => { build(); return rows.build(...args) } }
  })
  function ProjectedAttention() {
    const { projection } = useOrbit(bridge)
    return <Attention {...props} families={projection.families} layout={projection.layout} now={projection.clockAt} />
  }
  const titles = () => screen.getAllByRole('listitem').map(item => item.getAttribute('aria-label'))
  await act(async () => { render(<ProjectedAttention />) })
  select('Working')
  expect(titles()).toEqual(['First', 'Second'])
  expect(tab('Recent')).toHaveAccessibleDescription('2000')
  arrange.mockClear()
  classify.mockClear()
  renders.mockClear()
  build.mockClear()

  second = work(second.id, 'Second advanced', -1_000)
  await fire({ kind: 'outside', outsideIds: [second.id] })
  expect(arrange).not.toHaveBeenCalled()
  expect(build).not.toHaveBeenCalled()
  expect(classify.mock.calls.map(([family]) => family.row.id)).toEqual([second.id])
  expect(renders.mock.calls.map(([props]) => props.row.id)).toEqual([second.id])
  expect(titles()).toEqual(['First', 'Second advanced'])
  select('Pinned')
  expect(titles()).toEqual(['First', 'Second advanced'])
  expect(tab('Recent')).toHaveAccessibleDescription('2000')
})

it('reads no visible Recent rows when a completed session beyond the first page is renamed', async () => {
  onTestFinished(() => { vi.restoreAllMocks() })
  const props = actions()
  const bridge = createFixtureBridge()
  const fire = broadcasts(bridge)
  const at = new Date(props.now - 1_000).toISOString()
  const done = new Date(props.now + 60_000).toISOString()
  const archived = Array.from({ length: 2_000 }, (_, i) => session(`archive-${String(i).padStart(4, '0')}`, `Archive ${i}`, {
    lastActivityAt: at, recordActivityAt: at, markedDoneAt: done,
  }))
  vi.spyOn(bridge.outside, 'list').mockImplementation(async ids => ids ? [archived[149]!] : archived)
  const arrange = vi.spyOn(board, 'arrangeBoard')
  const renders = vi.spyOn(cards, 'SessionCard')
  const reads = { visibleRows: 0, renderedItems: 0, editedPageRows: 0 }
  let directoryReads = 0
  let measuring = false
  const makeRows = attentionTabs
  vi.spyOn(attentionRows, 'attentionTabs').mockImplementation(layout => {
    const rows = makeRows(layout)
    return {
      ...rows,
      build(...args) {
        const result = rows.build(...args)
        countIndexedReads(result.tabs.recent.pages[0] ?? [], () => { if (measuring) reads.visibleRows++ })
        countIndexedReads(result.tabs.recent.pages[1] ?? [], () => { if (measuring) reads.editedPageRows++ })
        countIndexedReads(result.tabs.recent.pages, () => { if (measuring) directoryReads++ })
        return result
      },
    }
  })
  const readPage = tabPage
  const page = vi.spyOn(attentionRows, 'tabPage').mockImplementation((...args) =>
    countIndexedReads(readPage(...args), () => { if (measuring) reads.renderedItems++ }),
  )
  function ProjectedAttention() {
    const { projection } = useOrbit(bridge)
    return <Attention {...props} families={projection.families} layout={projection.layout} now={projection.clockAt} />
  }
  await act(async () => { render(<ProjectedAttention />) })
  select('Recent')
  expect(screen.getAllByRole('listitem')).toHaveLength(100)
  expect(row('Archive 99').getByRole('button', { name: 'Open Archive 99' })).toBeVisible()
  arrange.mockClear()
  renders.mockClear()
  page.mockClear()

  archived[149] = { ...archived[149]!, title: 'Renamed beyond the page' }
  measuring = true
  try {
    await fire({ kind: 'outside', outsideIds: [archived[149]!.id] })
  } finally {
    measuring = false
  }
  expect(reads).toEqual({ visibleRows: 0, renderedItems: 0, editedPageRows: 100 })
  // The directory has 20 entries. Comparing the visible prefix can read the first entry again.
  expect(directoryReads).toBeLessThanOrEqual(21)
  expect(page).not.toHaveBeenCalled()
  expect(arrange).not.toHaveBeenCalled()
  expect(renders).not.toHaveBeenCalled()
  expect(tab('Recent')).toHaveAccessibleDescription('2000')
  expect(screen.queryByRole('listitem', { name: 'Renamed beyond the page' })).toBeNull()

  fireEvent.click(screen.getByRole('button', { name: 'Show more sessions' }))
  expect(screen.getAllByRole('listitem')).toHaveLength(200)
  expect(row('Renamed beyond the page').getByRole('button', { name: 'Open Renamed beyond the page' })).toBeVisible()
})

it('matches fresh Plan ordering through named moves, parent changes, pin shortcuts and hidden catch-up', async () => {
  onTestFinished(() => { vi.restoreAllMocks() })
  const props = actions()
  const bridge = createFixtureBridge()
  const fire = broadcasts(bridge)
  const date = (offset: number) => new Date(props.now + offset).toISOString()
  const work = (id: string, offset: number, extra?: Partial<OutsideRow>) => session(id, id, {
    lastTurn: 'in_progress', processRunning: true, recordActivityAt: date(offset), lastActivityAt: date(offset), ...extra,
  })
  let parent = work('Parent', -1_000)
  let child = work('Child', -3_000, { parentId: parent.id })
  let other = work('Other', -2_000)
  const rows = new Map([parent, child, other].map(item => [item.id, item]))
  const group = groupCardKey('research')
  let layout = EMPTY_LAYOUT
  const savedLayout = vi.spyOn(bridge.board, 'layout').mockImplementation(async () => layout)
  const list = vi.spyOn(bridge.outside, 'list').mockImplementation(async ids => ids ? ids.flatMap(id => rows.get(id) ?? []) : [...rows.values()])
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  let clock = props.now
  function ProjectedAttention() {
    const { projection } = useOrbit(bridge)
    clock = projection.now
    return <Attention {...props} families={projection.families} layout={projection.layout} now={projection.clockAt} />
  }

  let fullOrder: board.BoardCard[] = []
  let fullPins: PinOrder = new Map()
  function check() {
    const families = board.boardFamilies([...rows.values()].sort(board.compareBoardRows), layout, clock)
    fullOrder = board.steadyOrder(fullOrder, board.arrangeBoard(families, layout))
    const fresh = attentionTabs(layout).build(fullOrder, fullPins)
    fullPins = fresh.order
    for (const [key, name] of [['needs_you', 'Needs You'], ['working', 'Working'], ['recent', 'Recent'], ['pinned', 'Pinned']] as const) {
      select(name)
      expect(tab(name)).toHaveAccessibleDescription(String(fresh.tabs[key].length))
      expect(screen.queryAllByRole('listitem').map(item => item.getAttribute('aria-label')))
        .toEqual(tabPage(fresh.tabs[key]).map(item => outside.rowTitle(item.row)))
    }
  }
  const update = (item: OutsideRow) => {
    rows.set(item.id, item)
    return fire({ kind: 'outside', outsideIds: [item.id] })
  }

  await act(async () => { render(<ProjectedAttention />) })
  check()
  other = work('Other', -500, { title: 'Moved in activity' })
  await update(other)
  check()
  child = { ...child, needsYou: true, waitingReason: 'question' }
  await update(child)
  check()
  layout = {
    groups: [{ id: 'research', label: 'Research' }],
    groupOf: { [other.cardKey]: 'research', [parent.cardKey]: 'research' },
    pinned: [childPinKey(child.cardKey), group],
  }
  await fire({ kind: 'board' })
  expect(savedLayout).toHaveBeenCalled()
  check()
  const arrange = vi.spyOn(board, 'arrangeBoard')
  for (const title of ['Renamed pinned parent', 'Renamed again']) {
    arrange.mockClear()
    parent = { ...parent, title }
    await update(parent)
    expect(arrange).not.toHaveBeenCalled()
    check()
  }
  child = { ...child, parentId: other.id }
  await update(child)
  check()

  list.mockClear()
  hidden.mockReturnValue(true)
  await update({ ...child, title: 'Hidden shortcut', needsYou: false })
  await update({ ...other, lastTurn: 'completed' })
  expect(list).not.toHaveBeenCalled()
  hidden.mockReturnValue(false)
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(list).toHaveBeenCalledTimes(1)
  check()
  layout = EMPTY_LAYOUT
  await fire({ kind: 'board' })
  check()
})

it('mounts only the requested pages of Recent and keeps the full count', () => {
  const rows = Array.from({ length: 210 }, (_, i) => session(String(i), 'Result ' + i))
  const cards = vi.spyOn(brands, 'HostBadge')
  onTestFinished(() => { vi.restoreAllMocks() })
  render(view(rows))
  expect(tab('Recent')).toHaveAccessibleDescription('210')
  select('Recent')
  expect(cards).toHaveBeenCalledTimes(100)
  fireEvent.click(screen.getByRole('button', { name: 'Show more sessions' }))
  expect(cards).toHaveBeenCalledTimes(200)
  fireEvent.click(screen.getByRole('button', { name: 'Show more sessions' }))
  expect(cards).toHaveBeenCalledTimes(210)
  expect(screen.queryByText('Show more sessions')).toBeNull()
})
