import * as Dialog from '@radix-ui/react-dialog'
import { Button, Field, Input, Tag, Text } from '@orbit/design-system'
import { ArrowDown, ArrowUp, ArrowUpRight, ChevronRight, Play, Plus, RefreshCw, Trash2, X } from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react'
import { errorMessage } from '../../shared/errors'
import { innovationWorkflow } from '../../shared/innovationWorkflow'
import { decisionStatus, type Workflow, type WorkflowAgent, type WorkflowBridge, type WorkflowDraft, type WorkflowPage, type WorkflowPolicy,
  type WorkflowRun } from '../../shared/managedWorkflows'
import { PROVIDER_NAME } from '../../shared/providerNames'
import { isProvider } from '../../shared/types'
import { DialogPortal } from '../DialogPortal'
import dialog from '../dialog.module.css'
import { useDocumentVisible } from '../state/attended'
import { useCovered } from '../state/covered'
import { useAction } from '../state/useAction'
import { latestRead } from '../state/useBridgeRead'
import { ANSWER_AGENT, OUTCOME } from './ManagedRunHistory'
import { WorkflowDecisionForm } from './WorkflowDecisionForm'
import styles from './ManagedWorkflows.module.css'

const MIN_STEPS = 2
const MAX_STEPS = 8
const MIN_PARALLEL_STEPS = 4
const MAX_DAILY_STARTS = 1000
const START_LABEL: Record<WorkflowPolicy['start'], string> = {
  any: 'Any successful run',
  workflow: 'Only this workflow’s Run now',
  scheduled: 'Only scheduled runs',
}
const RUN_STATUS: Record<WorkflowRun['state'], string> = {
  running: 'Running',
  waiting: 'Waiting',
  failed: 'Failed',
  incomplete: 'Incomplete',
  review: 'Needs decision',
}
const attemptDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const providerName = (provider: string) => isProvider(provider) ? PROVIDER_NAME[provider] : provider
const normalizedName = (name: string) => name.trim().toLowerCase()
const INNOVATION_ROLE_KEYS = new Map(innovationWorkflow.roles.map(({ key, template }) => [normalizedName(template.name), key]))

function prefilledAgents(agents: WorkflowAgent[], roleNames: readonly string[]) {
  const selected = new Set<string>()
  let folder: string | undefined
  for (const role of roleNames) {
    const key = INNOVATION_ROLE_KEYS.get(normalizedName(role))
    if (!key) continue
    const matches = agents.filter(agent => agent.templateKey === key)
    if (matches.length !== 1) continue
    const [agent] = matches
    if (folder !== undefined && agent.folder !== folder) continue
    selected.add(agent.id)
    folder = agent.folder
    if (selected.size === MAX_STEPS) break
  }
  return [...selected]
}

function useWorkflowPage(api: WorkflowBridge, teamKey: string | undefined) {
  const covered = useCovered()
  const visible = useDocumentVisible() && !covered
  const [result, setResult] = useState<{ page: WorkflowPage; teamKey: string | undefined }>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string>()
  const request = useRef<() => Promise<void>>()
  useEffect(() => {
    if (!visible) return
    const teamIds: string[] | undefined = teamKey === undefined ? undefined : JSON.parse(teamKey)
    let active = true
    const read = latestRead(async () => {
      setLoading(true)
      setError(undefined)
      const day = Math.floor(Date.now() / 86_400_000)
      const page = await api.list(teamIds)
      if (active && day !== Math.floor(Date.now() / 86_400_000) && page.workflows.some(w => w.policy?.dailyLimit))
        return api.list(teamIds)
      return page
    }, page => {
      setResult({ page, teamKey })
      setLoading(false)
    }, failure => {
      setError(errorMessage(failure))
      setLoading(false)
    })
    request.current = read.refresh
    void read.reread()
    return () => {
      active = false
      request.current = undefined
      read.dispose()
    }
  }, [api, teamKey, visible])
  const refresh = useCallback(() => { void request.current?.() }, [])
  const removed = useCallback((id: string) => {
    setResult(current => current && {
      ...current,
      page: { ...current.page, workflows: current.page.workflows.filter(workflow => workflow.id !== id) },
    })
    refresh()
  }, [refresh])
  const page = result?.teamKey === teamKey ? result?.page : undefined
  useEffect(() => {
    if (!visible || !page?.workflows.some(workflow => workflow.policy?.dailyLimit)) return
    const day = 86_400_000
    const timer = setTimeout(refresh, day - Date.now() % day)
    return () => clearTimeout(timer)
  }, [page, refresh, visible])
  return { page, loading, error, refresh, removed }
}

