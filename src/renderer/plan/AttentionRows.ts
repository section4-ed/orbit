import { childPinKey, groupCardKey, keepPlaces, sessionPinKey, type BoardCard, type BoardCardPositions, type OrderedFamilyChange } from '../../shared/board'
import { familyMembers, rowTitle, type SessionFamily } from '../../shared/outside'
import type { BoardLayout, OutsideRow } from '../../shared/types'
import { familyCardProps } from '../board/useSessionCards'
import { liveTurn, type SessionCardProps } from '../board/SessionCard'

export type AttentionTab = 'needs_you' | 'working' | 'recent' | 'pinned'
type Item = Omit<SessionCardProps, 'now' | 'onView' | 'onSetDone' | 'onOpen'> & { pinKey: string }
export type PinOrder = Map<string, { input: Item[]; shown: Item[] }>
type Section = { card: Item; pinned: Item[]; recentDone: boolean }

export const RECENT_PAGE = 100

export type TabRows = { length: number; pages: Item[][]; positions: ReadonlyMap<string, number> }
type Tabs = Record<AttentionTab, TabRows>
type AttentionRows = { tabs: Tabs; order: PinOrder; positions: BoardCardPositions }

function indexTab(items: Item[]): TabRows {
  const positions = new Map<string, number>()
  const pages: Item[][] = []
  items.forEach((item, i) => {
    if (i % RECENT_PAGE === 0) pages.push([])
    pages[pages.length - 1]!.push(item)
    positions.set(item.row.cardKey, i)
  })
  return { length: items.length, pages, positions }
}

export function tabPage(tab: TabRows, limit = tab.length): Item[] {
  const items = tab.pages.slice(0, Math.ceil(limit / RECENT_PAGE)).flat()
  return items.length > limit ? items.slice(0, limit) : items
}

/** A replacement past the displayed pages shares their row arrays. */
export function sameTabPage(before: TabRows, after: TabRows, limit: number): boolean {
  if (before === after) return true
  const length = Math.min(before.length, limit)
  if (length !== Math.min(after.length, limit)) return false
  const pages = Math.ceil(length / RECENT_PAGE)
  for (let i = 0; i < pages; i++) {
    if (before.pages[i] !== after.pages[i]) return false
  }
  return true
}

// Keep tab snapshots immutable while copying only the pages that contain changed items.
function replaceTab(tab: TabRows, changed: Item[]): TabRows {
  if (!changed.length) return tab
  const pages = tab.pages.slice()
  const copied = new Set<number>()
  for (const item of changed) {
    const at = tab.positions.get(item.row.cardKey)!
    const page = Math.floor(at / RECENT_PAGE)
    if (!copied.has(page)) {
      pages[page] = pages[page]!.slice()
      copied.add(page)
    }
    pages[page]![at % RECENT_PAGE] = item
  }
  return { ...tab, pages }
}

function tabFor({ card, recentDone }: Section): Exclude<AttentionTab, 'pinned'> | undefined {
  return card.column !== 'previous' ? card.column : recentDone ? 'recent' : undefined
}

