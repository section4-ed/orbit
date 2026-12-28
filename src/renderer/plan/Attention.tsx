import { Button, Text, VisuallyHidden } from '@orbit/design-system'
import { Pin } from 'lucide-react'
import { memo, useId, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import { arrangeBoard, patchSteadyCards, steadyOrder } from '../../shared/board'
import { changesBetween } from '../board/boardFamilies'
import type { BoardActions, BoardProps } from '../board/Board'
import { SessionCard, SideListTime, type SessionCardProps, sameCardTime } from '../board/SessionCard'
import { ColumnIcon } from '../board/status'
import { useBoardOrder, useCardActions } from '../board/useSessionCards'
import { useDot } from '../state/useDot'
import { rovingFocus } from '../tabs/rovingFocus'
import { attentionTabs, RECENT_PAGE, sameTabPage, tabPage, type AttentionTab, type PinOrder, type TabRows } from './AttentionRows'
import styles from './Attention.module.css'

export type AttentionProps = Required<Pick<BoardProps, 'families' | 'layout' | 'onViewSession' | 'onSetRowDone' | 'onOpenOutside' | 'now'>> &
  { board: Pick<BoardActions, 'pin'>; pinOrder?: MutableRefObject<PinOrder> } &
  Pick<BoardProps, 'sideVisits' | 'order' | 'onRenameRow' | 'onApprove' | 'onViewShift' | 'sessionExtensions'>

// Plan has no drag handlers. Skip unchanged cards before deriving their display state.
const PlanCard = memo(function PlanCard(props: SessionCardProps) {
  return <SessionCard {...props} />
}, (before, after) => {
  const keys = Object.keys(before) as (keyof SessionCardProps)[]
  return keys.length === Object.keys(after).length &&
    keys.every(key => key === 'now' || before[key] === after[key]) &&
    sameCardTime(before, after.now)
})

type VisibleCardsProps = Pick<SessionCardProps, 'now' | 'sideVisits' | 'sessionExtensions'> &
  ReturnType<typeof useCardActions> & { shown: TabRows; limit: number; dotPolling: boolean }

const VisibleCards = memo(function VisibleCards({ shown, limit, dotPolling, ...props }: VisibleCardsProps) {
  // Keep a single keyed list so cards retain their state when they cross page boundaries.
  return tabPage(shown, limit).map(card => (
    <PlanCard key={card.row.cardKey} {...card} {...props} polling={card.row.provider === 'dot' && dotPolling} />
  ))
}, (before, after) => {
  const keys = Object.keys(before) as (keyof VisibleCardsProps)[]
  return keys.every(key => key === 'shown' || before[key] === after[key]) &&
    sameTabPage(before.shown, after.shown, after.limit)
})

const TABS = [
  { id: 'needs_you', label: 'Needs You', empty: 'No sessions need you right now.' },
  { id: 'working', label: 'Working', empty: 'No sessions are working right now.' },
  { id: 'recent', label: 'Recent', empty: 'No recent sessions.' },
  { id: 'pinned', label: 'Pinned', empty: 'No pinned sessions.' },
] as const

export function Attention({ families, layout, order, sideVisits, pinOrder, now, board, onViewSession, onSetRowDone,
  onOpenOutside, onRenameRow, onApprove, onViewShift, sessionExtensions }: AttentionProps) {
  const [recentLimit, setRecentLimit] = useState(RECENT_PAGE)
  const id = useId()
  const section = useRef<HTMLElement>(null)
  const tabs = useRef<HTMLDivElement>(null)
  const handlers = useCardActions({
    onView: onViewSession, onSetDone: onSetRowDone, onOpen: onOpenOutside, onPin: board.pin,
    onRename: onRenameRow, onApprove, onViewShift,
  })
  const dot = useDot().status
  const sections = useAttentionRows(families, layout, order, pinOrder)
  // Choose once on arrival. Never move someone to another tab as work changes.
  const [selected, setSelected] = useState<AttentionTab>(() =>
    !sections.needs_you.length && sections.working.length ? 'working' : 'needs_you')
  const shown = sections[selected]
  const limit = selected === 'recent' ? recentLimit : shown.length
  const tab = TABS.find(tab => tab.id === selected)!

  return (
    <section ref={section} className={styles.attention} aria-labelledby={`${id}-heading`}>
      <VisuallyHidden role="heading" aria-level={2} id={`${id}-heading`}>Session attention</VisuallyHidden>
      <div ref={tabs} className={styles.tabs} role="tablist" aria-label="Session attention" onKeyDown={rovingFocus}>
        {TABS.map(({ id: key, label }) => (
          <button
            key={key}
            type="button"
            className={styles.tab}
            role="tab"
            id={`${id}-${key}`}
            aria-label={label}
            aria-describedby={`${id}-${key}-count`}
            aria-controls={`${id}-list`}
            aria-selected={selected === key}
            tabIndex={selected === key ? 0 : -1}
            onClick={() => {
              // A pinned tab strip can be many rows below the first result of the new filter.
              if (section.current && tabs.current && tabs.current.getBoundingClientRect().top > section.current.getBoundingClientRect().top) {
                section.current.scrollIntoView({ block: 'start' })
              }
              setSelected(key)
            }}
          >
            {key === 'pinned' ? <Pin size={14} aria-hidden /> : <ColumnIcon column={key} />}
            <Text as="span" variant="body-emphasis-sm" tone="inherit">{label}</Text>
            <Text as="span" variant="body-xs" tone="inherit" id={`${id}-${key}-count`} className={styles.count}>
              {sections[key].length}
            </Text>
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`${id}-list`} aria-labelledby={`${id}-${selected}`} tabIndex={shown.length ? undefined : 0}>
        {shown.length ? (
          <SideListTime.Provider value={now}>
            <ul className={styles.list} aria-label={tab.label}>
              <VisibleCards shown={shown} limit={limit} now={now} {...handlers} sideVisits={sideVisits}
                dotPolling={dot?.state === 'ready' && dot.live === false} sessionExtensions={sessionExtensions} />
            </ul>
          </SideListTime.Provider>
        ) : <Text variant="body-sm" tone="secondary" className={styles.empty}>{tab.empty}</Text>}
        {limit < shown.length && (
          <Button hierarchy="ghost" size="sm" onClick={() => setRecentLimit(limit => limit + RECENT_PAGE)}>
            Show more sessions
          </Button>
        )}
      </div>
    </section>
  )
}

function useAttentionRows(
  families: AttentionProps['families'], layout: AttentionProps['layout'], order: AttentionProps['order'],
  pinOrder: AttentionProps['pinOrder'],
) {
  const localOrder = useBoardOrder()
  const shown = order ?? localOrder
  const localPins = useRef<PinOrder>(new Map())
  const pins = pinOrder ?? localPins
  const classify = useMemo(() => attentionTabs(layout), [layout])
  const committed = useRef<{
    families: typeof families; classify: typeof classify; pins: typeof pins
    cards: ReturnType<typeof steadyOrder>; sections: ReturnType<typeof classify.build>
  }>()
  const next = useMemo(() => {
    const cards = shown.get('all')
    const last = committed.current
    if (last && cards === last.cards && classify === last.classify && pins === last.pins) {
      const named = changesBetween(last.families, families)
      if (named) {
        const changes = patchSteadyCards(cards, { ...named, positions: last.sections.positions })
        const sections = changes && classify.patch(last.sections, changes)
        // For stable places Home can still use these cards to recover order when it remounts.
        if (sections) return { cards, sections }
      } else {
        const patched = patchSteadyCards(cards, families)
        if (patched) return { cards: patched, sections: classify.build(patched, pins.current) }
      }
    }
    const fresh = steadyOrder(cards ?? [], arrangeBoard(families, layout))
    return { cards: fresh, sections: classify.build(fresh, pins.current) }
  }, [families, classify, layout, shown, pins])
  useLayoutEffect(() => {
    shown.set('all', next.cards)
    pins.current = next.sections.order
    committed.current = { ...next, families, classify, pins }
  }, [next, shown, families, classify, pins])
  return next.sections.tabs
}