type ManagedWorkflowsProps = {
  api: WorkflowBridge
  onSession(runId: string): void
  initialName?: string
  roleNames?: string[]
  teamIds?: string[]
}

export function ManagedWorkflows({ teamIds, ...props }: ManagedWorkflowsProps) {
  const teamKey = teamIds && JSON.stringify([...new Set(teamIds)].sort())
  return <WorkflowList key={teamKey} {...props} teamKey={teamKey} />
}

function WorkflowList({ api, onSession, initialName, roleNames, teamKey }: Omit<ManagedWorkflowsProps, 'teamIds'> & {
  teamKey?: string
}) {
  const [showAll, setShowAll] = useState(false)
  const scope = showAll ? undefined : teamKey
  const { page, loading, error, refresh, removed } = useWorkflowPage(api, scope)
  const [creating, setCreating] = useState(Boolean(initialName?.trim() || roleNames?.length))
  const picker = useAction()
  const [options, setOptions] = useState<WorkflowPage>()
  const [expandedId, setExpandedId] = useState<string>()
  const newButton = useRef<HTMLButtonElement>(null)
  const refreshButton = useRef<HTMLButtonElement>(null)
  const workflows = page?.workflows

  return <section className={styles.page} aria-label="Managed workflows">
    <header className={styles.bar}>
      <Text as="h2" variant="heading-h3">{scope === undefined ? 'Workflows' : 'Team workflows'}</Text>
      <div className={styles.actions}>
        {teamKey !== undefined && <Button hierarchy="ghost" size="xs" onClick={() => {
          setShowAll(current => !current)
          setExpandedId(undefined)
        }}>{showAll ? 'Team workflows' : 'All workflows'}</Button>}
        <Button ref={refreshButton} hierarchy="ghost" size="xs" startIcon={<RefreshCw />}
          aria-disabled={loading} onClick={() => { if (!loading) refresh() }}>
          {loading ? 'Refreshing…' : 'Refresh'}
        </Button>
        <Button ref={newButton} hierarchy="primary" size="xs" startIcon={<Plus />}
          aria-haspopup="dialog" disabled={!page || picker.busy} onClick={() => {
            if (scope === undefined) setCreating(true)
            else void picker.run(async () => {
              setOptions(await api.picker())
              setCreating(true)
            })
          }}>New workflow</Button>
      </div>
    </header>
    {picker.error && <Text role="alert" variant="body-sm" tone="system-destructive">{picker.error}</Text>}
    {error && <Text role="alert" variant="body-sm" tone="system-destructive">{error}</Text>}
    {!page && loading && <Text role="status" variant="body-sm">Loading workflows…</Text>}
    {workflows && (workflows.length
      ? <ul className={styles.workflowList}>{workflows.map(workflow =>
        <WorkflowCard key={workflow.id} workflow={workflow} api={api} onSession={onSession} refresh={refresh}
          projectName={page?.projects.find(project => project.id === workflow.projectId)?.name}
          expanded={expandedId === workflow.id}
          toggle={() => setExpandedId(current => current === workflow.id ? undefined : workflow.id)}
          onRemoved={() => {
            setExpandedId(undefined)
            removed(workflow.id)
          }} restoreFocus={() => refreshButton.current?.focus()} />,
      )}</ul>
      : <Text variant="body-sm" tone="secondary" className={styles.empty}>
        {scope !== undefined ? 'No workflows include agents from this team.' : 'No workflows yet. Create one to run approved agents in order.'}
      </Text>)}
    {creating && page && <NewWorkflow page={options ?? page} initialName={initialName} roleNames={roleNames} api={api}
      opener={newButton} close={() => { setOptions(undefined); setCreating(false) }} refresh={refresh} />}
  </section>
}

