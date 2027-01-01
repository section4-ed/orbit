import { HoverTooltip, Text, useHoverTooltip, VisuallyHidden } from '@orbit/design-system'
import { ChevronRight, MessageSquare } from 'lucide-react'
import { memo, useState, type ReactNode } from 'react'
import type { OutsideRow, StatusKind } from '../../shared/types'
import { formatAgo, sameAge } from '../../shared/status'
import { StatusIcon } from '../board/status'
import sideStyles from '../board/sideSessions.module.css'
import styles from './ConversationPanel.module.css'

/** One conversation the main one started, as a panel row shows it. What a caller does not supply is absent, not empty. */
export interface PanelRow {
  id: string
  title: string
  /** The board status whose icon and color it shows. */
  look: StatusKind
  lastActivityAt: string | null
  /** What it is doing or last did, as one line; null when nothing says. */
  latestLine: string | null
  /** What kind of conversation it is, when the panel lists more than one kind: an icon, named on hover and to a screen reader. */
  mark?: { icon: ReactNode; label: string }
  /** Show only a status icon in a project, keeping the kind available to assistive technology. */
  kindLabel?: string
  status?: string
  ticket?: string
  session?: OutsideRow
  attention?: string
}

/** A group of rows under a heading; a folded one shows only its heading until opened. */
export interface PanelGroup {
  label: string
  folded: boolean
  rows: readonly PanelRow[]
}

export interface ConversationPanelProps {
  /** The panel's accessible name. */
  label: string
  /** The main conversation, pinned on top under the caller's label. */
  pinned: { label: string }
  /** The rows in the caller's groups, in order; null until first read. Empty groups are not shown. */
  groups: readonly PanelGroup[] | null
  empty: string
  /** The row open beside the panel, or null for the main conversation. */
  openId: string | null
  now: number
  onOpen(id: string | null): void
  background?: ReactNode
  /** Collapse control beside the parent session. */
  top?: ReactNode
}

export function ConversationPanel({ label, pinned, groups, empty, openId, now, onOpen, top, background }: ConversationPanelProps) {
  const shown = groups?.filter((g) => g.rows.length > 0) ?? []
  const pinnedOpen = openId === null
  return (
    <aside className={styles.panel} aria-label={label}>
      <div className={styles.header}>
        <button type="button" className={styles.chat} aria-current={pinnedOpen || undefined} onClick={() => onOpen(null)}>
          <span className={styles.chatIcon}>
            <MessageSquare size={16} aria-hidden />
          </span>
          <Text variant="body-emphasis-sm" as="span" tone="inherit" className={styles.grow}>
            {pinned.label}
          </Text>
        </button>
        {top}
      </div>
      <div className={styles.groups}>
        {background}
        {shown.map((group) => (
          <Group key={group.label} group={group} openId={openId} now={now} onOpen={onOpen} />
        ))}
        {groups && !background && shown.length === 0 && (
          <Text variant="body-sm" tone="tertiary" as="p" className={styles.empty}>
            {empty}
          </Text>
        )}
      </div>
    </aside>
  )
}

/** A small icon named on hover and to screen readers: a row's kind (PanelRow's `mark`). */
function RowMark({ icon, label }: { icon: ReactNode; label: string }) {
  return (
    <HoverTooltip content={label} inline focusable={false} role="img" aria-label={label} className={styles.mark}>
      {icon}
    </HoverTooltip>
  )
}

/** One group: its name and count, then its rows. A folded group opens on click. */
export function Group({
  group,
  openId,
  now,
  onOpen,
}: Pick<ConversationPanelProps, 'openId' | 'now' | 'onOpen'> & {
  group: PanelGroup
}) {
  return (
    <PanelSection label={group.label} count={group.rows.length} folded={group.folded}
      selected={openId && group.rows.some(r => r.id === openId) ? openId : null}>
      {() => (
        <ul className={styles.rows}>
          {group.rows.map((r) => (
            <Row key={r.id} row={r} open={r.id === openId} now={now} onOpen={onOpen} />
          ))}
        </ul>
      )}
    </PanelSection>
  )
}

export function PanelSection({ label, count, folded, selected, children }: {
  label: string
  count: number
  folded: boolean
  selected: string | null
  children(): ReactNode
}) {
  // Reveal a newly selected search result, while allowing a deliberate collapse
  // even when the current session is in this group.
  const [fold, setFold] = useState({ expanded: !folded, collapsedFor: null as string | null })
  const open = fold.expanded || (selected !== null && selected !== fold.collapsedFor)
  const heading = (
    <>
      <Text variant="body-emphasis-sm" as="span" tone="inherit">
        {label}
      </Text>
      <Text variant="body-xs" as="span" tone="tertiary">
        {count}
      </Text>
    </>
  )
  return (
    <section className={styles.group} aria-label={label}>
      <button type="button" className={styles.heading} aria-expanded={open}
        onClick={() => setFold({ expanded: !open, collapsedFor: selected })}>
        <ChevronRight size={12} aria-hidden className={open ? sideStyles.chevronOpen : sideStyles.chevron} />
        {heading}
      </button>
      {open && children()}
    </section>
  )
}

type RowProps = { row: PanelRow; open: boolean; showStatus?: boolean } & Pick<ConversationPanelProps, 'onOpen' | 'now'>

export const Row = memo(function Row({ row, open, onOpen, now, showStatus }: RowProps) {
  const compact = row.session && !row.mark
  const title = [row.title, row.kindLabel, compact && row.status, compact && row.latestLine].filter(Boolean).join(' · ')
  const { trigger, tooltip } = useHoverTooltip<HTMLButtonElement>(title, { placement: 'left', describes: false, hoverDelayMs: 500 })
  return (
    <li className={styles.thread}>
      <button {...trigger} type="button" className={styles.row} data-return={showStatus ? row.id : undefined} data-status-line={showStatus || undefined} aria-current={open || undefined}
        aria-description={compact ? row.latestLine ?? undefined : undefined} onClick={() => onOpen(row.id)}>
        <span className={styles.rowIcon}>
          <StatusIcon status={compact && row.attention ? 'needs_you' : row.look} />
        </span>
        <span className={styles.rowText}>
          <span className={styles.rowTop}>
            <Text variant="body-sm" as="span" tone="inherit" className={styles.title}>
              {row.title}
            </Text>
            {row.kindLabel && <VisuallyHidden>{row.kindLabel}</VisuallyHidden>}
            {compact && !showStatus && <VisuallyHidden>{row.status}</VisuallyHidden>}
            {compact && !showStatus && row.ticket && <Text variant="body-xs" as="span" tone="secondary" className={styles.sessionTicket}>{row.ticket}</Text>}
            {row.mark && <RowMark {...row.mark} />}
            {!showStatus && row.lastActivityAt && (
              <Text variant="body-xs" as="span" tone="tertiary" className={styles.age}>
                {formatAgo(row.lastActivityAt, now)}
              </Text>
            )}
          </span>
          {showStatus && <Text variant="body-xs" as="span" tone="secondary">
            {row.status}{row.lastActivityAt && ' · ' + formatAgo(row.lastActivityAt, now)}
          </Text>}
          {!compact && row.latestLine && (
            <Text variant="body-xs" as="span" tone="tertiary" className={styles.latest}>
              {row.latestLine}
            </Text>
          )}
        </span>
        {tooltip}
      </button>
    </li>
  )
}, (a, b) => a.showStatus === b.showStatus && a.row === b.row && a.open === b.open && a.onOpen === b.onOpen &&
  (a.now === b.now || !b.row.lastActivityAt || sameAge(b.row.lastActivityAt, a.now, b.now)))
