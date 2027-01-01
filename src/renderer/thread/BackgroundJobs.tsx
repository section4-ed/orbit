import { Icon, Text, VisuallyHidden } from '@orbit/design-system'
import { Repeat } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { formatElapsed, jobLabel, writesOwnRecords } from '../../shared/jobs'
import { subagentsOfJob, type Subagent } from '../../shared/subagents'
import { plural } from '../../shared/text'
import type { BackgroundJob } from '../../shared/types'
import { useDocumentVisible } from '../state/attended'
import { useCovered } from '../state/covered'
import { keep } from '../state/useOrbit'
import { useNow } from '../state/useNow'
import { ToolKindIcon } from '../theme/icons'
import { PanelSection } from './ConversationPanel'
import styles from './ConversationPanel.module.css'

const KIND_LABEL: Record<BackgroundJob['kind'], string> = { agent: 'Agent', shell: 'Command', loop: 'Loop', workflow: 'Workflow' }

export function backgroundRows(jobs: BackgroundJob[], agents: Subagent[] | null) {
  // The transcript can finish before its parent receives the notification. A workflow can outlive any one agent.
  return jobs.flatMap(job => {
    const target = agents && subagentsOfJob(agents, job)[0]
    if (job.kind === 'agent' && target && target.status !== 'working') return []
    return [{ job, target: target?.id }]
  })
}

/** Track only the displayed session's jobs. Tool activity alone does not change a compact row. */
export function useBackgroundJobs(sessionId: string, agents: Subagent[] | null) {
  const [snapshot, setSnapshot] = useState<{ source: string; jobs: BackgroundJob[] } | null>(null)
  if (snapshot && snapshot.source !== sessionId) setSnapshot(null)
  const publish = useCallback((jobs: BackgroundJob[]) => {
    const next = { source: sessionId, jobs: jobs.map(job => ({ ...job, activity: null })) }
    setSnapshot(last => !next.jobs.length ? null : keep(last ?? undefined, next))
  }, [sessionId])

  // A scheduled loop can expire without another transcript write. Wake only at the next deadline.
  const visible = useDocumentVisible()
  const covered = useCovered()
  useEffect(() => {
    if (!snapshot || !visible || covered) return
    let deadline = Infinity
    for (const job of snapshot.jobs) if (job.until) deadline = Math.min(deadline, Date.parse(job.until))
    if (!Number.isFinite(deadline)) return
    const timer = setTimeout(() => {
      const now = Date.now()
      const jobs = snapshot.jobs.filter(job => !job.until || Date.parse(job.until) > now)
      // A newer snapshot wins. For a deadline beyond the timer limit, arm the remaining delay.
      setSnapshot(last => last !== snapshot ? last : jobs.length ? { ...snapshot, jobs } : null)
    }, Math.min(deadline - Date.now(), 2_147_483_647))
    return () => clearTimeout(timer)
  }, [snapshot, visible, covered])
  const rows = useMemo(() => backgroundRows(snapshot?.jobs ?? [], agents), [snapshot, agents])
  return { rows, publish }
}

type Props = { rows: ReturnType<typeof backgroundRows>; selected: string | null; onOpen(id: string): void }

export function BackgroundJobs(props: Props) {
  return (
    <PanelSection label="Running in background" count={props.rows.length} folded={false}
      selected={props.rows.some(row => row.target === props.selected) ? props.selected : null}>
      {() => <JobList {...props} />}
    </PanelSection>
  )
}

function JobList({ rows, selected, onOpen }: Props) {
  const visible = useDocumentVisible()
  const covered = useCovered()
  const now = useNow(5_000, visible && !covered)
  return (
    <ul className={`${styles.rows} ${styles.jobs}`} aria-label={`${plural(rows.length, 'job', 'jobs')} running in background`}>
      {rows.map(({ job, target }) => {
        const elapsed = formatElapsed(job.startedAt, now)
        const name = jobLabel(job)
        const content = <>
          <span className={styles.rowIcon}>
            {job.kind === 'loop' ? <Icon icon={<Repeat />} size="xs" /> :
              <ToolKindIcon kind={writesOwnRecords(job.kind) ? 'agent' : 'command'} size="xs" />}
          </span>
          <VisuallyHidden>{KIND_LABEL[job.kind]}</VisuallyHidden>
          <Text variant="body-sm" as="span" tone="inherit" className={styles.title} title={name}>{name}</Text>
          {elapsed && <Text variant="body-xs" as="span" tone="tertiary" className={styles.age}>{elapsed}</Text>}
        </>
        return (
          <li key={job.id} className={target ? styles.thread : undefined}>
            {target ? <button type="button" className={styles.row} aria-current={target === selected || undefined}
              aria-label={`${name}, ${KIND_LABEL[job.kind]}${elapsed ? `, ${elapsed}` : ''}`} onClick={() => onOpen(target)}>{content}</button>
              : <div className={styles.row}>{content}</div>}
          </li>
        )
      })}
    </ul>
  )
}