function RunStatus({ run }: { run: WorkflowRun }) {
  return <Tag color={run.decision ? 'lilac' : run.notNow || run.state === 'running' ? 'default' : 'warning'}>
    {decisionStatus(run) ?? RUN_STATUS[run.state]}
  </Tag>
}

function RunTime({ run }: { run: WorkflowRun }) {
  return <Text as="time" variant="body-xs" tone="secondary" dateTime={new Date(run.at).toISOString()}>
    {attemptDate.format(run.at)}
  </Text>
}

function WorkflowCard({ workflow, api, onSession, refresh, projectName, expanded, toggle, onRemoved, restoreFocus }: {
  workflow: Workflow
  api: WorkflowBridge
  onSession(runId: string): void
  refresh(): void
  projectName?: string
  expanded: boolean
  toggle(): void
  onRemoved(): void
  restoreFocus(): void
}) {
  const id = useId()
  const runs = useMemo(() => [...workflow.runs].sort((a, b) => b.at - a.at), [workflow.runs])
  const latest = runs[0]
  const { dailyLimit } = workflow.policy ?? {}
  const spent = dailyLimit !== undefined && workflow.usedToday !== undefined && workflow.usedToday >= dailyLimit
  return <li className={styles.card}>
    <Text as="h3" variant="body-emphasis-md">
      <button type="button" className={styles.disclosure} aria-expanded={expanded} aria-controls={expanded ? id : undefined}
        onClick={toggle}>
        <ChevronRight size={16} aria-hidden />
        <span className={styles.identity}>
          <span>{workflow.name}</span>
          <Text as="span" variant="body-xs" tone="secondary">
            {workflow.agents.length} steps{projectName && <> · {projectName}</>}
          </Text>
        </span>
        {!workflow.ready ? <Tag color="warning">Run unavailable</Tag>
          : latest ? <RunStatus run={latest} />
          : spent ? <Tag color="warning">Daily limit reached</Tag>
          : <Tag color="outline">{workflow.policy?.start === 'scheduled' ? 'Scheduled only' : 'Ready'}</Tag>}
      </button>
    </Text>
    {expanded && <WorkflowDetails id={id} workflow={workflow} runs={runs} spent={spent} api={api} onSession={onSession}
      refresh={refresh} onRemoved={onRemoved} restoreFocus={restoreFocus} />}
  </li>
}

