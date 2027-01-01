import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { ManagedWorkflows } from '../../src/renderer/agents/ManagedWorkflows'
import { Covered } from '../../src/renderer/state/covered'
import { innovationWorkflow } from '../../src/shared/innovationWorkflow'
import type { Workflow, WorkflowAgent, WorkflowBridge, WorkflowPage, WorkflowRun } from '../../src/shared/managedWorkflows'
import { deferred } from '../deferred'

const agent = (id: string, name: string, extra: Partial<WorkflowAgent> = {}): WorkflowAgent => ({
  id, name, revision: 4, token: `approval-${id}`, folder: '/tmp/fixture', provider: 'claude',
  model: 'Example Claude Model', scheduled: false, screened: false, ...extra,
})
const [evidenceRole, investigatorRole, strategistRole, builderRole, reviewerRole] = innovationWorkflow.roles
const scout = agent('scout', 'Scout', { scheduled: true, templateKey: evidenceRole.key })
const reviewer = agent('reviewer', 'Reviewer', { provider: 'codex', model: 'Example Codex Model', templateKey: reviewerRole.key })
const writer = agent('writer', 'Writer', { provider: 'gemini', model: 'Example Gemini Model' })
const analyst = agent('analyst', 'Analyst')
const other = agent('other', 'Other folder agent', { folder: '/tmp/other-fixture' })

const attempt = (id: string, runId: string | null): WorkflowRun['steps'][number] => ({
  id, runId, at: 10, trigger: 'manual', outcome: 'completed',
})
const oldRun: WorkflowRun = {
  id: 'workflow-old', at: 1, state: 'failed',
  steps: [attempt('old-attempt', 'scout-session-old'), { ...attempt('failed-attempt', null), outcome: 'failed' }],
}
const latestRun: WorkflowRun = {
  id: 'workflow-new', at: 2, state: 'review',
  steps: [attempt('new-attempt', 'scout-session-new'), attempt('review-attempt', 'reviewer-session')],
}
const workflow: Workflow = {
  id: 'report-flow', name: 'Report flow', folder: scout.folder, projectId: 'project-a',
  agents: [scout, reviewer], ready: true, runs: [oldRun, latestRun],
}
const project = { id: 'project-a', name: 'Test project' }

function setup(overrides: Partial<WorkflowPage> = {}) {
  let page: WorkflowPage = { workflows: [workflow], agents: [scout, reviewer, writer, other], projects: [project], ...overrides }
  const api = {
    list: vi.fn(async (teamIds?: string[]) => teamIds === undefined ? page : {
      ...page,
      workflows: page.workflows.filter(workflow => workflow.agents.some(agent => teamIds.includes(agent.id))),
    }),
    picker: vi.fn(async () => ({ ...page, workflows: [] })),
    earlier: vi.fn<WorkflowBridge['earlier']>().mockResolvedValue({ runs: [], moreDecisions: false }),
    pending: vi.fn<WorkflowBridge['pending']>(),
    project: vi.fn<WorkflowBridge['project']>(),
    save: vi.fn<WorkflowBridge['save']>().mockResolvedValue(undefined),
    remove: vi.fn<WorkflowBridge['remove']>(async id => {
      page = { ...page, workflows: page.workflows.filter(item => item.id !== id) }
    }),
    run: vi.fn<WorkflowBridge['run']>().mockResolvedValue(undefined),
    decide: vi.fn<WorkflowBridge['decide']>().mockResolvedValue(undefined),
    addResult: vi.fn<WorkflowBridge['addResult']>().mockResolvedValue(undefined),
    notNow: vi.fn<WorkflowBridge['notNow']>().mockResolvedValue(undefined),
  } satisfies WorkflowBridge
  return { api, setPage: (next: Partial<WorkflowPage>) => { page = { ...page, ...next } } }
}

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const change = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } })

