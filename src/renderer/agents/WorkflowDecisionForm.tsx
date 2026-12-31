import { Button, Text } from '@orbit/design-system'
import { useState } from 'react'
import { errorMessage } from '../../shared/errors'
import type { Workflow, WorkflowBridge, WorkflowDecision, WorkflowRun } from '../../shared/managedWorkflows'
import styles from './WorkflowDecisionForm.module.css'

export function WorkflowDecisionForm({ workflow, run, api, refresh, compact }: {
  compact?: boolean; workflow: Workflow; run: WorkflowRun; api: WorkflowBridge; refresh(): void
}) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const trial = run.decision === 'Pursue'
  const settled = run.decision === 'Decline' || !!run.outcome
  async function record(choice: WorkflowDecision) {
    setBusy(true)
    try {
      if (run.decision) await api.decide(workflow.id, run.id, choice, trial ? run.note ?? '' : text, trial ? text : undefined, run.decision)
      else await api.decide(workflow.id, run.id, choice, text, undefined)
      setText('')
      setError('')
      refresh()
    } catch (err) {
      setError(errorMessage(err))
      refresh()
    } finally {
      setBusy(false)
    }
  }
  return <section aria-label={workflow.name + ' decision'} className={styles.review}>
    <Text variant="body-emphasis-sm">{!compact && workflow.name + ' · '}{run.decision ?? 'Needs you'}</Text>
    <Text variant="body-xs" tone="secondary">{!compact && new Date(run.at).toLocaleString() + ' · '} {workflow.agents.at(-1)?.name}</Text>
    {run.brief && <Text as="p" variant="body-sm" className={styles.brief}>{run.brief}</Text>}
    {run.decisions?.length ? run.decisions.map(({ at, choice, note }) => (
      <div key={choice}>
        <Text variant="body-xs" tone="secondary">{choice} · This Mac · {at === undefined ? 'Time unknown' : new Date(at).toLocaleString()}</Text>
        {note && <Text variant="body-sm">{note}</Text>}
      </div>
    )) : run.note && <Text variant="body-sm">{run.note}</Text>}
    {run.outcomeAt !== undefined && <Text variant="body-xs" tone="secondary">Recorded on this Mac · {new Date(run.outcomeAt).toLocaleString()}</Text>}
    {run.outcome && <Text variant="body-sm">Trial outcome · {run.outcome}</Text>}
    {!settled && <>
      <Text variant="body-xs" tone="secondary">{trial
        ? 'Record what happened in the trial and what you learned.'
        : 'Your decision stays in Orbit. Pursue opens a trial record. No messages are sent.'}</Text>
      <textarea aria-label={trial ? 'Trial outcome' : 'Decision note'} maxLength={2000} rows={2}
        placeholder={trial ? 'Outcome and learning' : 'Reason or follow-up (optional)'} disabled={busy}
        value={text} onChange={e => setText(e.target.value)} />
      <div className={styles.actions}>
        {trial ? <Button size="sm" disabled={busy || !text.trim()} onClick={() => record('Pursue')}>Save outcome</Button>
          : (['Pursue', 'Defer', 'Decline'] as const).map(choice => <Button key={choice} size="sm"
              hierarchy={choice === 'Pursue' ? 'primary' : 'secondary'} disabled={busy || choice === run.decision}
              onClick={() => record(choice)}>{choice}</Button>)}
      </div>
      {error && <Text role="alert" variant="body-sm" tone="system-destructive">{error}</Text>}
    </>}
  </section>
}