function WorkflowDetails({ id, workflow, runs, spent, api, onSession, refresh, onRemoved, restoreFocus }: {
  id: string
  workflow: Workflow
  runs: WorkflowRun[]
  spent: boolean
  api: WorkflowBridge
  onSession(runId: string): void
  refresh(): void
  onRemoved(): void
  restoreFocus(): void
}) {
  const action = useAction()
  const [requested, setRequested] = useState(false)
  const [earlierId, setEarlierId] = useState<string>()
  type Page = Pick<Workflow, 'runs' | 'moreDecisions'> & { before: string }
  const [pages, setPages] = useState<Page[]>([])
  const [latest, ...earlier] = runs
  const { policy, usedToday } = workflow
  const scheduledOnly = policy?.start === 'scheduled'
  const dailyLimit = policy?.dailyLimit
  const tail = pages.at(-1) ?? workflow
  const cursor = tail.runs.findLast(r => r.decision || r.notNow)?.id
  function load(before: string) {
    void action.run(async () => {
      const page = { ...await api.earlier(workflow.id, before), before }
      const next = pages.some(p => p.before === before)
        ? pages.map(p => p.before === before ? page : p) : [...pages, page]
      setPages(next)
    })
  }
  // A visibility refresh replaces the recent rows. Keep loaded pages and their
  // keyed decision forms, giving a refreshed row precedence over an older copy.
  const displayed = [...earlier]
  const seen = new Set(runs.map(r => r.id))
  let selectedPage: Page | undefined
  for (const page of pages) {
    for (const run of page.runs) {
      if (seen.has(run.id)) continue
      seen.add(run.id)
      displayed.push(run)
      if (run.id === earlierId) selectedPage = page
    }
  }
  return <div id={id} className={styles.details}>
    <div className={styles.bar}>
      <Text as="span" variant="body-sm" tone="secondary"><b>Folder</b>{' · '}{workflow.folder}</Text>
      <div className={styles.actions}>
        <Button size="xs" startIcon={<Play />} disabled={!workflow.ready || scheduledOnly || spent || action.busy}
          onClick={async () => {
            setRequested(false)
            if (await action.run(() => api.run(workflow.id))) {
              setRequested(true)
              refresh()
            }
          }}>Run now</Button>
        <RemoveWorkflow workflow={workflow} api={api} onRemoved={onRemoved} restoreFocus={restoreFocus} disabled={action.busy} />
      </div>
    </div>
    {workflow.reason && <Text variant="body-sm" tone="system-warning">{workflow.reason}</Text>}
    {scheduledOnly && <Text variant="body-sm" tone="secondary">
      Run now is unavailable for scheduled-only workflows.
    </Text>}
    {policy && <WorkflowPolicySummary policy={policy} />}
    {dailyLimit !== undefined && <Text variant="body-sm" tone={spent ? 'system-warning' : 'secondary'}>
      {usedToday === undefined ? 'Today’s usage is unavailable.' : `${usedToday} of ${dailyLimit} starts used today (UTC).`}
      {spent && ' Daily limit reached.'}
    </Text>}
    {action.error && <Text role="alert" variant="body-sm" tone="system-destructive">{action.error}</Text>}
    {requested && <Text role="status" variant="body-sm" tone="secondary">Run requested.</Text>}
    <details open={!latest}>
      <summary>Agent order and providers</summary>
      <ol className={styles.agentOrder} aria-label="Workflow step order">
        {workflow.agents.map(agent => <li key={agent.id}><AgentLabel agent={agent} /></li>)}
      </ol>
    </details>
    <section className={styles.history} aria-label="Latest run">
      <div className={styles.bar}>
        <Text as="h4" variant="body-emphasis-sm">Latest run</Text>
        {latest && <div className={styles.actions}><RunTime run={latest} /><RunStatus run={latest} /></div>}
      </div>
      {latest ? <RunDetails key={latest.id} workflow={workflow} run={latest} api={api} onSession={onSession} refresh={refresh} />
        : <Text variant="body-sm" tone="secondary">This workflow has no runs yet.</Text>}
    </section>
    {!!displayed.length && <section className={styles.history} aria-label="Earlier runs">
      <Text as="h4" variant="body-emphasis-sm">Earlier runs</Text>
      <ul className={styles.earlier}>{displayed.map(run => <li key={run.id}>
        <button type="button" className={styles.disclosure} aria-expanded={earlierId === run.id}
          onClick={() => setEarlierId(current => current === run.id ? undefined : run.id)}>
          <ChevronRight size={14} aria-hidden />
          <span className={styles.identity}><RunTime run={run} /></span>
          <RunStatus run={run} />
        </button>
        {earlierId === run.id && <div className={styles.earlierDetail}>
          <RunDetails workflow={workflow} run={run} api={api} onSession={onSession}
            refresh={selectedPage ? () => load(selectedPage!.before) : refresh} />
        </div>}
      </li>)}</ul>
    </section>}
    {tail.moreDecisions && cursor && <Button size="sm" hierarchy="secondary" disabled={action.busy}
      onClick={() => load(cursor)}>Load earlier decisions</Button>}
  </div>
}

