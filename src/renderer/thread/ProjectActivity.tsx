import { Text } from '@orbit/design-system'
import { ChevronRight } from 'lucide-react'
import { memo, useMemo } from 'react'
import { rowUrl } from '../../shared/board'
import { activityAt, familyMembers, isLive, rowTitle, type Placement, type SessionFamily } from '../../shared/outside'
import { NEEDS_YOU_LABEL } from '../../shared/status'
import type { SessionRef } from '../../shared/thread'
import type { OutsideRow } from '../../shared/types'
import { sideLook } from './sessionLook'
import { stepLine } from './toolViews'
import type { PanelGroup, PanelRow } from './ConversationPanel'
import type { PanelProject } from './useSessionProjects'
import styles from './ConversationPanel.module.css'

// Unseen output alone is not evidence of a review request.
export function projectState(row: OutsideRow, placement: Placement) {
  if (row.managedReview) return { label: 'Review plan', attention: true }
  if (placement.column === 'needs_you') return {
    label: placement.reason ? NEEDS_YOU_LABEL[placement.reason] : 'Needs you', attention: true,
  }
  if (placement.column === 'working') return { label: null, attention: false }
  if (row.lastTurn === 'failed') return { label: 'Run failed', attention: true }
  if (row.lastTurn === 'interrupted') return { label: 'Interrupted', attention: false }
  if (placement.done) return { label: 'Done', attention: false }
  return { label: placement.unseen ? 'Unread' : 'Idle', attention: false }
}

export function sessionRow(row: OutsideRow, placement: Placement, context: 'ticket' | 'list' = 'list'): PanelRow {
  const state = projectState(row, placement)
  return {
    id: row.id, session: row, title: rowTitle(row), look: sideLook(placement),
    status: state.label ?? 'Working',
    attention: state.attention ? state.label ?? undefined : undefined,
    ticket: context === 'ticket' || row.provider === 'dot' ? undefined : row.tickets?.find(t => t.url)?.id,
    lastActivityAt: context === 'ticket' ? null : activityAt(row),
    latestLine: isLive(placement) ? (stepLine(row.provider, row.step ?? null, true)?.line ?? null) : null,
  }
}

export const ProjectActivity = memo(function ProjectActivity({ top, groups, project, onSession }: {
  top: Pick<SessionFamily, 'row' | 'ownPlacement'>
  groups: PanelGroup[]
  project: PanelProject
  onSession(ref: SessionRef): void
}) {
  const { peers, memberPage, failed } = project
  const activity = useMemo(() => {
    const keys = new Set<string>()
    const missing = new Set(memberPage?.urls)
    const attention: { row: OutsideRow; label: string }[] = []
    let working = 0
    function add(row: OutsideRow, label?: string | null, running = false) {
      if (keys.has(row.cardKey)) return
      keys.add(row.cardKey)
      const url = rowUrl(row)
      if (url) missing.delete(url)
      if (running) working++
      if (label) attention.push({ row, label })
    }
    function member(row: OutsideRow, placement: Placement) {
      const state = projectState(row, placement)
      add(row, state.attention ? state.label : null, placement.column === 'working')
    }
    member(top.row, top.ownPlacement)
    for (const group of groups) for (const item of group.rows) {
      if (item.session) add(item.session, item.attention, item.look === 'working')
    }
    for (const family of peers) for (const { row, placement } of familyMembers(family)) member(row, placement)
    return { count: keys.size, working, attention, missing: missing.size }
  }, [top.row, top.ownPlacement, groups, peers, memberPage])
  const { count, working, attention, missing } = activity
  const scope = failed ? 'Load failed' : !memberPage ? 'Loading' : memberPage.more ? 'More available' : missing ? 'Partial' : ''
  const counts = [
    count === 1 ? '1 session' : count + ' sessions',
    working ? working + ' working' : null,
    scope,
  ].filter(Boolean).join(' · ')
  return <section className={styles.activity} aria-label="Activity in visible project families">
    <Text variant="body-xs" as="span" tone="secondary">{counts} · Shown families</Text>
    {attention.length > 0 && <details>
      <summary>
        <ChevronRight size={12} aria-hidden />
        <Text as="span" variant="body-emphasis-sm" tone="inherit">{attention.length} requiring attention</Text>
      </summary>
      {attention.map(({ row, label }) => <button key={row.cardKey} type="button" className={styles.row}
        onClick={() => onSession({ type: row.kind, id: row.id })}>
        <Text variant="body-sm" tone="inherit" as="span" className={styles.title}>{rowTitle(row)}</Text>
        <Text variant="body-xs" tone="secondary" as="span">{label}</Text>
      </button>)}
    </details>}
  </section>
})
