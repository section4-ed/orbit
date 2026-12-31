import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { ManagedWorkflows } from '../../src/renderer/agents/ManagedWorkflows'
import { Covered } from '../../src/renderer/state/covered'
import { innovationWorkflow } from '../../src/shared/innovationWorkflow'
import type { ManagedAttempt } from '../../src/shared/managedRuns'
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
const other = agent('other', 'Other folder agent', { folder: '/tmp/other-fixture' })

const attempt = (id: string, runId: string | null): ManagedAttempt => ({
  id, runId, sessionLink: null, at: 10, trigger: 'manual', outcome: 'completed',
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
  expect(review.getByText(/All future successful reports/)).toHaveTextContent(
    /their final answer with the next agent’s provider.*scheduled, manual, and unrelated runs.*Existing agent schedules stay active/,
  )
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

  setPage({ workflows: [{ ...workflow, runs: [oldRun, { ...latestRun, decision: 'Pursue' }] }] })
  change(latest.getByRole('textbox', { name: 'Decision note' }), 'Check the synthetic result.')
  fireEvent.click(latest.getByRole('button', { name: 'Pursue' }))
  expect(await latest.findByRole('button', { name: 'Save outcome' })).toBeVisible()
  expect(api.decide).toHaveBeenCalledExactlyOnceWith(workflow.id, latestRun.id, 'Pursue', 'Check the synthetic result.', undefined)

  const inFlight = deferred()
  api.run.mockReturnValueOnce(inFlight.promise)
  click('Run now')
  expect(screen.getByRole('button', { name: 'Run now' })).toBeDisabled()
  await act(async () => inFlight.resolve())
  expect(screen.getByText('Run requested.')).toBeVisible()
  expect(api.run).toHaveBeenCalledExactlyOnceWith(workflow.id)
  expect(api.list).toHaveBeenCalledTimes(3)
})

it('requests older decisions only for the expanded workflow', async () => {
  const { api } = setup({ workflows: [{ ...workflow, runs: [{ ...latestRun, decision: 'Defer' }], moreDecisions: true }] })
  render(<ManagedWorkflows api={api} onSession={vi.fn()} />)
  fireEvent.click(await screen.findByRole('button', { name: /Report flow/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Load earlier decisions' }))
  await waitFor(() => expect(screen.queryByText('Load earlier decisions')).toBeNull())
  expect(api.earlier).toHaveBeenCalledExactlyOnceWith(workflow.id, latestRun.id)
  expect(api.list).toHaveBeenCalledTimes(1)
})

it('keeps a trial draft on a loaded page when visibility refreshes recent runs', async () => {
  const recent: Workflow = { ...workflow, runs: [{ ...latestRun, decision: 'Decline' }], moreDecisions: true }
  const { api, setPage } = setup({ workflows: [recent] })
  api.earlier.mockResolvedValue({ runs: [{ ...oldRun, state: 'review', decision: 'Pursue' }] })
  const view = (covered: boolean) => <Covered.Provider value={covered}>
    <ManagedWorkflows api={api} onSession={vi.fn()} />
  </Covered.Provider>
  const { rerender } = render(view(false))
  fireEvent.click(await screen.findByRole('button', { name: /Report flow/ }))
  click('Load earlier decisions')
  fireEvent.click(await screen.findByRole('button', { name: /Pursue/ }))
  change(screen.getByRole('textbox', { name: 'Trial outcome' }), 'Observed better retention')
  rerender(view(true))
  setPage({ workflows: [{ ...recent, name: 'Refreshed report', runs: [...recent.runs] }] })
  rerender(view(false))
  await screen.findByText('Refreshed report')
  expect(screen.getByRole('textbox', { name: 'Trial outcome' })).toHaveValue('Observed better retention')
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
  const { api, setPage } = setup({ workflows: [{ ...workflow, ready: false }, unrelated] })
  render(<ManagedWorkflows api={api} onSession={vi.fn()} teamIds={[reviewer.id]} />)
  fireEvent.click(await screen.findByRole('button', { name: /Report flow.*Run unavailable/ }))
  expect(screen.queryByRole('button', { name: /Unrelated workflow/ })).toBeNull()
  expect(screen.getByRole('button', { name: 'Run now' })).toBeDisabled()

  setPage({ workflows: [workflow, unrelated] })
  click('Refresh')
  await waitFor(() => expect(screen.getByRole('button', { name: 'Run now' })).toBeEnabled())
  click('Remove workflow')
  const dialog = within(screen.getByRole('dialog', { name: 'Remove Report flow?' }))
  expect(dialog.getByText(/Preexisting triggers and agent schedules stay in place/)).toBeVisible()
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