it('prefills renamed agents by template key, reviews the ordered handoffs and saves the approved revisions', async () => {
  const sameName = agent('other-reviewer', reviewerRole.template.name)
  const { api } = setup({ workflows: [], agents: [scout, reviewer, writer, other, sameName] })
  const roles = [reviewerRole.template.name, ' evidence scout ', 'missing', evidenceRole.template.name]
  render(<ManagedWorkflows api={api} onSession={vi.fn()} initialName="Morning review" roleNames={roles} />)

  const editor = within(await screen.findByRole('dialog', { name: 'New workflow' }))
  expect(editor.getByRole('textbox', { name: 'Workflow name' })).toHaveValue('Morning review')
  const picked = within(editor.getByRole('list', { name: 'Selected agents' }))
  expect(picked.getAllByRole('listitem').map(row => row.textContent)).toEqual([
    'ReviewerChatGPT · Example Codex Model', 'ScoutClaude · Example Claude Model',
  ])
  const picker = editor.getByRole('combobox', { name: 'Add agent' })
  expect(within(picker).queryByRole('option', { name: /Other folder agent/ })).toBeNull()
  change(picker, writer.id)
  fireEvent.click(editor.getByRole('button', { name: 'Move Scout up' }))
  fireEvent.click(editor.getByRole('button', { name: 'Remove Writer' }))
  change(editor.getByRole('combobox', { name: 'Project (optional)' }), project.id)
  fireEvent.click(editor.getByRole('button', { name: 'Review workflow' }))

  const review = within(screen.getByRole('dialog', { name: 'Review workflow' }))
  expect(review.getByRole('heading', { name: 'Review workflow' })).toHaveFocus()
  expect(review.getByText(/Saving creates new connections dedicated to this workflow/)).toHaveTextContent(
    /pass only matching reports.*Existing agent schedules stay active/,
  )
  expect(review.queryByText(/Daily start limit/)).toBeNull()
  expect(review.getByText('/tmp/fixture', { exact: false })).toBeVisible()
  expect(review.getByText('Test project', { exact: false })).toBeVisible()
  expect(within(review.getByRole('list', { name: 'Review step order' })).getAllByRole('listitem').map(row => row.textContent)).toEqual([
    'ScoutClaude · Example Claude Model', 'ReviewerChatGPT · Example Codex Model',
  ])
  expect(api.save).not.toHaveBeenCalled()
  expect(api.list).toHaveBeenCalledTimes(1)

  fireEvent.click(review.getByRole('button', { name: 'Back' }))
  expect(editor.getByRole('textbox', { name: 'Workflow name' })).toHaveFocus()
  fireEvent.click(editor.getByRole('button', { name: 'Review workflow' }))
  fireEvent.click(review.getByRole('button', { name: 'Save workflow' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(api.save).toHaveBeenCalledExactlyOnceWith({
    name: 'Morning review',
    projectId: project.id,
    agents: [scout, reviewer].map(({ id, revision, token }) => ({ id, revision, token })),
  })
  expect(api.list).toHaveBeenCalledTimes(2)
  await waitFor(() => expect(screen.getByRole('button', { name: 'New workflow' })).toHaveFocus())
})

it('leaves ambiguous keys, imports and custom agents for manual selection', async () => {
  const sameTemplate = agent('second-scout', 'Second Scout', { folder: other.folder, templateKey: evidenceRole.key })
  const imported = agent('imported', investigatorRole.template.name)
  const wrongKey = agent('wrong-key', strategistRole.template.name, { templateKey: 'other-template' })
  const custom = agent('custom', 'Custom role', { templateKey: builderRole.key })
  const { api } = setup({ agents: [reviewer, sameTemplate, imported, wrongKey, custom, scout] })
  const roles = [reviewerRole.template.name, evidenceRole.template.name, imported.name, wrongKey.name, custom.name]
  render(<ManagedWorkflows api={api} onSession={vi.fn()} initialName="Manual choices" roleNames={roles} />)

  const editor = within(await screen.findByRole('dialog', { name: 'New workflow' }))
  const selected = within(editor.getByRole('list', { name: 'Selected agents' }))
  expect(selected.getAllByRole('listitem')).toHaveLength(1)
  expect(selected.getByRole('listitem')).toHaveTextContent(reviewer.name)
  const picker = editor.getByRole('combobox', { name: 'Add agent' })
  for (const item of [scout, imported, wrongKey, custom]) {
    expect(within(picker).getAllByRole('option').some(option => (option as HTMLOptionElement).value === item.id)).toBe(true)
  }
  change(picker, imported.id)
  fireEvent.click(editor.getByRole('button', { name: 'Review workflow' }))
  const review = within(screen.getByRole('dialog', { name: 'Review workflow' }))
  expect(review.getByText(imported.name)).toBeVisible()
  expect(api.save).not.toHaveBeenCalled()
})

it('enforces the picker bounds and leaves the project optional', async () => {
  const agents = Array.from({ length: 9 }, (_, index) => agent(`step-${index}`, `Agent ${index + 1}`))
  const { api } = setup({ agents, workflows: [], projects: [] })
  render(<ManagedWorkflows api={api} onSession={vi.fn()} />)
  await waitFor(() => expect(screen.getByRole('button', { name: 'New workflow' })).toBeEnabled())
  click('New workflow')
  const editor = within(screen.getByRole('dialog', { name: 'New workflow' }))
  change(editor.getByRole('textbox', { name: 'Workflow name' }), '  Test chain  ')
  const picker = editor.getByRole('combobox', { name: 'Add agent' })
  change(picker, agents[0].id)
  expect(editor.getByRole('button', { name: 'Review workflow' })).toBeDisabled()
  agents.slice(1, 8).forEach(item => change(picker, item.id))
  expect(picker).toHaveAttribute('aria-disabled', 'true')
  expect(within(picker).queryByRole('option', { name: /Agent 9/ })).toBeNull()
  expect(within(editor.getByRole('list', { name: 'Selected agents' })).getAllByRole('listitem')).toHaveLength(8)
  fireEvent.click(editor.getByRole('button', { name: 'Review workflow' }))
  click('Save workflow')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(api.save).toHaveBeenCalledExactlyOnceWith({
    name: 'Test chain', agents: agents.slice(0, 8).map(({ id, revision, token }) => ({ id, revision, token })),
  })
})

it('reviews and saves dedicated parallel handoffs with a first-agent condition and a UTC limit', async () => {
  const agents = [scout, writer, analyst, reviewer]
  const { api } = setup({ workflows: [], agents })
  render(<ManagedWorkflows api={api} onSession={vi.fn()} initialName="Parallel reports" />)

  const editor = within(await screen.findByRole('dialog', { name: 'New workflow' }))
  fireEvent.click(editor.getByText('Workflow controls (optional)'))
  expect(await editor.findByText('Limit applies only to starts of this workflow per UTC day.')).toBeVisible()
  const firstReport = editor.getByRole('combobox', { name: 'First agent’s report' })
  expect(firstReport).toHaveDisplayValue('Any successful run')
  expect(within(firstReport).getByRole('option', { name: 'Only scheduled runs' })).toHaveValue('scheduled')
  const addAgent = editor.getByRole('combobox', { name: 'Add agent' })
  const parallel = editor.getByRole('checkbox', { name: /Run middle agents in parallel/ })
  agents.slice(0, 3).forEach(item => change(addAgent, item.id))
  expect(parallel).toBeDisabled()
  change(addAgent, reviewer.id)
  fireEvent.click(parallel)
  change(firstReport, 'workflow')

  const limit = editor.getByRole('textbox', { name: 'Daily start limit (optional)' })
  const reviewButton = editor.getByRole('button', { name: 'Review workflow' })
  for (const invalid of ['0', '1001', '1.5', '1e2', 'unknown']) {
    change(limit, invalid)
    expect(limit).toBeInvalid()
    expect(reviewButton).toBeDisabled()
  }
  change(limit, '1')
  expect(reviewButton).toBeEnabled()
  change(limit, '1000')
  expect(editor.queryByRole('alert')).toBeNull()
  fireEvent.click(reviewButton)

  const review = within(screen.getByRole('dialog', { name: 'Review workflow' }))
  expect(review.getByText(/The first agent’s report goes to each middle agent/)).toHaveTextContent(
    /waits for successful reports from all middle agents in the same workflow run/,
  )
  expect(review.getByText(/Only this workflow’s Run now/)).toBeVisible()
  expect(review.getByText(/1000 per UTC day. Only starts of this workflow count/)).toBeVisible()
  expect(review.getByText(/Saving creates new connections dedicated to this workflow/)).toHaveTextContent(
    /pass only matching reports.*Existing agent schedules stay active/,
  )
  expect(api.save).not.toHaveBeenCalled()
  fireEvent.click(review.getByRole('button', { name: 'Back' }))
  expect(editor.getByRole('textbox', { name: 'Daily start limit (optional)' })).toHaveValue('1000')
  expect(editor.getByRole('checkbox', { name: 'Run middle agents in parallel' })).toBeChecked()
  fireEvent.click(editor.getByRole('button', { name: 'Review workflow' }))
  fireEvent.click(review.getByRole('button', { name: 'Save workflow' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(api.save).toHaveBeenCalledExactlyOnceWith({
    name: 'Parallel reports',
    agents: agents.map(({ id, revision, token }) => ({ id, revision, token })),
    policy: { parallel: true, start: 'workflow', dailyLimit: 1000 },
  })
})

it('omits the policy after resetting controls and removing the fourth agent', async () => {
  const agents = [scout, writer, analyst, reviewer]
  const { api } = setup({ workflows: [], agents })
  render(<ManagedWorkflows api={api} onSession={vi.fn()} initialName="Default reports" />)
  const editor = within(await screen.findByRole('dialog', { name: 'New workflow' }))
  const addAgent = editor.getByRole('combobox', { name: 'Add agent' })
  agents.forEach(item => change(addAgent, item.id))
  fireEvent.click(editor.getByText('Workflow controls (optional)'))
  fireEvent.click(editor.getByRole('checkbox', { name: 'Run middle agents in parallel' }))
  const condition = editor.getByRole('combobox', { name: 'First agent’s report' })
  const limit = editor.getByRole('textbox', { name: 'Daily start limit (optional)' })
  change(condition, 'scheduled')
  change(limit, '1')
  change(condition, 'any')
  change(limit, '')
  fireEvent.click(editor.getByRole('button', { name: 'Remove Reviewer' }))
  expect(editor.getByRole('checkbox', { name: /Run middle agents in parallel/ })).not.toBeChecked()
  click('Review workflow')
  const review = within(screen.getByRole('dialog', { name: 'Review workflow' }))
  expect(review.getByText(/Saving creates new connections dedicated to this workflow/)).toBeVisible()
  expect(review.getByText('First agent’s report').parentElement).toHaveTextContent('First agent’s report · Any successful run, including scheduled, manual and triggered runs')
  expect(review.queryByText(/Daily start limit|each middle agent/)).toBeNull()
  click('Save workflow')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(api.save).toHaveBeenCalledExactlyOnceWith({
    name: 'Default reports', agents: agents.slice(0, 3).map(({ id, revision, token }) => ({ id, revision, token })),
  })
})

it('names what starts a run when reviewing a workflow with no rules chosen', async () => {
  const agents = [scout, reviewer]
  const { api } = setup({ workflows: [], agents })
  render(<ManagedWorkflows api={api} onSession={vi.fn()} initialName="Default start" />)
  const editor = within(await screen.findByRole('dialog', { name: 'New workflow' }))
  agents.forEach(item => change(editor.getByRole('combobox', { name: 'Add agent' }), item.id))
  fireEvent.click(editor.getByRole('button', { name: 'Review workflow' }))

  const review = within(screen.getByRole('dialog', { name: 'Review workflow' }))
  expect(review.getByText('First agent’s report').parentElement).toHaveTextContent('First agent’s report · Any successful run, including scheduled, manual and triggered runs')
  expect(review.queryByText(/Daily start limit|each middle agent/)).toBeNull()
  fireEvent.click(review.getByRole('button', { name: 'Save workflow' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(api.save).toHaveBeenCalledExactlyOnceWith({
    name: 'Default start', agents: agents.map(({ id, revision, token }) => ({ id, revision, token })),
  })
})

it('keeps a Slack-screened agent at the start of the reviewed chain', async () => {
  const screened = agent('screened', 'Screened scout', { screened: true, templateKey: investigatorRole.key })
  const { api } = setup({ agents: [scout, screened] })
  const roles = [evidenceRole.template.name, investigatorRole.template.name]
  render(<ManagedWorkflows api={api} onSession={vi.fn()} initialName="Screened reports" roleNames={roles} />)

  const editor = within(await screen.findByRole('dialog', { name: 'New workflow' }))
  expect(editor.getByRole('alert')).toHaveTextContent('An agent with a Slack check can only be the first step.')
  expect(editor.getByRole('button', { name: 'Review workflow' })).toBeDisabled()
  fireEvent.click(editor.getByRole('button', { name: 'Move Screened scout up' }))
  fireEvent.click(editor.getByRole('button', { name: 'Review workflow' }))
  const review = within(screen.getByRole('dialog', { name: 'Review workflow' }))
  expect(within(review.getByRole('list', { name: 'Review step order' })).getAllByRole('listitem')[0]).toHaveTextContent('Screened scout')
  expect(api.save).not.toHaveBeenCalled()
})

it('opens the exact latest and prior step sessions and refreshes after a decision and run request', async () => {
  const { api, setPage } = setup()
  const onSession = vi.fn()
  render(<ManagedWorkflows api={api} onSession={onSession} />)
  fireEvent.click(await screen.findByRole('button', { name: /Report flow/ }))
  const latest = within(screen.getByRole('region', { name: 'Latest run' }))
  const earlier = within(screen.getByRole('region', { name: 'Earlier runs' }))
  expect(screen.getByText('Agent order and providers').closest('details')).not.toHaveAttribute('open')
  const decision = latest.getByRole('region', { name: 'Report flow decision' })
  const steps = latest.getByRole('list', { name: 'Run steps' })
  expect(decision.compareDocumentPosition(steps) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(latest.getByText('Needs decision')).toBeVisible()
  fireEvent.click(latest.getByRole('button', { name: 'Open session for Scout' }))
  fireEvent.click(latest.getByRole('button', { name: 'Open session for Reviewer' }))
  fireEvent.click(earlier.getByRole('button', { name: /Failed/ }))
  fireEvent.click(earlier.getByRole('button', { name: 'Open session for Scout' }))
  expect(earlier.queryByRole('button', { name: 'Open session for Reviewer' })).toBeNull()
  expect(onSession.mock.calls).toEqual([['scout-session-new'], ['reviewer-session'], ['scout-session-old']])
  expect(api.list).toHaveBeenCalledTimes(1)

  setPage({ workflows: [{ ...workflow, runs: [oldRun, { ...latestRun, decision: 'Approve' }] }] })
  change(latest.getByRole('textbox', { name: 'Decision note' }), 'Check the synthetic result.')
  fireEvent.click(latest.getByRole('button', { name: 'Approve' }))
  expect(await latest.findByRole('button', { name: 'Add result' })).toBeVisible()
  expect(api.decide).toHaveBeenCalledExactlyOnceWith(workflow.id, latestRun.id, 'Approve', 'Check the synthetic result.')

  const inFlight = deferred()
  api.run.mockReturnValueOnce(inFlight.promise)
  click('Run now')
  expect(screen.getByRole('button', { name: 'Run now' })).toBeDisabled()
  await act(async () => inFlight.resolve())
  expect(screen.getByText('Run requested.')).toBeVisible()
  expect(api.run).toHaveBeenCalledExactlyOnceWith(workflow.id)
  expect(api.list).toHaveBeenCalledTimes(3)
})

it('attributes a partial parallel run to recorded step positions', async () => {
  const partial: WorkflowRun = {
    ...latestRun, state: 'waiting',
    steps: [{ ...attempt('root', 'scout-session'), position: 0 }, { ...attempt('branch', 'analyst-session'), position: 2 }],
  }
  const { api } = setup({ workflows: [{
    ...workflow, agents: [scout, writer, analyst, reviewer], runs: [partial], policy: { parallel: true, start: 'any' },
  }] })
  const onSession = vi.fn()
  render(<ManagedWorkflows api={api} onSession={onSession} />)
  fireEvent.click(await screen.findByRole('button', { name: /Report flow.*Waiting/ }))
  const steps = within(screen.getByRole('list', { name: 'Run steps' }))
  expect(steps.queryByRole('button', { name: 'Open session for Writer' })).toBeNull()
  fireEvent.click(steps.getByRole('button', { name: 'Open session for Scout' }))
  fireEvent.click(steps.getByRole('button', { name: 'Open session for Analyst' }))
  expect(onSession.mock.calls).toEqual([['scout-session'], ['analyst-session']])
})

it('asks for an answer on the step of the agent a run waits on, and only for that run', async () => {
  const open: WorkflowRun = {
    id: 'workflow-open', at: 3, state: 'waiting', answerIn: 'reviewer-session-open',
    steps: [attempt('open-attempt', 'scout-session-open'), attempt('open-review', 'reviewer-session-open')],
  }
  const { api } = setup({ workflows: [{ ...workflow, runs: [open, { ...oldRun, state: 'waiting' }] }] })
  const onSession = vi.fn()
  render(<ManagedWorkflows api={api} onSession={onSession} />)
  fireEvent.click(await screen.findByRole('button', { name: /Report flow.*Waiting/ }))
  const latest = within(screen.getByRole('region', { name: 'Latest run' }))
  // The step says what to do, in place of its outcome, and opens the session to answer in.
  const step = latest.getByRole('button', { name: 'Open session for Reviewer' })
  expect(step).toHaveAccessibleDescription('Answer the agent to continue.')
  expect(latest.getByRole('button', { name: 'Open session for Scout' })).toHaveAccessibleDescription('Parent turn completed')
  expect(latest.getAllByText('Answer the agent to continue.')).toHaveLength(1)
  expect(latest.getAllByRole('button')).toHaveLength(2)
  fireEvent.click(step)
  expect(onSession.mock.calls).toEqual([['reviewer-session-open']])
  // A run waiting on a report names no session to answer in.
  const earlier = within(screen.getByRole('region', { name: 'Earlier runs' }))
  fireEvent.click(earlier.getByRole('button', { name: /Waiting/ }))
  expect(earlier.getByRole('button', { name: 'Open session for Scout' })).toHaveAccessibleDescription('Parent turn completed')
  expect(earlier.queryByText('Answer the agent to continue.')).toBeNull()
})

it('shows the UTC budget and keeps Run now disabled when spent or scheduled-only', async () => {
  const limited: Workflow = { ...workflow, policy: { parallel: false, start: 'any', dailyLimit: 1 }, usedToday: 1 }
  const { api, setPage } = setup({ workflows: [limited] })
  render(<ManagedWorkflows api={api} onSession={vi.fn()} />)
  fireEvent.click(await screen.findByRole('button', { name: /Report flow/ }))
  const runNow = screen.getByRole('button', { name: 'Run now' })
  expect(screen.getByText(/1 of 1 starts used today \(UTC\)/)).toHaveTextContent('Daily limit reached.')
  expect(runNow).toBeDisabled()
  fireEvent.click(runNow)

  setPage({ workflows: [{ ...limited, policy: { parallel: false, start: 'scheduled', dailyLimit: 1 }, usedToday: 0 }] })
  click('Refresh')
  expect(await screen.findByText('0 of 1 starts used today (UTC).')).toBeVisible()
  expect(screen.getByText('Run now is unavailable for scheduled-only workflows.')).toBeVisible()
  expect(runNow).toBeDisabled()
  fireEvent.click(runNow)
  expect(api.run).not.toHaveBeenCalled()

  setPage({ workflows: [{ ...limited, usedToday: undefined }] })
  click('Refresh')
  expect(await screen.findByText('Today’s usage is unavailable.')).toBeVisible()
  setPage({ workflows: [{ ...limited, usedToday: 0 }] })
  click('Refresh')
  expect(await screen.findByText('0 of 1 starts used today (UTC).')).toBeVisible()
  expect(runNow).toBeEnabled()
})

it('requests older decisions only for the expanded workflow', async () => {
  const { api } = setup({ workflows: [{ ...workflow, runs: [{ ...latestRun, notNow: true }], moreDecisions: true }] })
  render(<ManagedWorkflows api={api} onSession={vi.fn()} />)
  fireEvent.click(await screen.findByRole('button', { name: /Report flow/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Load earlier decisions' }))
  await waitFor(() => expect(screen.queryByText('Load earlier decisions')).toBeNull())
  expect(api.earlier).toHaveBeenCalledExactlyOnceWith(workflow.id, latestRun.id)
  expect(api.list).toHaveBeenCalledTimes(1)
})

it('keeps a run set aside with Not now open to Approve or Decline and shows its earlier note', async () => {
  const aside: WorkflowRun = { ...latestRun, notNow: true, brief: 'Limited rollout.', decisions: [{ at: 3, note: 'Wait for pricing' }] }
  const { api } = setup({ workflows: [{ ...workflow, runs: [aside] }] })
  render(<ManagedWorkflows api={api} onSession={vi.fn()} />)
  fireEvent.click(await screen.findByRole('button', { name: /Report flow/ }))
  const form = within(screen.getByRole('region', { name: 'Report flow decision' }))
  expect(form.getByText('Report flow · Not now')).toBeVisible()
  expect(form.getByText(/^Note · This Mac · /)).toBeVisible()
  expect(form.getByText('Wait for pricing')).toBeVisible()
  expect(form.getAllByRole('button').map(button => button.textContent)).toEqual(['Approve', 'Decline'])
  expect(form.getByText('Your decision is saved in Orbit. Agents you connected to it start when you decide, and the decision, your note and the reviewer’s brief go to their provider.')).toBeVisible()
  change(form.getByRole('textbox', { name: 'Decision note' }), 'Pricing settled')
  fireEvent.click(form.getByRole('button', { name: 'Decline' }))
  await waitFor(() => expect(api.decide).toHaveBeenCalledExactlyOnceWith(workflow.id, aside.id, 'Decline', 'Pricing settled'))
  expect(api.notNow).not.toHaveBeenCalled()
})

it('shows a run waiting on an agent and a run set aside with Not now each in its own state', async () => {
  const open: WorkflowRun = {
    id: 'workflow-open', at: 3, state: 'waiting', answerIn: 'reviewer-session-open',
    steps: [attempt('open-attempt', 'scout-session-open'), attempt('open-review', 'reviewer-session-open')],
  }
  const { api } = setup({ workflows: [{ ...workflow, runs: [open, { ...latestRun, notNow: true }] }] })
  render(<ManagedWorkflows api={api} onSession={vi.fn()} />)
  fireEvent.click(await screen.findByRole('button', { name: /Report flow.*Waiting/ }))
  const latest = within(screen.getByRole('region', { name: 'Latest run' }))
  expect(latest.getByRole('button', { name: 'Open session for Reviewer' })).toHaveAccessibleDescription('Answer the agent to continue.')
  expect(latest.queryByText('Not now')).toBeNull()
  // The run set aside is tagged Not now, asks for no answer and is still open to a decision.
  const earlier = within(screen.getByRole('region', { name: 'Earlier runs' }))
  fireEvent.click(earlier.getByRole('button', { name: /Not now/ }))
  expect(earlier.queryByRole('button', { name: /Waiting|Needs decision/ })).toBeNull()
  expect(screen.getAllByText('Answer the agent to continue.')).toHaveLength(1)
  const form = within(screen.getByRole('region', { name: 'Report flow decision' }))
  expect(form.getAllByRole('button').map(button => button.textContent)).toEqual(['Approve', 'Decline'])
})

it('adds one optional result after Approve and offers nothing after Decline or a saved result', async () => {
  const approved: WorkflowRun = { ...latestRun, decision: 'Approve', note: 'Two weeks', decisions: [{ at: 3, choice: 'Approve', note: 'Two weeks' }] }
  const { api, setPage } = setup({ workflows: [{ ...workflow, runs: [approved] }] })
  render(<ManagedWorkflows api={api} onSession={vi.fn()} />)
  fireEvent.click(await screen.findByRole('button', { name: /Report flow/ }))
  const form = within(screen.getByRole('region', { name: 'Report flow decision' }))
  expect(form.getByText('Report flow · Approved')).toBeVisible()
  expect(form.getByText(/^Approved · This Mac · /)).toBeVisible()
  expect(form.getByRole('textbox', { name: 'Result' })).toHaveAttribute('placeholder', 'What happened')
  const add = form.getByRole('button', { name: 'Add result' })
  expect(form.getAllByRole('button')).toEqual([add])
  expect(add).toBeDisabled()
  change(form.getByRole('textbox', { name: 'Result' }), 'Eight participants')
  setPage({ workflows: [{ ...workflow, runs: [{ ...approved, result: 'Eight participants', resultAt: 4 }] }] })
  fireEvent.click(add)
  expect(await form.findByText('Result · Eight participants')).toBeVisible()
  expect(api.addResult).toHaveBeenCalledExactlyOnceWith(workflow.id, approved.id, 'Eight participants')
  expect(api.decide).not.toHaveBeenCalled()
  expect(form.queryByRole('textbox')).toBeNull()
  expect(form.queryByRole('button')).toBeNull()
  expect(screen.getByRole('region', { name: 'Report flow decision' })).not.toHaveTextContent(/trial|outcome|pursue|defer/i)
})

it('keeps a result draft on a loaded page when visibility refreshes recent runs', async () => {
  const recent: Workflow = { ...workflow, runs: [{ ...latestRun, decision: 'Decline' }], moreDecisions: true }
  const { api, setPage } = setup({ workflows: [recent] })
  api.earlier.mockResolvedValue({ runs: [{ ...oldRun, state: 'review', decision: 'Approve' }] })
  const view = (covered: boolean) => <Covered.Provider value={covered}>
    <ManagedWorkflows api={api} onSession={vi.fn()} />
  </Covered.Provider>
  const { rerender } = render(view(false))
  fireEvent.click(await screen.findByRole('button', { name: /Report flow/ }))
  click('Load earlier decisions')
  // A recorded decision reads in the past tense on its run.
  expect(screen.getByRole('button', { name: /Declined/ })).toBeVisible()
  fireEvent.click(await screen.findByRole('button', { name: /Approved/ }))
  change(screen.getByRole('textbox', { name: 'Result' }), 'Observed better retention')
  rerender(view(true))
  setPage({ workflows: [{ ...recent, name: 'Refreshed report', runs: [...recent.runs] }] })
  rerender(view(false))
  await screen.findByText('Refreshed report')
  expect(screen.getByRole('textbox', { name: 'Result' })).toHaveValue('Observed better retention')
  expect(api.earlier).toHaveBeenCalledTimes(1)
})

it('preserves team scope while opening and canceling the picker', async () => {
  const { api } = setup()
  render(<ManagedWorkflows api={api} onSession={vi.fn()} teamIds={[reviewer.id]} />)
  await screen.findByRole('button', { name: /Report flow/ })
  click('New workflow')
  await screen.findByRole('dialog')
  click('Cancel')
  expect(screen.getByRole('heading', { name: 'Team workflows' })).toBeVisible()
  expect(api.picker).toHaveBeenCalledTimes(1)
  expect(api.list).toHaveBeenCalledExactlyOnceWith([reviewer.id])
})

it('reads and refreshes a team scope, then confirms removal', async () => {
  const unrelated = { ...workflow, id: 'other-workflow', name: 'Unrelated workflow', agents: [writer, other] }
  const { api, setPage } = setup({ workflows: [{ ...workflow, ready: false, reason: 'Reviewer is not approved.' }, unrelated] })
  render(<ManagedWorkflows api={api} onSession={vi.fn()} teamIds={[reviewer.id]} />)
  fireEvent.click(await screen.findByRole('button', { name: /Report flow.*Run unavailable/ }))
  expect(screen.queryByRole('button', { name: /Unrelated workflow/ })).toBeNull()
  expect(screen.getByRole('button', { name: 'Run now' })).toBeDisabled()
  expect(screen.getByText('Reviewer is not approved.')).toBeVisible()

  setPage({ workflows: [workflow, unrelated] })
  click('Refresh')
  await waitFor(() => expect(screen.getByRole('button', { name: 'Run now' })).toBeEnabled())
  expect(screen.queryByText('Reviewer is not approved.')).toBeNull()
  click('Remove workflow')
  const dialog = within(screen.getByRole('dialog', { name: 'Remove Report flow?' }))
  expect(dialog.getByText(/Agents and their schedules stay in place/)).toBeVisible()
  expect(dialog.getByText(/Its decisions are kept/)).toBeVisible()
  expect(dialog.queryByText(/deletes/)).toBeNull()
  fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }))
  expect(api.remove).not.toHaveBeenCalled()
  await waitFor(() => expect(screen.getByRole('button', { name: 'Remove workflow' })).toHaveFocus())

  click('Remove workflow')
  fireEvent.click(within(screen.getByRole('dialog', { name: 'Remove Report flow?' })).getByRole('button', { name: 'Remove workflow' }))
  expect(await screen.findByText('No workflows include agents from this team.')).toBeVisible()
  expect(api.remove).toHaveBeenCalledExactlyOnceWith(workflow.id)
  expect(api.list.mock.calls.map(([ids]) => ids)).toEqual([[reviewer.id], [reviewer.id], [reviewer.id]])
  await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toHaveFocus())
})

it('keeps equal team membership stable and returns to an unscoped list', async () => {
  const unrelated = { ...workflow, id: 'other-workflow', name: 'Unrelated workflow', agents: [writer, other] }
  const { api } = setup({ workflows: [workflow, unrelated] })
  const firstRead = deferred<WorkflowPage>()
  api.list.mockReturnValueOnce(firstRead.promise)
  const view = (teamIds: string[]) => <ManagedWorkflows api={api} onSession={vi.fn()} teamIds={teamIds} />
  const { rerender } = render(view([scout.id, reviewer.id]))
  expect(api.list).toHaveBeenCalledExactlyOnceWith([reviewer.id, scout.id])
  rerender(view([reviewer.id, scout.id, scout.id]))
  expect(api.list).toHaveBeenCalledTimes(1)

  click('All workflows')
  expect(await screen.findByRole('button', { name: /Unrelated workflow/ })).toBeVisible()
  expect(api.list).toHaveBeenNthCalledWith(2, undefined)
  await act(async () => firstRead.resolve({ workflows: [workflow], agents: [], projects: [] }))
  expect(screen.getByRole('button', { name: /Unrelated workflow/ })).toBeVisible()

  click('Team workflows')
  expect(await screen.findByRole('button', { name: /Report flow/ })).toBeVisible()
  expect(screen.queryByRole('button', { name: /Unrelated workflow/ })).toBeNull()
  expect(api.list).toHaveBeenNthCalledWith(3, [reviewer.id, scout.id])

  rerender(view([writer.id]))
  expect(await screen.findByRole('button', { name: /Unrelated workflow/ })).toBeVisible()
  expect(screen.queryByRole('button', { name: /Report flow/ })).toBeNull()
  expect(api.list).toHaveBeenNthCalledWith(4, [writer.id])
})

it('catches up once after being covered and keeps a failed action available for retry', async () => {
  const { api } = setup()
  const renderPage = (covered: boolean) => <Covered.Provider value={covered}>
    <ManagedWorkflows api={api} onSession={vi.fn()} />
  </Covered.Provider>
  const { rerender } = render(renderPage(true))
  expect(api.list).not.toHaveBeenCalled()
  rerender(renderPage(false))
  fireEvent.click(await screen.findByRole('button', { name: /Report flow/ }))
  expect(api.list).toHaveBeenCalledTimes(1)

  api.run.mockRejectedValueOnce(new Error('The first agent is busy.'))
  click('Run now')
  expect(await screen.findByRole('alert')).toHaveTextContent('The first agent is busy.')
  expect(screen.getByRole('button', { name: 'Run now' })).toBeEnabled()
  expect(api.list).toHaveBeenCalledTimes(1)
  rerender(renderPage(true))
  expect(api.list).toHaveBeenCalledTimes(1)
  rerender(renderPage(false))
  expect(api.list).toHaveBeenCalledTimes(2)
})

it('refreshes the visible daily start allowance once at UTC midnight and pauses while covered', async () => {
  vi.useFakeTimers()
  try {
    vi.setSystemTime(new Date('2026-03-31T23:59:59.000Z'))
    const limited: Workflow = { ...workflow, policy: { parallel: false, start: 'any', dailyLimit: 1 }, usedToday: 1 }
    const { api, setPage } = setup({ workflows: [limited] })
    const view = (covered: boolean) => <Covered.Provider value={covered}>
      <ManagedWorkflows api={api} onSession={vi.fn()} />
    </Covered.Provider>
    const { rerender, unmount } = render(view(false))
    await act(async () => {})
    fireEvent.click(screen.getByRole('button', { name: /Report flow/ }))
    expect(screen.getByRole('button', { name: 'Run now' })).toBeDisabled()
    setPage({ workflows: [{ ...limited, usedToday: 0 }] })
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(api.list).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('button', { name: 'Run now' })).toBeEnabled()
    rerender(view(true))
    await act(async () => { await vi.advanceTimersByTimeAsync(86_400_000) })
    expect(api.list).toHaveBeenCalledTimes(2)
    unmount()
  } finally {
    vi.useRealTimers()
  }
})

it('discards an exhausted allowance if the first response crosses UTC midnight', async () => {
  vi.useFakeTimers()
  try {
    vi.setSystemTime(new Date('2026-04-30T23:59:59Z'))
    const limited: Workflow = { ...workflow, policy: { parallel: false, start: 'any', dailyLimit: 1 } }
    const { api } = setup({ workflows: [{ ...limited, usedToday: 0 }] })
    const first = deferred<WorkflowPage>()
    api.list.mockReturnValueOnce(first.promise)
    const { unmount } = render(<ManagedWorkflows api={api} onSession={vi.fn()} />)
    vi.setSystemTime(new Date('2026-05-01T00:00:01Z'))
    await act(async () => first.resolve({ workflows: [{ ...limited, usedToday: 1 }], agents: [], projects: [] }))
    expect(api.list).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: /Report flow/ }))
    expect(screen.getByRole('button', { name: 'Run now' })).toBeEnabled()
    unmount()
  } finally {
    vi.useRealTimers()
  }
})