function RunDetails({ workflow, run, api, onSession, refresh }: {
  workflow: Workflow
  run: WorkflowRun
  api: WorkflowBridge
  onSession(runId: string): void
  refresh(): void
}) {
  const stepsId = useId()
  // The last step in the session to answer in says so, in place of its outcome.
  const answerAt = run.state === 'waiting' && run.answerIn ? run.steps.findLastIndex(step => step.runId === run.answerIn) : -1
  return <div className={styles.runDetails}>
    {run.state === 'review' && <WorkflowDecisionForm workflow={workflow} run={run} api={api} refresh={refresh} />}
    {run.steps.length ? <ol className={styles.attempts} aria-label="Run steps">{run.steps.map((attempt, index) => {
      const position = attempt.position ?? index
      const name = workflow.agents[position]?.name ?? `Step ${position + 1}`
      const { runId } = attempt
      const outcomeId = `${stepsId}-${index}`
      const label = <span className={styles.identity}>
        <Text as="span" variant="body-emphasis-sm">{name}</Text>
        {index === answerAt
          ? <Text as="span" id={outcomeId} variant="body-xs" tone="system-warning">{ANSWER_AGENT}</Text>
          : <Text as="span" id={outcomeId} variant="body-xs" tone="secondary">{OUTCOME[attempt.outcome]}
            {workflow.policy && workflow.agents[position] && ' · ' + providerName(workflow.agents[position].provider)}
          </Text>}
      </span>
      return <li key={attempt.id} value={position + 1} className={styles.attempt}>
        {runId
          ? <button type="button" className={styles.disclosure} aria-label={`Open session for ${name}`}
            aria-describedby={outcomeId} onClick={() => onSession(runId)}>{label}<ArrowUpRight size={14} aria-hidden /></button>
          : <div className={styles.attemptLabel}>{label}</div>}
      </li>
    })}</ol> : <Text variant="body-sm" tone="secondary">No steps recorded yet.</Text>}
  </div>
}

// A workflow saved with no rules starts on any successful run of its first agent.
function WorkflowPolicySummary({ policy }: { policy?: WorkflowPolicy }) {
  const start = policy?.start ?? 'any'
  return <div className={styles.reviewFacts}>
    <Text variant="body-sm" tone="secondary"><b>First agent’s report</b>{' · '}{START_LABEL[start]}
      {start === 'any' && ', including scheduled, manual and triggered runs'}</Text>
    {policy?.parallel && <Text variant="body-sm" tone="secondary">
      The first agent’s report goes to each middle agent independently. The last agent waits for successful reports
      from all middle agents in the same workflow run. Use independent tasks that can finish within 24 hours of the first branch report.
    </Text>}
    {policy?.dailyLimit !== undefined && <Text variant="body-sm" tone="secondary">
      <b>Daily start limit</b>{` · ${policy.dailyLimit} per UTC day. Only starts of this workflow count toward this limit. Failed starts count too.`}
    </Text>}
  </div>
}

function AgentLabel({ agent }: { agent: WorkflowAgent }) {
  return <Text as="span" variant="body-sm" tone="primary" className={styles.agentLabel}>
    <b>{agent.name}</b>
    <Text as="span" tone="secondary">{providerName(agent.provider)} · {agent.model}</Text>
  </Text>
}

function RemoveWorkflow({ workflow, api, onRemoved, restoreFocus, disabled }: {
  workflow: Workflow
  api: WorkflowBridge
  onRemoved(): void
  restoreFocus(): void
  disabled: boolean
}) {
  const [open, setOpen] = useState(false)
  return <Dialog.Root open={open} onOpenChange={setOpen}>
    <Dialog.Trigger asChild>
      <Button hierarchy="ghost" size="xs" startIcon={<Trash2 />} disabled={disabled}>Remove workflow</Button>
    </Dialog.Trigger>
    {open && <RemoveConfirmation workflow={workflow} api={api} onRemoved={onRemoved} restoreFocus={restoreFocus} />}
  </Dialog.Root>
}

function RemoveConfirmation({ workflow, api, onRemoved, restoreFocus }: {
  workflow: Workflow
  api: WorkflowBridge
  onRemoved(): void
  restoreFocus(): void
}) {
  const action = useAction()
  const removed = useRef(false)
  return <DialogPortal>
    <Dialog.Overlay className={dialog.overlay} />
    <Dialog.Content className={`${dialog.content} ${dialog.confirm} ${styles.editor}`} data-scrollable
      onEscapeKeyDown={event => { if (action.busy) event.preventDefault() }}
      onInteractOutside={event => event.preventDefault()}
      onCloseAutoFocus={event => {
        if (!removed.current) return
        event.preventDefault()
        restoreFocus()
      }}>
      <Dialog.Title asChild><Text as="h2" variant="heading-h3">Remove {workflow.name}?</Text></Dialog.Title>
      <Dialog.Description asChild><Text variant="body-sm" tone="secondary">
        This removes the workflow and its connections, including any that start an agent after a decision. Its decisions are kept. Agents and their schedules stay in place.
      </Text></Dialog.Description>
      {action.error && <Text role="alert" variant="body-sm" tone="system-destructive">{action.error}</Text>}
      <div className={styles.footer}>
        <Dialog.Close asChild><Button disabled={action.busy}>Cancel</Button></Dialog.Close>
        <Button hierarchy="destructive" disabled={action.busy} onClick={async () => {
          if (await action.run(() => api.remove(workflow.id))) {
            removed.current = true
            onRemoved()
          }
        }}>{action.busy ? 'Removing…' : 'Remove workflow'}</Button>
      </div>
    </Dialog.Content>
  </DialogPortal>
}