/** Group members keep their own family status. Only explicit side pins get a separate shortcut. */
export function attentionTabs(layout: BoardLayout) {
  const pins = new Set(layout.pinned)
  const groups = new Map(layout.groups.map(group => [groupCardKey(group.id), group.label]))
  const cache = new WeakMap<SessionFamily, Section>()
  function pinFor(row: OutsideRow) {
    const pinKey = pins.has(row.cardKey) ? row.cardKey : sessionPinKey(layout, row, pins)
    return { pinKey, pinned: pins.has(pinKey), pinTitle: groups.get(pinKey) }
  }

  function classify(family: SessionFamily, ordered?: BoardCard): Section {
    const stored = cache.get(family)
    if (stored) return stored

    const live = family.placement.column === 'working' ? liveTurn(family.placement, familyMembers(family)) : null
    const card = { ...familyCardProps(family, ordered), ...pinFor(family.row), live }
    const pinned: Item[] = []
    // A directly pinned thread still opens itself if its own parent leaves the board.
    if (pins.has(childPinKey(family.row.cardKey)) || (family.row.parentId && pins.has(family.row.cardKey))) {
      pinned.push({ row: family.row, ...family.ownPlacement, pinned: true, pinKey: card.pinKey })
    } else if (card.pinned) pinned.push(card)
    if (pins.size) {
      for (const { row, placement } of family.children) {
        const pin = pinFor(row)
        if (pin.pinned) pinned.push({ row, ...placement, ...pin, parentTitle: rowTitle(family.row) })
      }
    }
    // Plan includes completed work, even if only a child was marked done under an older parent.
    const recentDone = card.column === 'previous' && (card.cardDone || family.children.some(side => side.placement.done))
    const section = { card, pinned, recentDone }
    cache.set(family, section)
    return section
  }

  function build(cards: BoardCard[], previous: PinOrder): AttentionRows {
    const tabs: Record<AttentionTab, Item[]> = { needs_you: [], working: [], recent: [], pinned: [] }
    const byPin = new Map<string, Item[]>()
    const order: PinOrder = new Map()
    const positions = new Map<string, number>()
    function add(family: SessionFamily, index: number, ordered?: BoardCard) {
      positions.set(family.row.cardKey, index)
      const section = classify(family, ordered)
      const tab = tabFor(section)
      if (tab) tabs[tab].push(section.card)
      for (const item of section.pinned) {
        const group = byPin.get(item.pinKey)
        if (group) group.push(item)
        else byPin.set(item.pinKey, [item])
      }
    }
    cards.forEach((card, index) => {
      if (card.kind === 'session') add(card.family, index, card)
      else for (const member of card.members) add(member, index)
    })
    // A pinned group's members can fold under a returning parent. Keep their places across tool calls.
    for (const key of layout.pinned) {
      const items = byPin.get(key)
      if (!items) continue
      const before = previous.get(key)
      let shown = items
      if (before && items.length > 1) {
        shown = items.length === before.input.length && items.every((item, i) => item === before.input[i])
          ? before.shown
          : keepPlaces(before.shown, items, item => item.row.cardKey)
      }
      if (groups.has(key)) order.set(key, { input: items, shown })
      tabs.pinned.push(...shown)
    }
    return {
      tabs: {
        needs_you: indexTab(tabs.needs_you), working: indexTab(tabs.working),
        recent: indexTab(tabs.recent), pinned: indexTab(tabs.pinned),
      },
      order, positions,
    }
  }

  function patch(previous: AttentionRows, changes: OrderedFamilyChange[]): AttentionRows | undefined {
    if (!changes.length) return previous
    const changed: Record<AttentionTab, Item[]> = { needs_you: [], working: [], recent: [], pinned: [] }
    const groupsChanged = new Map<string, Map<string, Item>>()
    for (const { before, family, card } of changes) {
      const old = cache.get(before)
      if (!old) return
      const next = classify(family, card)
      const tab = tabFor(next)
      if (tab !== tabFor(old) || next.pinned.length !== old.pinned.length) return
      if (tab) changed[tab].push(next.card)
      for (let i = 0; i < next.pinned.length; i++) {
        const item = next.pinned[i]!
        const prior = old.pinned[i]!
        if (item.pinKey !== prior.pinKey || item.row.cardKey !== prior.row.cardKey) return
        changed.pinned.push(item)
        if (!previous.order.has(item.pinKey)) continue
        let group = groupsChanged.get(item.pinKey)
        if (!group) {
          group = new Map()
          groupsChanged.set(item.pinKey, group)
        }
        group.set(item.row.cardKey, item)
      }
    }
    const order = groupsChanged.size ? new Map(previous.order) : previous.order
    for (const [key, replacements] of groupsChanged) {
      const { input, shown } = order.get(key)!
      const replace = (item: Item) => replacements.get(item.row.cardKey) ?? item
      const next = input.map(replace)
      order.set(key, { input: next, shown: input === shown ? next : shown.map(replace) })
    }
    return {
      positions: previous.positions, order,
      tabs: {
        needs_you: replaceTab(previous.tabs.needs_you, changed.needs_you),
        working: replaceTab(previous.tabs.working, changed.working),
        recent: replaceTab(previous.tabs.recent, changed.recent),
        pinned: replaceTab(previous.tabs.pinned, changed.pinned),
      },
    }
  }

  return { build, patch }
}
