import { childPinKey, groupCardKey, keepPlaces, sessionPinKey, type BoardCard } from '../../shared/board'
import { familyMembers, rowTitle, type SessionFamily } from '../../shared/outside'
import type { BoardLayout, OutsideRow } from '../../shared/types'
import { familyCardProps } from '../board/useSessionCards'
import { liveTurn, type SessionCardProps } from '../board/SessionCard'

export type AttentionTab = 'needs_you' | 'working' | 'recent' | 'pinned'
type Item = Omit<SessionCardProps, 'now' | 'onView' | 'onSetDone' | 'onOpen'> & { pinKey: string }
export type PinOrder = Map<string, { input: Item[]; shown: Item[] }>
type Section = { card: Item; pinned: Item[]; recentDone: boolean }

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

  return (cards: BoardCard[], previous: PinOrder) => {
    const tabs: Record<AttentionTab, Item[]> = { needs_you: [], working: [], recent: [], pinned: [] }
    const byPin = new Map<string, Item[]>()
    const order: PinOrder = new Map()
    function add({ card, pinned, recentDone }: Section) {
      if (card.column !== 'previous') tabs[card.column].push(card)
      else if (recentDone) tabs.recent.push(card)
      for (const item of pinned) {
        const group = byPin.get(item.pinKey)
        if (group) group.push(item)
        else byPin.set(item.pinKey, [item])
      }
    }
    for (const card of cards) {
      if (card.kind === 'session') add(classify(card.family, card))
      else for (const member of card.members) add(classify(member))
    }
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
    return { tabs, order }
  }
}
