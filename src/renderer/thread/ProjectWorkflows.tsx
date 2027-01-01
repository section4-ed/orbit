import { Button, Text } from '@orbit/design-system'
import { memo, useEffect, useState } from 'react'
import { awaitsDecision, decisionStatus, type Workflow, type WorkflowBridge } from '../../shared/managedWorkflows'
import type { SessionRef } from '../../shared/thread'
import { errorMessage } from '../../shared/errors'
import { StatusIcon } from '../board/status'
import { ANSWER_AGENT, OUTCOME } from '../agents/ManagedRunHistory'
import { WorkflowDecisionForm } from '../agents/WorkflowDecisionForm'
import styles from './ConversationPanel.module.css'

export const ProjectWorkflows = memo(function ProjectWorkflows({ active, api, projectId, onSession }: {
  active: boolean
  api: WorkflowBridge; projectId: string; onSession(ref: SessionRef): void
}) {
  const [items, setItems] = useState<Workflow[]>()
  const [error, setError] = useState('')
  const [version, refresh] = useState(0)
  useEffect(() => {
    if (!active) return
    let current = true
    setError('')
    void api.project(projectId).then(value => {
      if (current) setItems(value)
    }, err => {
      if (current) setError(errorMessage(err))
    })
    return () => { current = false }
  }, [active, api, projectId, version])
  if (!active && !items) return null
  return <>
    <div className={styles.header} style={{ paddingInline: 'var(--padding-md)' }}>
      <Text as="h3" variant="body-emphasis-sm" className={styles.grow}>Project workflows</Text>
      <Button size="xs" hierarchy="ghost" onClick={() => refresh(v => v + 1)}>Refresh</Button>
    </div>
    {error ? <Text role="alert" tone="system-destructive" variant="body-sm">{error}</Text>
      : !items ? <Text variant="body-sm" tone="secondary">Loading workflows…</Text>
      : !items.length ? <Text variant="body-sm" tone="secondary">No workflows linked. Choose this project in Agents → Workflows.</Text>
      : items.map(workflow => {
        const run = workflow.runs[0]
        const reviews = workflow.runs.filter(awaitsDecision)
        // A run waiting on an agent says so, on the run and on the last step in the session to answer in.
        const answerIn = run?.state === 'waiting' ? run.answerIn : undefined
        const answerStep = answerIn ? run?.steps.findLast(item => item.runId === answerIn) : undefined
        return <section className={styles.others} key={workflow.id}>
          <Text as="h4" variant="body-emphasis-sm">{workflow.name}</Text>
          {workflow.reason && <Text variant="body-xs" tone="system-warning">{workflow.reason}</Text>}
          <Text variant="body-xs" tone="secondary">
            {run ? [new Date(run.at).toLocaleString(), decisionStatus(run) ?? (run.state === 'review' ? 'Needs you' : answerIn ? ANSWER_AGENT : run.state)].join(' · ') : 'No recent runs'}
          </Text>
          {workflow.agents.map((agent, i) => {
            const step = run?.steps.find((item, index) => (item.position ?? index) === i)
            const id = step?.runId
            const status = step?.outcome
            const label = step && step === answerStep ? ANSWER_AGENT : status ? OUTCOME[status] : 'Not started'
            return <button key={agent.id} type="button" className={styles.row} disabled={!id}
              title={label} aria-label={agent.name + ' · ' + label} onClick={() => id && onSession({type: 'run', id})}>
              <StatusIcon status={!status ? 'ready' : status === 'completed' ? 'done'
                : status === 'failed' || status === 'interrupted' ? 'needs_you'
                : status === 'starting' || status === 'handed_off' ? 'working' : 'ready'} />
              <Text as="span" variant="body-sm" tone="inherit" className={styles.title}>{agent.name}</Text>
            </button>
          })}
          {reviews.map(item => <WorkflowDecisionForm compact={item === run} key={item.id} workflow={workflow} api={api} run={item}
            refresh={() => refresh(v => v + 1)} />)}
        </section>
      })}
  </>
})
