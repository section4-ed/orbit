import { Button, Text } from '@orbit/design-system'
import { useCallback, useEffect, useRef, useState } from 'react'
import { errorMessage } from '../../shared/errors'
import type { Workflow, WorkflowBridge } from '../../shared/managedWorkflows'
import type { OrbitBridge } from '../../shared/types'
import { WorkflowDecisionForm } from '../agents/WorkflowDecisionForm'
import { useDocumentVisible } from '../state/attended'
import { useCovered } from '../state/covered'
import { latestRead } from '../state/useBridgeRead'
import styles from './ThreadView.module.css'

export function WorkflowAttention({ runId, api, onChange }: {
  runId: string
  api: WorkflowBridge
  onChange: OrbitBridge['onChange']
}) {
  const visible = useDocumentVisible()
  const covered = useCovered()
  const [workflows, setWorkflows] = useState<Workflow[]>([])
  const [error, setError] = useState<string | null>(null)
  const requestRef = useRef<() => void>()
  const refresh = useCallback(() => requestRef.current?.(), [])

  useEffect(() => {
    if (!visible || covered) return
    let active = true
    let queued = false
    const { reread, dispose } = latestRead(() => api.pending(runId), (next) => {
      setWorkflows(next)
      setError(null)
    }, (err) => {
      setWorkflows([])
      setError(errorMessage(err))
    })
    const request = () => {
      if (queued) return
      queued = true
      // Batch a decision's local refresh with broadcasts delivered in the same turn.
      queueMicrotask(() => {
        queued = false
        if (active && !document.hidden) void reread()
      })
    }
    requestRef.current = request
    const off = onChange((event) => {
      if (event.kind === 'sessions' && event.runIds?.includes(runId)) request()
    })
    request()
    return () => {
      active = false
      requestRef.current = undefined
      dispose()
      off()
    }
  }, [api, covered, onChange, runId, visible])

  if (!error && !workflows.length) return null
  return (
    <section aria-label="Workflow decisions" className={styles.pending}>
      {error ? (
        <>
          <Text variant="body-sm" tone="system-destructive" role="alert">{error}</Text>
          <Button hierarchy="secondary" size="sm" onClick={refresh}>Retry workflow decisions</Button>
        </>
      ) : workflows.flatMap(workflow => workflow.runs.map(run => (
        <WorkflowDecisionForm key={JSON.stringify([workflow.id, run.id])} workflow={workflow} run={run} api={api} refresh={refresh} />
      )))}
    </section>
  )
}
