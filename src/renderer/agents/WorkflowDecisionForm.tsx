import { Button, Text } from '@orbit/design-system'
import { useState } from 'react'
import { DECIDED, decisionStatus, NOT_NOW, type Workflow, type WorkflowBridge, type WorkflowDecision, type WorkflowRun } from '../../shared/managedWorkflows'
import { useAction } from '../state/useAction'
import styles from './WorkflowDecisionForm.module.css'

export function WorkflowDecisionForm({ workflow, run, api, refresh, compact }: {
  compact?: boolean; workflow: Workflow; run: WorkflowRun; api: WorkflowBridge; refresh(): void
}) {
  const [text, setText] = useState('')
  const { run: act, busy, error } = useAction()
  const approved = run.decision === 'Approve'
  const settled = run.decision === 'Decline' || !!run.result
  // A refused action refreshes too: the run it was sent for has changed.
  async function record(send: () => Promise<void>) {
    if (await act(send)) setText('')
    refresh()
  }
  const decide = (choice: WorkflowDecision) => record(() => api.decide(workflow.id, run.id, choice, text))
  return <section aria-label={workflow.name + ' decision'} className={styles.review}>
    <Text variant="body-emphasis-sm">{!compact && workflow.name + ' · '}{decisionStatus(run) ?? 'Needs you'}</Text>
    <Text variant="body-xs" tone="secondary">{!compact && new Date(run.at).toLocaleString() + ' · '} {workflow.agents.at(-1)?.name}</Text>
    {run.brief && <Text as="p" variant="body-sm" className={styles.brief}>{run.brief}</Text>}
    {run.decisions?.length ? run.decisions.map(({ at, choice, note }, i) => (
      <div key={i}>
        <Text variant="body-xs" tone="secondary">{choice ? DECIDED[choice] : 'Note'} · This Mac · {at === undefined ? 'Time unknown' : new Date(at).toLocaleString()}</Text>
        {note && <Text variant="body-sm">{note}</Text>}
      </div>
    )) : run.note && <Text variant="body-sm">{run.note}</Text>}
    {run.resultAt !== undefined && <Text variant="body-xs" tone="secondary">Recorded on this Mac · {new Date(run.resultAt).toLocaleString()}</Text>}
    {run.result && <Text variant="body-sm">Result · {run.result}</Text>}
    {!settled && <>
      <Text variant="body-xs" tone="secondary">{approved
        ? 'Add what happened and what you learned.'
        : 'Your decision is saved in Orbit. Agents you connected to it start when you decide, and the decision, your note and the reviewer’s brief go to their provider.'}</Text>
      <textarea aria-label={approved ? 'Result' : 'Decision note'} maxLength={2000} rows={2}
        placeholder={approved ? 'What happened' : 'Reason or follow-up (optional)'} disabled={busy}
        value={text} onChange={e => setText(e.target.value)} />
      <div className={styles.actions}>
        {approved ? <Button size="sm" disabled={busy || !text.trim()}
          onClick={() => record(() => api.addResult(workflow.id, run.id, text))}>Add result</Button> : <>
          <Button size="sm" hierarchy="primary" disabled={busy} onClick={() => decide('Approve')}>Approve</Button>
          <Button size="sm" hierarchy="secondary" disabled={busy} onClick={() => decide('Decline')}>Decline</Button>
          {!run.notNow && <Button size="sm" hierarchy="ghost" disabled={busy}
            onClick={() => record(() => api.notNow(workflow.id, run.id))}>{NOT_NOW}</Button>}
        </>}
      </div>
      {error && <Text role="alert" variant="body-sm" tone="system-destructive">{error}</Text>}
    </>}
  </section>
}
