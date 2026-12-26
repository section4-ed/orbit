import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { arrangeBoard, patchSteadyCards, steadyOrder, unreadAt, type BoardCard } from '../../shared/board'
import type { SessionFamily } from '../../shared/outside'
import type { BoardLayout } from '../../shared/types'
import type { SessionCardProps } from './SessionCard'

/** A family has one placement, but Done acts on the parent. Ordered cards can highlight an unread child. */
export function familyCardProps(family: SessionFamily, ordered?: BoardCard) {
  const { row, children, waitingOn, ownPlacement } = family
  const { column, reason, unseen, done, background, jobs } = ordered ?? family.placement
  const unread = !ordered && column === 'recent' ? unreadAt(family) : 0
  return {
    row, sideSessions: children, waitingOn, ownPlacement, column, reason, unseen: unseen || !!unread, background, jobs,
    done: ownPlacement.done, cardDone: done, activeAt: new Date(unread || (ordered?.at ?? family.at)).toISOString(),
  }
}

/** The order a board last showed its cards in, per ownership and host combination, for steadyOrder. */
export type BoardOrder = Map<string, BoardCard[]>

/** A BoardOrder that lasts as long as the component holding it. */
export const useBoardOrder = (): BoardOrder => useState<BoardOrder>(() => new Map())[0]

// Home and Plan exchange the last committed order through the shell. Filtered
// boards have separate slots so a subset never replaces the full board.
export function useOrderedCards(families: SessionFamily[], layout: BoardLayout, order?: BoardOrder, key = 'all') {
  const local = useBoardOrder()
  const shown = order ?? local
  const last = useRef<{ layout: BoardLayout; cards: BoardCard[] }>()
  const cards = useMemo(() => {
    const previous = shown.get(key)
    if (previous && previous === last.current?.cards && last.current.layout === layout) {
      const patched = patchSteadyCards(previous, families)
      if (patched) return patched
    }
    return steadyOrder(previous ?? [], arrangeBoard(families, layout))
  }, [families, layout, shown, key])
  useLayoutEffect(() => {
    shown.set(key, cards)
    last.current = { layout, cards }
  }, [shown, key, cards, layout])
  return cards
}

type CardActions = Pick<SessionCardProps, 'onView' | 'onOpen' | 'onSetDone' | 'onPin' | 'onRename' | 'onApprove' | 'onViewShift'>

// Unchanged rows keep their callbacks even when the shell replaces its handlers.
export function useCardActions(actions: CardActions) {
  const latest = useRef(actions)
  useLayoutEffect(() => { latest.current = actions })
  const handlers = useMemo(() => ({
    onView: (row) => latest.current.onView(row),
    onOpen: (id) => latest.current.onOpen(id),
    onSetDone: (row, done) => latest.current.onSetDone(row, done),
    onPin: (key, pinned) => latest.current.onPin!(key, pinned),
    onRename: (row, title) => latest.current.onRename!(row, title),
    onApprove: (approval) => latest.current.onApprove!(approval),
    onViewShift: (id) => latest.current.onViewShift!(id),
  }) satisfies CardActions, [])
  return {
    ...handlers,
    onPin: actions.onPin && handlers.onPin,
    onRename: actions.onRename && handlers.onRename,
    onApprove: actions.onApprove && handlers.onApprove,
    onViewShift: actions.onViewShift && handlers.onViewShift,
  }
}
