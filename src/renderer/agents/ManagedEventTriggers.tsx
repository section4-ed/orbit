import { DAY_SHORT } from '../../shared/schedule'
import { PUBLIC_EVENTS } from '../../shared/automation'
import { useEffect, useId, useRef, useState } from 'react'
import { Button, Text } from '@orbit/design-system'
import { ChevronDown, ChevronUp, RefreshCw, ToggleLeft, ToggleRight, Zap } from 'lucide-react'
import { errorMessage } from '../../shared/errors'
import type { AgentTriggers } from '../../shared/managedRuns'
import { DECISION_RECORDED, DECISION_SENT } from '../../shared/managedWorkflows'
import type { Revision } from '../../shared/portableAgents'
import type { OrbitBridge } from '../../shared/types'
import { useCovered } from '../state/covered'
import { latestRead } from '../state/useBridgeRead'
import { visibleReads } from '../state/visibleReads'
import styles from './ManagedAgents.module.css'

type Props = {
  count?: number
  draft: Revision
  onChange: OrbitBridge['onChange']
  read: (draft: Revision) => Promise<AgentTriggers>
  save: (source: Revision, enabled: boolean, refresh: () => Promise<void>) => void
  disabled: boolean
}

export function ManagedEventTriggers(props: Props) {
  const [open, setOpen] = useState(false)
  const panelId = useId()
  return <section aria-label="Agent triggers" className={styles.block}>
    <div className={styles.line}>
      <strong className={styles.heading}><Zap size={16} aria-hidden />Agent triggers{props.count ? ' · ' + props.count + ' on' : ''}</strong>
      <Button hierarchy="ghost" className={styles.edit} aria-expanded={open} aria-controls={panelId}
        endIcon={open ? <ChevronUp /> : <ChevronDown />} onClick={() => setOpen(!open)}>
        {open ? 'Hide triggers' : 'Manage triggers'}
      </Button>
    </div>
    <div id={panelId} hidden={!open}>
      {open && <TriggerSettings {...props} />}
    </div>
  </section>
}

const HISTORY_STATE: Record<AgentTriggers['history'][number]['state'], string> = {
  pending: 'Pending', claimed: 'Claimed', failed: 'Failed',
}

function TriggerSettings({ draft: { id, revision }, onChange, read, save, disabled }: Props) {
  const hintId = useId()
  const [result, setResult] = useState<{ data: AgentTriggers; sourceNames: Map<string, string> } | { error: string }>()
  const refreshRef = useRef<() => Promise<void>>()
  const covered = useCovered()
  useEffect(() => {
    if (covered) return
    const reads = visibleReads()
    let sourceNames = new Map<string, string>()
    const { reread, refresh, dispose } = latestRead(() => read({ id, revision }), data => {
      sourceNames = new Map(data.sources.map(source => [source.id, source.name]))
      setResult({ data, sourceNames })
    }, err => setResult({ error: errorMessage(err) }))
    const request = () => reads.request(reread)
    refreshRef.current = async () => {
      if (document.hidden) request()
      else await refresh()
    }
    const off = onChange(event => {
      if (((event.kind === 'managed' && event.triggers) || event.kind === 'managed-preference') && event.agentId === id) request()
      if (event.kind === 'portable') {
        const changedId = event.configuredId ?? event.savedId ?? event.archivedId
        if (changedId && (changedId === id || sourceNames.has(changedId))) request()
      }
    })
    request()
    return () => {
      off()
      reads.dispose()
      dispose()
      refreshRef.current = undefined
    }
  }, [covered, id, revision, onChange, read])
  const refresh = async () => { await refreshRef.current?.() }
  const loaded = result && 'data' in result ? result : undefined

  return <div className={styles.triggerSettings}>
    <Text id={hintId} variant="body-sm" tone="secondary">
      Choose approved source agents in this project. A source must return a successful final answer ending with “Run complete.” on its own line. Orbit shares the answer with this agent’s provider and queues a run independently of Schedule. Changing a plan, project or provider removes its connections.
    </Text>
    {!result && <Text role="status" variant="body-sm">Loading triggers…</Text>}
    {result && 'error' in result && <div className={styles.line}>
      <Text role="alert" variant="body-sm" tone="system-destructive">{result.error}</Text>
      <Button hierarchy="ghost" size="xs" onClick={() => void refresh()}>Retry</Button>
    </div>}
    {loaded && <>
      <div className={styles.line}>
        <Text variant="body-emphasis-sm" as="h3">Source agents</Text>
        <Button hierarchy="ghost" size="xs" iconOnly startIcon={<RefreshCw />} aria-label="Refresh triggers"
          disabled={disabled} onClick={() => void refresh()} />
      </div>
      {loaded.data.sources.length ? <ul className={styles.triggerList} aria-label="Source agents">
        {loaded.data.sources.map(({ id, revision, name, enabled, grouped }) => <li key={id}>
          <Button hierarchy="ghost" role="switch" aria-checked={enabled} aria-describedby={hintId}
            endIcon={enabled ? <ToggleRight /> : <ToggleLeft />} disabled={disabled || grouped}
            onClick={() => save({ id, revision }, !enabled, refresh)}>{name}{grouped && ' · In report group'}</Button>
        </li>)}
      </ul> : <Text variant="body-sm" tone="secondary">No approved source agents are available in this project.</Text>}
      {!!loaded.data.additional?.length && <>
        <Text variant="body-emphasis-sm" as="h3">Other subscriptions</Text>
        <ul className={styles.triggerList}>{loaded.data.additional.map(link => <li key={link.id}>
          {link.reports ? <>Wait for {link.reports.sources.map(id => loaded.sourceNames.get(id) ?? id).join(' + ')} · {link.reports.days.map(day => DAY_SHORT[day]).join(', ')} before {link.reports.deadline} ({link.reports.timeZone}) · Notify if missed</>
            : <>{PUBLIC_EVENTS[link.topic].evidence} · {link.sourceName ?? loaded.sourceNames.get(link.source) ?? link.source}</>} → {link.action === 'agent.run' ? 'Run agent' : 'Orbit bell'}{link.topic === DECISION_RECORDED && ' · ' + DECISION_SENT}
          <Button hierarchy="ghost" size="xs" disabled={disabled}
            onClick={() => save({ id: 'subscription:' + link.id, revision: 0 }, false, refresh)}>{link.reports ? 'Revoke group' : 'Revoke'}</Button>
        </li>)}</ul>
      </>}
      <Text variant="body-emphasis-sm" as="h3">Trigger history</Text>
      {loaded.data.history.length ? <ul className={styles.triggerList} aria-label="Trigger history">
        {loaded.data.history.map(({ source, sourceName, state, reason, topic, bell }, index) => <Text as="li" variant="body-sm" key={index}>
          {sourceName ?? loaded.sourceNames.get(source) ?? source} · {topic && topic !== 'agent.output.ready' && topic + ' · '}{bell && 'Orbit bell · '}{HISTORY_STATE[state]}{reason && ` · ${reason}`}
        </Text>)}
      </ul> : <Text variant="body-sm" tone="secondary">No trigger activity yet.</Text>}
    </>}
  </div>
}