function NewWorkflow({ page, initialName, roleNames, api, opener, close, refresh }: {
  page: WorkflowPage
  initialName?: string
  roleNames?: string[]
  api: WorkflowBridge
  opener: RefObject<HTMLButtonElement>
  close(): void
  refresh(): void
}) {
  const [name, setName] = useState(initialName ?? '')
  const [ids, setIds] = useState(() => prefilledAgents(page.agents, roleNames ?? []))
  const [projectId, setProjectId] = useState('')
  const [controlsOpen, setControlsOpen] = useState(false)
  const [parallel, setParallel] = useState(false)
  const [start, setStart] = useState<WorkflowPolicy['start']>('any')
  const [limit, setLimit] = useState('')
  const [review, setReview] = useState<{ draft: WorkflowDraft; agents: WorkflowAgent[]; projectName?: string }>()
  const action = useAction()
  const selectId = useId()
  const projectSelectId = useId()
  const startSelectId = useId()
  const limitHelpId = useId()
  const title = useRef<HTMLHeadingElement>(null)
  const nameInput = useRef<HTMLInputElement>(null)
  const picker = useRef<HTMLSelectElement>(null)
  const byId = useMemo(() => new Map(page.agents.map(agent => [agent.id, agent])), [page.agents])
  const agents = ids.flatMap(id => byId.get(id) ?? [])
  const folder = agents[0]?.folder
  const available = page.agents.filter(agent => !ids.includes(agent.id) &&
    (folder === undefined || agent.folder === folder) && (!ids.length || !agent.screened))
  const sameFolder = agents.every(agent => agent.folder === folder)
  const screenedReceiver = agents.slice(1).some(agent => agent.screened)
  const project = page.projects.find(item => item.id === projectId)
  const dailyLimit = limit === '' ? undefined : Number(limit)
  const validLimit = dailyLimit === undefined || (/^\d+$/.test(limit) && dailyLimit >= 1 && dailyLimit <= MAX_DAILY_STARTS)
  const canReview = !!name.trim() && agents.length >= MIN_STEPS && agents.length === ids.length &&
    sameFolder && !screenedReceiver && (!projectId || !!project) && validLimit
  const reviewChanged = review && (review.agents.some(agent => {
    const latest = byId.get(agent.id)
    return !latest || latest.revision !== agent.revision || latest.token !== agent.token ||
      latest.name !== agent.name || latest.folder !== agent.folder || latest.provider !== agent.provider ||
      latest.model !== agent.model || latest.scheduled !== agent.scheduled || latest.screened !== agent.screened
  }) || review.projectName !== project?.name)

  const move = (index: number, delta: number) => {
    const target = index + delta
    if (target < 0 || target >= ids.length) return
    const next = [...ids]
    const [moved] = next.splice(index, 1)
    next.splice(target, 0, moved)
    setIds(next)
  }

  const remove = (id: string) => {
    setIds(current => current.filter(value => value !== id))
    if (ids.length <= MIN_PARALLEL_STEPS) setParallel(false)
    // This control also receives focus when the picker is at its limit or has no available agent.
    picker.current?.focus()
  }

  const reviewDraft = () => {
    if (!canReview) return
    const runInParallel = parallel && agents.length >= MIN_PARALLEL_STEPS
    const policy: WorkflowPolicy | undefined = runInParallel || start !== 'any' || dailyLimit !== undefined
      ? { parallel: runInParallel, start, ...(dailyLimit === undefined ? {} : { dailyLimit }) }
      : undefined
    setReview({
      agents,
      projectName: project?.name,
      draft: {
        name: name.trim(),
        ...(project ? { projectId: project.id } : {}),
        ...(policy ? { policy } : {}),
        agents: agents.map(({ id, revision, token }) => ({ id, revision, token })),
      },
    })
  }

  useEffect(() => {
    if (review) title.current?.focus()
    else nameInput.current?.focus()
  }, [review])

  return <Dialog.Root open onOpenChange={open => { if (!open && !action.busy) close() }}>
    <DialogPortal>
      <Dialog.Overlay className={dialog.overlay} />
      <Dialog.Content className={`${dialog.content} ${styles.newDialog} ${styles.editor}`} data-scrollable
        aria-describedby={undefined}
        onEscapeKeyDown={event => { if (action.busy) event.preventDefault() }}
        onInteractOutside={event => event.preventDefault()}
        onCloseAutoFocus={event => { event.preventDefault(); opener.current?.focus() }}>
        <Dialog.Title asChild>
          <Text ref={title} tabIndex={-1} as="h2" variant="heading-h3">{review ? 'Review workflow' : 'New workflow'}</Text>
        </Dialog.Title>
        {review ? <>
          <div className={styles.reviewFacts}>
            <Text variant="body-emphasis-md">{review.draft.name}</Text>
            <Text variant="body-sm" tone="secondary"><b>Folder</b>{' · '}{review.agents[0].folder}</Text>
            {review.projectName && <Text variant="body-sm" tone="secondary"><b>Project</b>{' · '}{review.projectName}</Text>}
          </div>
          <ol className={styles.agentOrder} aria-label="Review step order">
            {review.agents.map(agent => <li key={agent.id}><AgentLabel agent={agent} /></li>)}
          </ol>
          <WorkflowPolicySummary policy={review.draft.policy} />
          <div className={styles.callout}>
            <Text variant="body-emphasis-sm" tone="system-warning">
              Matching final answers are shared with receiving providers
            </Text>
            <Text variant="body-sm" tone="primary">
              Saving creates new connections dedicated to this workflow. These connections pass only matching reports.
              {' '}Existing agent schedules stay active. Each agent must allow “Run complete.” on its own final line. Strict formats such as JSON only
              prevent handoffs and the final decision.
            </Text>
          </div>
          {reviewChanged && <Text role="alert" variant="body-sm" tone="system-destructive">
            The approved agent or project details changed. Go back and review the current setup.
          </Text>}
          {action.error && <Text role="alert" variant="body-sm" tone="system-destructive">{action.error}</Text>}
          <div className={styles.footer}>
            <Button hierarchy="ghost" disabled={action.busy} onClick={() => setReview(undefined)}>Back</Button>
            <Button hierarchy="primary" disabled={action.busy || reviewChanged} onClick={async () => {
              if (await action.run(() => api.save(review.draft))) {
                close()
                refresh()
              }
            }}>{action.busy ? 'Saving…' : 'Save workflow'}</Button>
          </div>
        </> : <form className={styles.editor} onSubmit={event => { event.preventDefault(); reviewDraft() }}>
          <Field label="Workflow name"><Input ref={nameInput} required maxLength={100} value={name} onChange={event => setName(event.target.value)} /></Field>
          <div className={styles.editorSteps}>
            <Text as="h3" variant="body-emphasis-sm">Agent order</Text>
            <Text variant="body-sm" tone="secondary">Choose 2–8 approved agents from the same folder.</Text>
            {!!ids.length && <ol className={styles.agentOrder} aria-label="Selected agents">
              {ids.map((id, index) => {
                const agent = byId.get(id)
                const label = agent?.name ?? `step ${index + 1}`
                return <li key={id}>
                  <div className={styles.editorStep}>
                    {agent ? <AgentLabel agent={agent} /> : <Text variant="body-sm" tone="system-warning">Agent no longer available</Text>}
                    <div className={styles.stepActions}>
                      <Button hierarchy="ghost" size="xs" iconOnly startIcon={<ArrowUp />}
                        aria-label={`Move ${label} up`} aria-disabled={index === 0} onClick={() => move(index, -1)} />
                      <Button hierarchy="ghost" size="xs" iconOnly startIcon={<ArrowDown />}
                        aria-label={`Move ${label} down`} aria-disabled={index === ids.length - 1} onClick={() => move(index, 1)} />
                      <Button hierarchy="ghost" size="xs" iconOnly startIcon={<X />}
                        aria-label={`Remove ${label}`} onClick={() => remove(id)} />
                    </div>
                  </div>
                </li>
              })}
            </ol>}
            <Field id={selectId} label="Add agent">
              <select ref={picker} id={selectId} value="" className={styles.select}
                aria-disabled={!available.length || ids.length >= MAX_STEPS}
                onChange={event => {
                  const id = event.target.value
                  if (ids.length < MAX_STEPS && available.some(agent => agent.id === id)) setIds([...ids, id])
                }}>
                <option value="">{ids.length >= MAX_STEPS ? 'Eight steps selected'
                  : !available.length ? 'No more approved agents in this folder' : 'Choose an approved agent'}</option>
                {ids.length < MAX_STEPS && available.map(agent => <option value={agent.id} key={agent.id}>
                  {agent.name} · {providerName(agent.provider)} · {agent.model}
                  {agent.screened && ' · Slack-screened'}
                  {folder === undefined && ` · ${agent.folder}`}
                </option>)}
              </select>
            </Field>
            {folder && <Text variant="body-xs" tone="secondary"><b>Folder</b>{' · '}{folder}</Text>}
            {!sameFolder && <Text role="alert" variant="body-sm" tone="system-destructive">Remove agents outside the selected folder.</Text>}
            {screenedReceiver && <Text role="alert" variant="body-sm" tone="system-destructive">
              An agent with a Slack check can only be the first step. Move it to the start or remove it.
            </Text>}
          </div>
          {(page.projects.length > 0 || projectId) && <Field id={projectSelectId} label="Project (optional)">
            <select id={projectSelectId} value={projectId} className={styles.select} onChange={event => setProjectId(event.target.value)}>
              <option value="">No project</option>
              {projectId && !project && <option value={projectId}>Project no longer available</option>}
              {page.projects.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
            </select>
          </Field>}
          <div className={styles.editorSteps}>
            <details className={styles.controls} open={controlsOpen} onToggle={event => setControlsOpen(event.currentTarget.open)}>
              <summary>Workflow controls (optional)</summary>
              <div className={styles.controlFields}>
                <Field id={startSelectId} label="First agent’s report">
                  <select id={startSelectId} value={start} className={styles.select}
                    onChange={event => setStart(event.target.value as WorkflowPolicy['start'])}>
                    {Object.entries(START_LABEL).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
                  </select>
                </Field>
                <Field label="Daily start limit (optional)">
                  <Input inputMode="numeric" value={limit} placeholder="No limit" aria-describedby={limitHelpId}
                    aria-invalid={!validLimit || undefined} onChange={event => setLimit(event.target.value)} />
                </Field>
              </div>
              <label className={styles.parallel}>
                <input type="checkbox" checked={parallel} disabled={agents.length < MIN_PARALLEL_STEPS}
                  onChange={event => setParallel(event.target.checked)} />
                Run middle agents in parallel{agents.length < MIN_PARALLEL_STEPS && ' (requires 4 agents)'}
              </label>
            </details>
            {(controlsOpen || !validLimit) && <Text id={limitHelpId} variant="body-xs"
              tone={validLimit ? 'secondary' : 'system-destructive'} role={validLimit ? undefined : 'alert'}>
              {validLimit ? 'Limit applies only to starts of this workflow per UTC day.' : 'Enter a whole number from 1 to 1,000 or leave the limit blank.'}
            </Text>}
          </div>
          <div className={styles.footer}>
            <Dialog.Close asChild><Button>Cancel</Button></Dialog.Close>
            <Button type="submit" hierarchy="primary" disabled={!canReview}>Review workflow</Button>
          </div>
        </form>}
      </Dialog.Content>
    </DialogPortal>
  </Dialog.Root>
}
