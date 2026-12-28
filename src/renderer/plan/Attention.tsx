import { Button, Text, VisuallyHidden } from '@orbit/design-system'
import { Pin } from 'lucide-react'
import { memo, useId, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import type { BoardActions, BoardProps } from '../board/Board'
import { SessionCard, SideListTime, type SessionCardProps, sameCardTime } from '../board/SessionCard'
import { ColumnIcon } from '../board/status'
import { useCardActions, useOrderedCards } from '../board/useSessionCards'
import { useDot } from '../state/useDot'
import { rovingFocus } from '../tabs/rovingFocus'
import { attentionTabs, type AttentionTab, type PinOrder } from './AttentionRows'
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

// Recent includes individually completed sessions and can run to thousands of rows.
const RECENT_PAGE = 100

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
  const cards = useOrderedCards(families, layout, order)
  const classify = useMemo(() => attentionTabs(layout), [layout])
  const local = useRef<PinOrder>(new Map())
  const previous = pinOrder ?? local
  const { tabs: sections, order: next } = useMemo(() => classify(cards, previous.current), [cards, classify, previous])
  useLayoutEffect(() => { previous.current = next }, [previous, next])
  // Choose once on arrival. Never move someone to another tab as work changes.
  const [selected, setSelected] = useState<AttentionTab>(() =>
    !sections.needs_you.length && sections.working.length ? 'working' : 'needs_you')
  const shown = sections[selected]
  const page = selected === 'recent' ? shown.slice(0, recentLimit) : shown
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
              {page.map(card => (
                <PlanCard key={card.row.cardKey} {...card} now={now} {...handlers} sideVisits={sideVisits}
                  polling={card.row.provider === 'dot' && dot?.state === 'ready' && dot.live === false}
                  sessionExtensions={sessionExtensions} />
              ))}
            </ul>
          </SideListTime.Provider>
        ) : <Text variant="body-sm" tone="secondary" className={styles.empty}>{tab.empty}</Text>}
        {page.length < shown.length && (
          <Button hierarchy="ghost" size="sm" onClick={() => setRecentLimit(limit => limit + RECENT_PAGE)}>
            Show more sessions
          </Button>
        )}
      </div>
    </section>
  )
}
