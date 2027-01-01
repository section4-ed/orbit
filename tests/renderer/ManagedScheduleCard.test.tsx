import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { ManagedBridge, ManagedConfig, ManagedConversation, ManagedDraft, ManagedRequest, ManagedState } from '../../src/shared/managedRuns'
import { asStructured, compilePlan, type StructuredPlan } from '../../src/shared/agentPlan'
import type { ChangeEvent } from '../../src/shared/types'
import { deferred } from '../deferred'
import { scheduleLabel } from '../../src/renderer/agents/ManagedScheduleFields'
import { ManagedScheduleCard } from '../../src/renderer/composer/ManagedScheduleCard'
import { Covered } from '../../src/renderer/state/covered'

const draft: ManagedDraft = {
  id: 'agent',
  revision: 3,
  definition: { schemaVersion: 2, name: 'Release check', instructions: 'Summarize release notes.' },
}
const config: ManagedConfig = {
  provider: 'codex', model: 'fixture-model', folder: '/fixture/project', time: '09:30', cadence: 'weekdays',
}

const project = { folder: '/canonical/project', folderId: 'device:inode' }
const cancelled = { id: 'withdrawn', name: draft.definition.name, reason: 'cancelled' } as const
const retried: ManagedRequest = { id: 'fresh', action: 'pause', draft, config, timeZone: 'America/New_York' }

function mount(drafts = [draft], watched = false, side = false) {
  const conversation: ManagedConversation = { drafts, request: null }
  const state: ManagedState = {
    binding: { ...config, token: 'saved', revision: 3, approved: true, enabled: true },
    models: [{ provider: config.provider, id: config.model, label: 'Fixture Model', efforts: ['medium', 'high'] }],
    nextAt: Date.parse('2026-12-21T14:30:00Z'), timeZone: 'America/New_York', runId: null,
    busy: false, canRun: true, status: null, lastAt: null, history: [], lastAttempt: null, error: null,
  }
  const listeners = new Set<(event: ChangeEvent) => void>()
  const api: ManagedBridge = {
    conversation: vi.fn(async () => ({ ...conversation })),
    state: vi.fn(async () => ({ ...state })),
    ...(watched && { stopState: vi.fn(async () => {}) }),
    answer: vi.fn(async () => {}),
    requestAgain: vi.fn(async () => retried),
    chooseFolder: vi.fn(), reviewFolder: vi.fn(async () => ({ project, timeZone: state.timeZone })), configure: vi.fn(async () => {}), schedule: vi.fn(), investigate: vi.fn(), runNow: vi.fn(), resetSession: vi.fn(),
  }
  const bar = document.createElement('div')
  const onChange = (listener: (event: ChangeEvent) => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  const card = <ManagedScheduleCard reviewSlot={bar} api={api} runId="run" openRun={vi.fn()} onChange={onChange}
    side={side ? { title: 'Fixture side session', reportError: vi.fn(), restoreFocus: vi.fn() } : undefined} />
  const view = (covered: boolean) => <Covered.Provider value={covered}>{card}</Covered.Provider>
  const { container, rerender } = render(view(false))
  container.append(bar)
  return {
    api, state, conversation, container, bar,
    cover: (covered: boolean) => rerender(view(covered)),
    update: (...events: ChangeEvent[]) => act(async () => events.forEach(event => listeners.forEach(listener => listener(event)))),
  }
}

async function openSchedule(name = '1 agent') {
  fireEvent.click(await screen.findByRole('button', { name }))
  const dialog = within(await screen.findByRole('dialog', { name: 'Schedule settings' }))
  await dialog.findByText('Active')
  return dialog
}

it('keeps only a count in the bar and reads schedule details only while open', async () => {
  const { api, bar, container, conversation, update } = mount([])
  await update({ kind: 'portable' })
  expect(bar).toBeEmptyDOMElement()
  conversation.drafts = [draft, { ...draft, id: 'other' }]
  await update({ kind: 'portable' })
  expect(within(bar).getByRole('button', { name: '2 agents' })).toBeVisible()
  expect(container.children).toHaveLength(1)
  expect(container.firstChild).toBe(bar)
  await update({ kind: 'managed' })
  expect(api.state).not.toHaveBeenCalled()
  conversation.drafts = [draft]
  await update({ kind: 'portable' })
  fireEvent.click(within(bar).getByRole('button', { name: '1 agent' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Run now' }))
  expect(api.runNow).toHaveBeenCalledExactlyOnceWith(draft, 'saved')
  fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  await update({ kind: 'managed' })
  expect(api.state).toHaveBeenCalledTimes(1)
})

it('lets you leave settings to reach Stop before a manual run finishes starting', async () => {
  const { api } = mount()
  const starting = deferred()
  vi.mocked(api.runNow).mockReturnValueOnce(starting.promise)
  const dialog = await openSchedule()
  fireEvent.click(dialog.getByRole('button', { name: 'Run now' }))
  expect(dialog.getByRole('button', { name: 'Starting…' })).toBeDisabled()
  expect(dialog.getByRole('button', { name: 'Close' })).toBeEnabled()
  fireEvent.click(dialog.getByRole('button', { name: 'Close dialog' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  await act(async () => starting.resolve())
  expect(api.runNow).toHaveBeenCalledTimes(1)
})

it('keeps a blocked schedule warning and disabled Run now inside settings', async () => {
  const { state, api } = mount()
  state.canRun = false
  state.error = 'Check the managed session folders.'
  const button = await screen.findByRole('button', { name: '1 agent' })
  expect(screen.queryByRole('alert')).toBeNull()
  fireEvent.click(button)
  const dialog = within(await screen.findByRole('dialog'))
  expect(await dialog.findByRole('alert')).toHaveTextContent(state.error)
  expect(dialog.getByRole('button', { name: 'Run now' })).toBeDisabled()
  expect(api.runNow).not.toHaveBeenCalled()
})

it('shows the live schedule and sends native changes only after a separate review', async () => {
  const { api } = mount()
  const edit = await screen.findByRole('button', { name: '1 agent' })
  edit.focus()
  fireEvent.click(edit)
  const dialog = within(await screen.findByRole('dialog'))
  await dialog.findByText('Active')
  expect(dialog.getByText(/Next run/)).toBeVisible()
  expect(dialog.queryByText(config.folder)).toBeNull()
  fireEvent.click(dialog.getByRole('button', { name: 'Reasoning effort: Provider default' }))
  fireEvent.click(dialog.getByRole('option', { name: 'High' }))
  expect(dialog.getByRole('button', { name: 'Run now' })).toBeDisabled()
  fireEvent.change(dialog.getByLabelText('Local time'), { target: { value: '10:45' } })
  fireEvent.click(dialog.getByRole('button', { name: 'Review changes' }))
  expect(await dialog.findByText(project.folder)).toBeVisible()
  expect(api.reviewFolder).toHaveBeenCalledWith(config.folder)
  expect(dialog.getByText(/Weekdays at/)).toBeVisible()
  expect(dialog.getByText(/\(America\/New_York\)/)).toBeVisible()
  expect(dialog.getByText(draft.definition.instructions)).toBeVisible()
  expect(dialog.getByText('High')).toBeVisible()
  expect(dialog.getByLabelText('Enable schedule on approval')).toBeChecked()
  expect(api.configure).not.toHaveBeenCalled()
  fireEvent.click(dialog.getByRole('button', { name: 'Approve revision 3' }))
  await waitFor(() => expect(api.configure).toHaveBeenCalledWith(draft, 'saved', { ...config, effort: 'high', time: '10:45' }, project, { enable: true, timeZone: 'America/New_York' }))
  expect(api.schedule).not.toHaveBeenCalled()
  await waitFor(() => expect(edit).toHaveFocus())
})

it('leaves an open schedule alone while changing the conversation style', async () => {
  const { api, update } = mount()
  await openSchedule()
  await update({ kind: 'settings', key: 'appearance' })
  await update({ kind: 'portable', configuredId: 'other' })
  expect(api.state).toHaveBeenCalledTimes(1)
  await update({ kind: 'models' })
  expect(api.state).toHaveBeenCalledTimes(2)
})

it('shows an expired request notice after one conversation read on return from hidden', async () => {
  const { api, conversation, update } = mount()
  fireEvent.click(await screen.findByRole('button', { name: '1 agent' }))
  await screen.findByText('Active')
  conversation.request = { id: 'proposal', action: 'enable', draft, config, timeZone: 'America/New_York' }
  await update({ kind: 'managed-request', runId: 'run' })
  expect(api.conversation).toHaveBeenCalledTimes(2)
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  try {
    conversation.request = null
    conversation.cancelled = { ...cancelled, id: 'proposal', reason: 'expired' }
    await update({ kind: 'managed-request', runId: 'run' })
    await update({ kind: 'managed' }, { kind: 'managed-request', runId: 'run' })
    expect(api.conversation).toHaveBeenCalledTimes(2)
    expect(api.state).toHaveBeenCalledTimes(1)
    hidden.mockReturnValue(false)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(api.conversation).toHaveBeenCalledTimes(3)
    expect(api.conversation).toHaveBeenLastCalledWith('run', true)
    expect(api.state).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }))
    const notice = within(screen.getByRole('region', { name: 'Agent request notice' }))
    expect(notice.getByRole('status')).toHaveTextContent('The agent request for Release check expired.')
  } finally {
    hidden.mockRestore()
  }
})

it('defers composer conversation reads under Settings and catches up once', async () => {
  const { api, conversation, cover, update } = mount()
  await screen.findByRole('button', { name: '1 agent' })
  cover(true)
  conversation.drafts = []
  conversation.cancelled = cancelled
  await update({ kind: 'managed-request', runId: 'run' }, { kind: 'portable' })
  await update({ kind: 'managed-request', runId: 'other-run' }, { kind: 'managed-request', runId: 'run' })
  expect(vi.mocked(api.conversation).mock.calls).toEqual([['run', false]])
  expect(screen.queryByRole('region', { name: 'Agent request notice' })).toBeNull()

  cover(false)
  expect(await screen.findByRole('region', { name: 'Agent request notice' })).toBeVisible()
  expect(screen.queryByRole('button', { name: '1 agent' })).toBeNull()
  expect(vi.mocked(api.conversation).mock.calls).toEqual([['run', false], ['run', false]])
  cover(true)
  cover(false)
  expect(api.conversation).toHaveBeenCalledTimes(2)
})

it.each([true, false])('shows the trusted folder and whether repair resumes scheduling (%s)', async enable => {
  const { api, conversation, update } = mount([])
  conversation.request = { id: 'repair', action: 'configure', folderRepair: true, draft, config, enable, timeZone: 'America/New_York' }
  await update({ kind: 'managed-request', runId: 'run' })
  fireEvent.click(await screen.findByRole('button', { name: 'Review request' }))
  const name = enable ? 'Approve folder and resume' : 'Approve folder'
  const dialog = within(await screen.findByRole('dialog', { name }))
  expect(dialog.getByText(/Confirm you trust/)).toHaveTextContent(enable ? 'resumes' : 'stay off')
  expect(dialog.getByText(config.folder)).toBeVisible()
  expect(dialog.getByText(draft.definition.instructions)).toBeVisible()
  expect(api.answer).not.toHaveBeenCalled()
  fireEvent.click(dialog.getByRole('button', { name }))
  expect(api.answer).toHaveBeenCalledWith('run', 'repair', true)
})

it.each([
  [true, 'Mark successful runs done', /Move this agent’s successful sessions to Previous work/],
  [false, 'Stop marking runs done', /Leave this agent’s successful sessions on Home/],
] as const)('reviews an automatic completion change (%s) as leaving approval and the schedule alone', async (autoDone, name, effect) => {
  const { api, conversation, update } = mount([])
  conversation.request = { id: 'completion', action: 'configure', autoDone, draft, config, timeZone: 'America/New_York' }
  await update({ kind: 'managed-request', runId: 'run' })
  fireEvent.click(await screen.findByRole('button', { name: 'Review request' }))
  const dialog = within(await screen.findByRole('dialog', { name }))
  expect(dialog.getByText(effect)).toHaveTextContent('Approval, schedule and run settings stay unchanged.')
  expect(dialog.queryByText(/schedule will be paused/)).toBeNull()
  expect(screen.queryByRole('dialog', { name: 'Approve configuration' })).toBeNull()
  expect(dialog.getByText(config.folder)).toBeVisible()
  expect(api.answer).not.toHaveBeenCalled()
  fireEvent.click(dialog.getByRole('button', { name }))
  expect(api.answer).toHaveBeenCalledExactlyOnceWith('run', 'completion', true)
  expect(api.configure).not.toHaveBeenCalled()
  expect(api.schedule).not.toHaveBeenCalled()
})

it('keeps approval scoped to the exact pending request and dismisses explicitly', async () => {
  const { api, conversation, update } = mount()
  conversation.request = { id: 'proposal', action: 'enable', draft, config: { ...config, effort: 'high' }, timeZone: 'America/New_York' }
  await update({ kind: 'managed-request', runId: 'run' })
  const review = await screen.findByRole('button', { name: 'Review request' })
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(review)
  const dialog = within(await screen.findByRole('dialog', { name: 'Enable schedule' }))
  expect(dialog.getByText(config.folder)).toBeVisible()
  expect(dialog.getByText(draft.definition.instructions)).toBeVisible()
  expect(dialog.getByText('High')).toBeVisible()
  expect(api.answer).not.toHaveBeenCalled()
  fireEvent.click(dialog.getByRole('button', { name: 'Dismiss request' }))
  expect(api.answer).toHaveBeenCalledWith('run', 'proposal', false)
  expect(api.schedule).not.toHaveBeenCalled()
  conversation.request = { ...conversation.request, id: 'replacement' }
  await update({ kind: 'managed-request', runId: 'run' })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(review).toBeVisible()
  expect(api.conversation).toHaveBeenLastCalledWith('run', true)
})

it('opens a fresh review without approving and keeps the notice after closing it', async () => {
  const { api, conversation, update } = mount([])
  conversation.cancelled = cancelled
  await update({ kind: 'managed-request', runId: 'run' })
  expect(screen.getByRole('status')).toHaveTextContent('The agent request for Release check was cancelled.')
  const retry = screen.getByRole('button', { name: 'Request again' })
  retry.focus()
  fireEvent.click(retry)
  const review = await screen.findByRole('dialog', { name: 'Pause schedule' })
  expect(review).toHaveAccessibleDescription(/Dismiss request clears the notice\. Closing this review keeps it available\./)
  const dialog = within(review)
  expect(dialog.getByText(draft.definition.instructions)).toBeVisible()
  expect(api.requestAgain).toHaveBeenCalledExactlyOnceWith('run', cancelled.id)
  expect(api.answer).not.toHaveBeenCalled()
  fireEvent.click(dialog.getByRole('button', { name: 'Close dialog' }))
  await waitFor(() => expect(retry).toHaveFocus())
  expect(api.answer).not.toHaveBeenCalled()
  expect(screen.getByRole('region', { name: 'Agent request notice' })).toBeVisible()

  vi.mocked(api.requestAgain).mockResolvedValueOnce({ ...retried, id: 'fresh-again' })
  fireEvent.click(retry)
  const next = within(await screen.findByRole('dialog', { name: 'Pause schedule' }))
  fireEvent.click(next.getByRole('button', { name: 'Pause schedule' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(api.answer).toHaveBeenCalledExactlyOnceWith('run', 'fresh-again', true)
})

it.each(['notice', 'review'] as const)('dismisses the %s with its own request ID', async kind => {
  const { api, conversation, update } = mount([])
  conversation.cancelled = cancelled
  await update({ kind: 'managed-request', runId: 'run' })
  if (kind === 'review') fireEvent.click(screen.getByRole('button', { name: 'Request again' }))
  fireEvent.click(await screen.findByRole('button', { name: kind === 'review' ? 'Dismiss request' : 'Dismiss notice' }))
  expect(api.answer).toHaveBeenCalledExactlyOnceWith('run', kind === 'review' ? retried.id : cancelled.id, false)
  delete conversation.cancelled
  await update({ kind: 'managed-request', runId: 'run' })
  expect(screen.queryByRole('region', { name: 'Agent request notice' })).toBeNull()
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('reports stale recovery and leaves the renewed notice available for explicit dismissal', async () => {
  const { api, conversation, update } = mount([])
  conversation.cancelled = cancelled
  await update({ kind: 'managed-request', runId: 'run' })
  const retry = screen.getByRole('button', { name: 'Request again' })
  vi.mocked(api.requestAgain).mockRejectedValueOnce(new Error('This request changed.'))
  fireEvent.click(retry)
  expect(await screen.findByRole('alert')).toHaveTextContent('This request changed.')
  expect(screen.queryByRole('dialog')).toBeNull()

  fireEvent.click(retry)
  const dialog = within(await screen.findByRole('dialog', { name: 'Pause schedule' }))
  expect(dialog.queryByRole('alert')).toBeNull()
  const answer = deferred<void>()
  vi.mocked(api.answer).mockReturnValueOnce(answer.promise)
  fireEvent.click(dialog.getByRole('button', { name: 'Pause schedule' }))
  conversation.cancelled = { ...cancelled, id: 'renewed', reason: 'expired' }
  await update({ kind: 'managed-request', runId: 'run' })
  expect(screen.queryByRole('dialog')).toBeNull()
  await act(async () => answer.reject(new Error('This review expired. Choose Request again.')))
  expect(screen.getByRole('alert')).toHaveTextContent('This review expired. Choose Request again.')
  expect(screen.getByRole('status')).toHaveTextContent('Release check expired.')
  expect(api.answer).toHaveBeenCalledExactlyOnceWith('run', retried.id, true)
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss notice' }))
  expect(api.answer).toHaveBeenNthCalledWith(2, 'run', 'renewed', false)
  delete conversation.cancelled
  await update({ kind: 'managed-request', runId: 'run' })
  expect(screen.queryByRole('button', { name: 'Dismiss notice' })).toBeNull()
})

it('keeps the next live review and its dismissal separate from a stale recovered confirmation', async () => {
  const { api, conversation, update } = mount([])
  conversation.cancelled = cancelled
  await update({ kind: 'managed-request', runId: 'run' })
  fireEvent.click(screen.getByRole('button', { name: 'Request again' }))
  const recovered = within(await screen.findByRole('dialog', { name: 'Pause schedule' }))
  const answer = deferred<void>()
  vi.mocked(api.answer).mockReturnValueOnce(answer.promise)
  fireEvent.click(recovered.getByRole('button', { name: 'Pause schedule' }))
  delete conversation.cancelled
  conversation.request = { ...retried, id: 'new-live', action: 'enable' }
  await update({ kind: 'managed-request', runId: 'run' })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Dismiss notice' })).toBeNull()
  await act(async () => answer.reject(new Error('This review expired.')))
  expect(screen.getByRole('alert')).toHaveTextContent('Earlier request · This review expired.')
  expect(api.answer).toHaveBeenCalledExactlyOnceWith('run', retried.id, true)

  fireEvent.click(screen.getByRole('button', { name: 'Review request' }))
  const live = screen.getByRole('dialog', { name: 'Enable schedule' })
  expect(live).toHaveAccessibleDescription('Orbit will run this revision while the app is open, catching up only the latest missed time today.')
  expect(within(live).queryByRole('alert')).toBeNull()
  fireEvent.click(within(live).getByRole('button', { name: 'Dismiss request' }))
  expect(api.answer).toHaveBeenNthCalledWith(2, 'run', 'new-live', false)
  conversation.request = null
  await update({ kind: 'managed-request', runId: 'run' })
})

it('drops an open retry when the cancelled record changes', async () => {
  const { api, conversation, update } = mount([])
  conversation.cancelled = cancelled
  await update({ kind: 'managed-request', runId: 'run' })
  fireEvent.click(screen.getByRole('button', { name: 'Request again' }))
  expect(await screen.findByRole('dialog', { name: 'Pause schedule' })).toBeVisible()
  conversation.cancelled = { ...cancelled, id: 'other-withdrawn', name: 'Another check' }
  await update({ kind: 'managed-request', runId: 'run' })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByRole('status')).toHaveTextContent('Another check')
  expect(api.answer).not.toHaveBeenCalled()
})

it('ignores a slow retry response overtaken by a new request', async () => {
  const { api, conversation, update } = mount([])
  conversation.cancelled = cancelled
  await update({ kind: 'managed-request', runId: 'run' })
  const fresh = deferred<ManagedRequest>()
  vi.mocked(api.requestAgain).mockReturnValueOnce(fresh.promise)
  fireEvent.click(screen.getByRole('button', { name: 'Request again' }))
  conversation.request = { ...retried, id: 'unrelated', action: 'enable' }
  await update({ kind: 'managed-request', runId: 'run' })
  await act(async () => fresh.resolve(retried))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByRole('region', { name: 'Agent request notice' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Review request' }))
  expect(screen.getByRole('dialog', { name: 'Enable schedule' })).toBeVisible()
  expect(api.answer).not.toHaveBeenCalled()
})

it('keeps the notice out of side session request-only cards', async () => {
  const { api, conversation, update } = mount([], false, true)
  conversation.cancelled = cancelled
  await update({ kind: 'managed-request', runId: 'run' })
  expect(api.conversation).toHaveBeenLastCalledWith('run', true)
  expect(screen.queryByRole('region', { name: 'Agent request notice' })).toBeNull()
  conversation.request = retried
  await update({ kind: 'managed-request', runId: 'run' })
  expect(screen.getByRole('button', { name: 'Review request' })).toBeVisible()
})

it('blocks review approval if the model loses the selected effort and allows choosing the default', async () => {
  const { api, state, update } = mount()
  state.binding = { ...state.binding!, effort: 'high' }
  const dialog = await openSchedule()
  expect(dialog.getByRole('button', { name: 'Reasoning effort: High' })).toBeVisible()
  fireEvent.change(dialog.getByLabelText('Local time'), { target: { value: '10:45' } })
  fireEvent.click(dialog.getByRole('button', { name: 'Review changes' }))
  await dialog.findByRole('button', { name: 'Approve revision 3' })
  state.models = [{ ...state.models[0]!, efforts: [] }]
  await update({ kind: 'models' })
  expect(dialog.getByRole('button', { name: 'Approve revision 3' })).toBeDisabled()
  expect(dialog.getByRole('alert')).toHaveTextContent('effort is unavailable')
  expect(api.configure).not.toHaveBeenCalled()

  fireEvent.click(dialog.getByRole('button', { name: 'Back to editing' }))
  fireEvent.click(dialog.getByRole('button', { name: 'Reasoning effort: High (unavailable)' }))
  fireEvent.click(dialog.getByRole('option', { name: 'Provider default' }))
  expect(dialog.queryByRole('button', { name: /Reasoning effort/ })).toBeNull()
  fireEvent.click(dialog.getByRole('button', { name: 'Review changes' }))
  expect(await dialog.findByText('Provider default')).toBeVisible()
  fireEvent.click(dialog.getByRole('button', { name: 'Approve revision 3' }))
  await waitFor(() => expect(api.configure).toHaveBeenCalledWith(draft, 'saved', { ...config, effort: null, time: '10:45' }, project, { enable: true, timeZone: 'America/New_York' }))
})

it('requires another review if the local zone changes while enabling a schedule', async () => {
  const { api } = mount()
  const dialog = await openSchedule()
  fireEvent.change(dialog.getByLabelText('Local time'), { target: { value: '10:45' } })
  fireEvent.click(dialog.getByRole('button', { name: 'Review changes' }))
  const approve = await dialog.findByRole('button', { name: 'Approve revision 3' })
  vi.mocked(api.configure).mockRejectedValueOnce(new Error('The time zone changed. Go back and review the schedule again.'))
  vi.mocked(api.reviewFolder).mockResolvedValueOnce({ project, timeZone: 'Europe/Paris' })
  fireEvent.click(approve)
  expect(await dialog.findByRole('alert')).toHaveTextContent('time zone changed')
  expect(dialog.getByText(/America\/New_York/)).toBeVisible()
  expect(api.configure).toHaveBeenCalledTimes(1)
  fireEvent.click(dialog.getByRole('button', { name: 'Back to editing' }))
  fireEvent.click(dialog.getByRole('button', { name: 'Review changes' }))
  expect(await dialog.findByText(/Europe\/Paris/)).toBeVisible()
  expect(dialog.getByRole('button', { name: 'Approve revision 3' })).toBeEnabled()
})

it('blocks a local approval if the saved binding changes while reviewing', async () => {
  const { api, state, update } = mount()
  const dialog = await openSchedule()
  fireEvent.change(dialog.getByLabelText('Local time'), { target: { value: '10:45' } })
  fireEvent.click(dialog.getByRole('button', { name: 'Review changes' }))
  await dialog.findByRole('button', { name: 'Approve revision 3' })
  state.binding = { ...state.binding!, enabled: false, token: 'replacement' }
  await update({ kind: 'portable' })
  expect(dialog.getByRole('button', { name: 'Approve revision 3' })).toBeDisabled()
  expect(dialog.getByRole('alert')).toHaveTextContent('Run settings changed')
  expect(api.configure).not.toHaveBeenCalled()
})

it('leaves a failed run message with its agent when switching schedules', async () => {
  const other = { ...draft, id: 'other', definition: { ...draft.definition, name: 'Second agent' } }
  const { api } = mount([draft, other])
  vi.mocked(api.runNow).mockRejectedValueOnce(new Error('Session unavailable'))
  const dialog = await openSchedule('2 agents')
  fireEvent.click(dialog.getByRole('button', { name: 'Run now' }))
  expect(await dialog.findByRole('alert')).toHaveTextContent('Session unavailable')
  fireEvent.click(dialog.getByRole('button', { name: 'Managed agent: Release check' }))
  fireEvent.click(dialog.getByRole('option', { name: 'Second agent' }))
  await dialog.findByText('Active')
  expect(dialog.queryByRole('alert')).toBeNull()
})

it('keeps the edited agent selected through reordering and closes when that agent is removed', async () => {
  const other = { ...draft, id: 'other', definition: { ...draft.definition, name: 'Second agent' } }
  const { api, conversation, update } = mount([draft, other])
  const dialog = await openSchedule('2 agents')
  fireEvent.change(dialog.getByLabelText('Local time'), { target: { value: '10:45' } })
  conversation.drafts = [other, draft]
  await update({ kind: 'portable' })
  expect(dialog.getByRole('button', { name: 'Managed agent: Release check' })).toBeVisible()
  expect(dialog.getByLabelText('Local time')).toHaveValue('10:45')

  fireEvent.click(dialog.getByRole('button', { name: 'Managed agent: Release check' }))
  fireEvent.click(dialog.getByRole('option', { name: 'Second agent' }))
  expect(await dialog.findByRole('button', { name: 'Managed agent: Second agent' })).toBeVisible()
  expect(await dialog.findByLabelText('Local time')).toHaveValue('09:30')
  conversation.drafts = [draft]
  await update({ kind: 'portable' })
  expect(screen.queryByRole('dialog')).toBeNull()
  conversation.drafts = [draft, other]
  await update({ kind: 'portable' })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(api.configure).not.toHaveBeenCalled()
})

it('moves focus from schedule settings to a new request only when the focused control disappears', async () => {
  const { conversation, update } = mount()
  const edit = await screen.findByRole('button', { name: '1 agent' })
  edit.focus()
  conversation.request = { id: 'proposal', action: 'pause', draft, config, timeZone: 'America/New_York' }
  await update({ kind: 'managed-request', runId: 'run' })
  expect(screen.getByRole('button', { name: 'Review agent request' })).toHaveFocus()
})

it('keeps edits when a request arrives and returns focus to review when the editor closes', async () => {
  const { api, conversation, update } = mount()
  const edit = await screen.findByRole('button', { name: '1 agent' })
  edit.focus()
  fireEvent.click(edit)
  const dialog = within(await screen.findByRole('dialog'))
  await dialog.findByText('Active')
  fireEvent.change(dialog.getByLabelText('Local time'), { target: { value: '10:45' } })
  conversation.request = { id: 'proposal', action: 'pause', draft, config, timeZone: 'America/New_York' }
  await update({ kind: 'managed-request', runId: 'run' })
  expect(dialog.getByLabelText('Local time')).toHaveValue('10:45')
  fireEvent.click(dialog.getByRole('button', { name: 'Close dialog' }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Review agent request' })).toHaveFocus())
  expect(api.answer).not.toHaveBeenCalled()
  expect(api.configure).not.toHaveBeenCalled()
})

it('closes an expired request on the change event and restores Run now', async () => {
  const { api, conversation, update } = mount()
  conversation.request = { id: 'proposal', action: 'pause', draft, config, timeZone: 'America/New_York' }
  await update({ kind: 'managed-request', runId: 'run' })
  fireEvent.click(await screen.findByRole('button', { name: 'Review request' }))
  expect(screen.getByRole('dialog', { name: 'Pause schedule' })).toBeVisible()

  conversation.request = null
  await update({ kind: 'managed-request', runId: 'run' })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Review request' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '1 agent' }))
  expect(await screen.findByRole('button', { name: 'Run now' })).toBeEnabled()
  expect(api.answer).not.toHaveBeenCalled()
})

it('reviews selected days and shows delivery evidence in the schedule editor', async () => {
  const { api, state } = mount()
  state.history = [{
    id: 'history', at: Date.parse('2026-12-19T14:30:00Z'), trigger: 'manual',
    outcome: 'handed_off', runId: 'parent', sessionLink: null,
  }]
  const dialog = await openSchedule()
  expect(dialog.getByText('Manual · Handed off')).toBeVisible()
  fireEvent.click(dialog.getByRole('button', { name: /Repeat:/ }))
  fireEvent.click(await screen.findByRole('option', { name: 'Specific days' }))
  expect(dialog.getByRole('button', { name: 'Review changes' })).toBeDisabled()
  fireEvent.click(dialog.getByRole('button', { name: 'Sun' }))
  fireEvent.click(dialog.getByRole('button', { name: 'Thu' }))
  fireEvent.click(dialog.getByRole('button', { name: 'Review changes' }))
  expect(await dialog.findByText(/Sun, Thu at/)).toBeVisible()
  expect(api.configure).not.toHaveBeenCalled()
  fireEvent.click(dialog.getByRole('button', { name: 'Approve revision 3' }))
  await waitFor(() => expect(api.configure).toHaveBeenCalledWith(draft, 'saved', { ...config, effort: null, cadence: 'custom', days: [0, 4] }, project, { enable: true, timeZone: 'America/New_York' }))
})

it('shows a legacy handoff in the composer without implying completion or trigger', async () => {
  const { state, api } = mount()
  state.lastAt = Date.parse('2026-12-19T14:30:00Z')
  state.lastAttempt = 'sent'
  fireEvent.click(await screen.findByRole('button', { name: '1 agent' }))
  const last = within(await screen.findByRole('region', { name: 'Last attempt' }))
  expect(last.getByText(/Sent to session/)).toBeVisible()
  expect(last.queryByText(/completed|manual|scheduled/i)).toBeNull()
  expect(api.state).toHaveBeenLastCalledWith({ id: draft.id, revision: draft.revision }, 'run')
})

it('makes the two schedules and the single replacement click explicit', async () => {
  const { api, conversation, update } = mount()
  const old = { ...draft, id: 'old', definition: { ...draft.definition, name: 'Former check' } }
  conversation.request = { id: 'swap', action: 'configure', draft, config, enable: true, timeZone: 'UTC',
    replace: { draft: old, config: { ...config, time: '08:00' } } }
  await update({ kind: 'managed-request', runId: 'run' })
  expect(await screen.findByText('Needs you')).toBeVisible()
  expect(screen.getByText(/Replace schedule ·/)).toHaveTextContent('Replace schedule · Release check')
  expect(screen.queryByRole('button', { name: '1 agent' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Review request' }))
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByText(/approves the instructions and settings for Release check/)).toBeVisible()
  const enable = within(dialog.getByText('Enable').parentElement!)
  expect(enable.getByText(draft.definition.name)).toBeVisible()
  expect(enable.getByText(scheduleLabel(config))).toBeVisible()
  const pause = within(dialog.getByText('Pause').parentElement!)
  expect(pause.getByText('Former check')).toBeVisible()
  expect(pause.getByText(scheduleLabel({ ...config, time: '08:00' }))).toBeVisible()
  expect(dialog.getByText(/UTC/)).toBeVisible()
  expect(dialog.getByText('Summarize release notes.')).toBeVisible()
  expect(dialog.getByText('Full instructions · Revision 3')).toBeVisible()
  expect(api.answer).not.toHaveBeenCalled()
  fireEvent.click(dialog.getByRole('button', { name: 'Replace schedule' }))
  expect(api.answer).toHaveBeenCalledExactlyOnceWith('run', 'swap', true)
})

it('keeps both plans on demand and the incoming settings visible before dismissing a replacement', async () => {
  const { api, conversation, update } = mount()
  const plan = asStructured(draft.definition)
  plan.plan.objective = 'Track important changes.'
  plan.plan.steps = ['Compare the release dates.']
  const old = { ...draft, id: 'old', definition: { ...draft.definition, name: 'Old check', instructions: 'Collect tags.' } }
  conversation.request = {
    id: 'swap', action: 'enable', draft: { ...draft, definition: plan }, timeZone: 'America/New_York',
    config: { ...config, effort: 'high', slackCheck: { channelId: 'C0123456789', match: 'Release requests' } },
    replace: { draft: old, config: { ...config, model: 'old-model' } },
  }
  await update({ kind: 'managed-request', runId: 'run' })
  fireEvent.click(await screen.findByRole('button', { name: 'Review request' }))
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.queryByText(/approves the instructions/)).toBeNull()
  expect(dialog.getAllByText(/Weekdays at/)).toHaveLength(2)
  expect(dialog.getByText(/America\/New_York/)).toBeVisible()
  for (const text of ['Track important changes.', 'Release requests', config.folder, 'High', 'Auto']) {
    expect(dialog.getByText(text)).toBeVisible()
  }
  expect(dialog.getByText(/C0123456789/)).toBeVisible()
  expect(dialog.queryByText('Compare the release dates.')).toBeNull()
  expect(dialog.queryByText('Collect tags.')).toBeNull()
  fireEvent.click(dialog.getByText('Full plan · Revision 3'))
  expect(await dialog.findByText('Compare the release dates.')).toBeVisible()
  fireEvent.click(dialog.getByText('Compiled prompt'))
  expect(dialog.getByLabelText('Compiled prompt text').textContent).toBe(compilePlan(plan))
  fireEvent.click(dialog.getByText('Old check · Plan and settings'))
  expect(await dialog.findByText('Collect tags.')).toBeVisible()
  expect(dialog.getByText(/old-model/)).toBeVisible()
  expect(api.answer).not.toHaveBeenCalled()
  expect(api.state).not.toHaveBeenCalled()
  fireEvent.click(dialog.getByRole('button', { name: 'Dismiss request' }))
  expect(api.answer).toHaveBeenCalledExactlyOnceWith('run', 'swap', false)
})

it('shows proposed instructions and continued scheduling before accepting a revision', async () => {
  const { api, conversation, update } = mount()
  conversation.request = { id: 'edit', action: 'revise', draft, config, timeZone: 'UTC', enable: true,
    proposed: { ...draft, revision: 4, definition: { ...draft.definition, instructions: 'Compare release dates.' } } }
  await update({ kind: 'managed-request', runId: 'run' })
  fireEvent.click(await screen.findByRole('button', { name: 'Review request' }))
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByText('Compare release dates.')).toBeVisible()
  expect(dialog.getByText(/schedule will stay active/)).toBeVisible()
  expect(api.answer).not.toHaveBeenCalled()
})

it('says which workflows follow a revision and lists only the connections it removes', async () => {
  const { api, conversation, update } = mount()
  conversation.request = { id: 'edit', action: 'revise', draft, config, timeZone: 'UTC', workflows: ['Morning review'],
    disconnected: [{ subscriptionId: 'loose', id: 'digest', topic: 'agent.output.ready', action: 'agent.run',
      source: draft.id, sourceName: 'Release check', targetName: 'Digest' }],
    proposed: { ...draft, revision: 4, definition: { ...draft.definition, instructions: 'Compare release dates.' } } }
  await update({ kind: 'managed-request', runId: 'run' })
  fireEvent.click(await screen.findByRole('button', { name: 'Review request' }))
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByText('The workflow Morning review keeps its connections and will use the new revision.')).toBeVisible()
  expect(dialog.getByText(/These connections will be removed/)).toBeVisible()
  expect(dialog.getByText(/Release check → Digest/)).toBeVisible()
  expect(api.answer).not.toHaveBeenCalled()
})

it('reviews structured section changes and the compiled prompt before approving', async () => {
  const plan = asStructured({ schemaVersion: 2, name: 'Release check', instructions: '' })
  plan.plan = { ...plan.plan, objective: 'Summarize releases.', sources: ['Release notes'],
    examples: [{ input: 'The tag is missing.', expected: 'Flag the missing tag.' }] }
  const next: StructuredPlan = { ...plan, plan: { ...plan.plan, objective: 'Report delayed releases.', sources: [], output: 'A short report.' } }
  const saved = { ...draft, definition: plan }
  const { api, conversation, update } = mount([saved])
  conversation.request = { id: 'structured', action: 'revise', draft: saved, config: null, timeZone: 'UTC',
    proposed: { ...saved, revision: 4, definition: next } }
  await update({ kind: 'managed-request', runId: 'run' })
  fireEvent.click(await screen.findByRole('button', { name: 'Review request' }))
  const review = within(screen.getByRole('dialog', { name: 'Revise plan' }))
  expect(review.getByRole('heading', { name: 'Plan · Revision 4' })).toBeVisible()
  const objective = within(review.getByRole('region', { name: 'Objective' }))
  expect(objective.getByText('Before')).toBeVisible()
  expect(objective.getByText('Summarize releases.')).toBeVisible()
  expect(objective.getByText('After')).toBeVisible()
  expect(objective.getByText('Report delayed releases.')).toBeVisible()
  const sources = within(review.getByRole('region', { name: 'Sources' }))
  expect(sources.getByText('Removed')).toBeVisible()
  expect(sources.getByText('Release notes')).toBeVisible()
  expect(within(review.getByRole('region', { name: 'Output' })).getByText('Added')).toBeVisible()
  const examples = within(review.getByRole('region', { name: 'Examples' }))
  expect(examples.getByText('The tag is missing.')).toBeVisible()
  expect(examples.getByText('Flag the missing tag.')).toBeVisible()
  expect(review.queryByRole('textbox')).toBeNull()
  fireEvent.click(review.getByText('Compiled prompt'))
  expect(review.getByLabelText('Compiled prompt text').textContent).toBe(compilePlan(next))
  expect(api.answer).not.toHaveBeenCalled()
  fireEvent.click(review.getByRole('button', { name: 'Revise plan' }))
  expect(api.answer).toHaveBeenCalledExactlyOnceWith('run', 'structured', true)
})

it('navigates the proposed plan and filters unchanged sections without answering or rereading', async () => {
  const definition = asStructured({ schemaVersion: 2, name: 'Release check', instructions: '' })
  definition.plan = { ...definition.plan, objective: 'Check releases.', sources: ['Notes'], steps: ['Read the tags.'] }
  const saved = { ...draft, definition }
  const proposed = { ...saved, revision: 4, definition: { ...definition, plan: {
    ...definition.plan, sources: [], steps: ['Read the release dates.'], output: 'List the dates.',
  } } }
  const { api, conversation, update } = mount([saved])
  const slackCheck = { channelId: 'C0123456789', match: 'Review requests' }
  conversation.request = { id: 'revision', action: 'revise', draft: saved, proposed, timeZone: 'UTC', enable: true,
    config: { ...config, time: null, cadence: 'cron', cron: '*/30 * * * *', slackCheck } }
  await update({ kind: 'managed-request', runId: 'run' })
  fireEvent.click(await screen.findByRole('button', { name: 'Review request' }))
  const review = within(screen.getByRole('dialog', { name: 'Revise plan' }))
  const reads = vi.mocked(api.conversation).mock.calls.length
  expect(review.getByText(/schedule will stay active/)).toBeVisible()
  expect(review.getByText(slackCheck.channelId)).toBeVisible()
  expect(review.getByText(slackCheck.match)).toBeVisible()
  expect(review.getByText(config.folder)).toBeVisible()
  fireEvent.click(review.getByText(/Run settings ·/))
  expect(review.getByText(config.folder)).not.toBeVisible()
  fireEvent.click(review.getByText(/Run settings ·/))
  expect(review.getByText(config.folder)).toBeVisible()
  expect(review.getByText('Auto')).toBeVisible()
  const menu = review.getByRole('combobox', { name: 'Jump to section' })
  expect(within(menu).getByRole('option', { name: 'Objective · Unchanged' })).toBeInTheDocument()
  fireEvent.keyDown(review.getByRole('radio', { name: 'All sections' }), { key: 'ArrowRight' })
  expect(review.getByRole('radio', { name: 'Changes only (3)' })).toBeChecked()
  expect(review.queryByRole('region', { name: 'Objective' })).toBeNull()
  expect(within(menu).queryByRole('option', { name: /Objective/ })).toBeNull()
  for (const label of ['Sources · Removed', 'Steps · Changed', 'Output · Added']) {
    const option = within(menu).getByRole('option', { name: label }) as HTMLOptionElement
    fireEvent.change(menu, { target: { value: option.value } })
    expect(review.getByRole('heading', { name: label.split(' · ')[0] })).toHaveFocus()
  }
  fireEvent.change(menu, { target: { value: 'prompt' } })
  expect(review.getByText('Compiled prompt')).toHaveFocus()
  const prompt = review.getByLabelText('Compiled prompt text')
  expect(prompt).toBeVisible()
  expect(prompt.textContent).toBe(compilePlan(proposed.definition))
  fireEvent.change(menu, { target: { value: 'top' } })
  expect(review.getByLabelText('Plan comparison')).toHaveFocus()
  fireEvent.click(review.getByRole('radio', { name: 'All sections' }))
  expect(review.getByRole('region', { name: 'Objective' })).toBeVisible()
  expect(api.conversation).toHaveBeenCalledTimes(reads)
  expect(api.answer).not.toHaveBeenCalled()
})

it('identifies both projects and the session change before approving a move from a different project', async () => {
  const { api, conversation, update } = mount([])
  conversation.request = { id: 'move', action: 'configure', draft, config, enable: true, timeZone: 'UTC', moveFrom: '/original/project' }
  await update({ kind: 'managed-request', runId: 'run' })
  fireEvent.click(await screen.findByRole('button', { name: 'Review request' }))
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByText('/original/project')).toBeVisible()
  expect(dialog.getByText(config.folder)).toBeVisible()
  expect(dialog.getByText(/next run starts a new session/)).toBeVisible()
  expect(api.answer).not.toHaveBeenCalled()
})

it('reviews the exact expression, human cadence and local zone before approving cron', async () => {
  const { api } = mount()
  const dialog = await openSchedule()
  fireEvent.click(dialog.getByRole('button', { name: /Repeat:/ }))
  fireEvent.click(await screen.findByRole('option', { name: 'Advanced' }))
  expect(dialog.getByRole('button', { name: 'Review changes' })).toBeDisabled()
  const cron = '*/15 * * * *'
  fireEvent.change(dialog.getByLabelText('Cron expression'), { target: { value: cron } })
  fireEvent.click(dialog.getByRole('button', { name: 'Review changes' }))
  expect(await dialog.findByText('Every 15 minutes · ' + cron)).toBeVisible()
  expect(dialog.getByText(/America\/New_York/)).toBeVisible()
  expect(api.configure).not.toHaveBeenCalled()
  fireEvent.click(dialog.getByRole('button', { name: 'Approve revision 3' }))
  await waitFor(() => expect(api.configure).toHaveBeenCalledWith(
    draft, 'saved', { ...config, time: null, effort: null, cadence: 'cron', cron }, project, { enable: true, timeZone: 'America/New_York' },
  ))
})

it('reviews a half-hour Slack check before saving the schedule', async () => {
  const { api } = mount()
  const dialog = await openSchedule()
  fireEvent.click(dialog.getByRole('button', { name: /Repeat:/ }))
  fireEvent.click(await screen.findByRole('option', { name: 'Every 30 minutes' }))
  fireEvent.click(dialog.getByRole('button', { name: 'Days: Weekdays' }))
  fireEvent.click(await screen.findByRole('option', { name: 'Every day' }))
  fireEvent.click(dialog.getByRole('button', { name: 'Add Slack check' }))
  expect(dialog.getByRole('button', { name: 'Review changes' })).toBeDisabled()
  const slackCheck = { channelId: 'C0123456789', match: 'Review requests' }
  fireEvent.change(dialog.getByLabelText('Public Slack channel ID'), { target: { value: slackCheck.channelId } })
  fireEvent.change(dialog.getByLabelText('When should the agent run?'), { target: { value: slackCheck.match } })
  fireEvent.click(dialog.getByRole('button', { name: 'Review changes' }))
  expect(await dialog.findByText(slackCheck.match, { selector: 'dd' })).toBeVisible()
  expect(api.configure).not.toHaveBeenCalled()
  fireEvent.click(dialog.getByRole('button', { name: 'Approve revision 3' }))
  await waitFor(() => expect(api.configure).toHaveBeenCalledWith(
    draft, 'saved', { ...config, time: null, effort: null, cadence: 'cron', cron: '*/30 * * * *', slackCheck }, project, { enable: true, timeZone: 'America/New_York' },
  ))
})

it('tracks only the active composer editor and discards a hidden revision reply', async () => {
  const { api, state, update } = mount([draft], true)
  state.runId = 'linked'
  const dialog = await openSchedule()
  const firstWatch = vi.mocked(api.state).mock.calls[0]?.[2]
  expect(firstWatch).toBeTruthy()
  for (let i = 0; i < 8; i++) await update({ kind: 'sessions', runIds: ['elsewhere'] },
    { kind: 'outside', outsideIds: ['elsewhere'] }, { kind: 'managed', agentId: 'different' })
  expect(api.state).toHaveBeenCalledTimes(1)

  const slow = deferred<ManagedState>()
  vi.mocked(api.state).mockReturnValueOnce(slow.promise)
  await update({ kind: 'managed-editor', watch: firstWatch! })
  expect(api.state).toHaveBeenCalledTimes(2)
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  try {
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(api.stopState).toHaveBeenCalledExactlyOnceWith(firstWatch)
    await update({ kind: 'managed', agentId: draft.id }, { kind: 'models' })
    expect(api.state).toHaveBeenCalledTimes(2)
    state.canRun = false
    state.busy = true
    state.status = 'Working in side sessions'
    hidden.mockReturnValue(false)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    const nextWatch = vi.mocked(api.state).mock.calls.at(-1)?.[2]
    expect(nextWatch).not.toBe(firstWatch)
    expect(api.state).toHaveBeenCalledTimes(3)
    await act(async () => slow.resolve({ ...state, busy: false, canRun: true, status: null }))
    expect(dialog.getByRole('button', { name: 'Run now' })).toBeDisabled()
    await update({ kind: 'managed-editor', watch: firstWatch! })
    expect(api.state).toHaveBeenCalledTimes(3)
    fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }))
    expect(api.stopState).toHaveBeenLastCalledWith(nextWatch)
  } finally { hidden.mockRestore() }
})

it('shows the proposed data flow and schedule impact before a subscription can be approved', async () => {
  const { api, conversation, update } = mount()
  conversation.request = {
    id: 'connection', action: 'configure', config, draft, timeZone: 'UTC',
    event: { source: 'source', topic: 'agent.output.ready', sourceLabel: 'Research · claude', action: 'agent.run',
      existingId: null, enabled: true, pauseSchedule: true },
  }
  await update({ kind: 'managed-request', runId: 'run' })
  fireEvent.click(await screen.findByRole('button', { name: 'Review request' }))
  const dialog = within(await screen.findByRole('dialog', { name: 'Approve subscription' }))
  expect(dialog.getByText(/Research · claude → Release check · codex/)).toBeVisible()
  expect(dialog.getByText(/Pause this agent’s schedule/)).toBeVisible()
  expect(api.answer).not.toHaveBeenCalled()
  fireEvent.click(dialog.getByRole('button', { name: 'Approve subscription' }))
  await waitFor(() => expect(api.answer).toHaveBeenCalledWith('run', 'connection', true))
})

it('says what a workflow decision sends to the agent’s provider before the connection can be approved', async () => {
  const { api, conversation, update } = mount()
  conversation.request = {
    id: 'decision', action: 'configure', config, draft, timeZone: 'UTC',
    event: { source: 'workflow:field-guide:approve', topic: 'workflow.decision.recorded', sourceLabel: 'Field guide · Approved',
      action: 'agent.run', existingId: null, enabled: true, pauseSchedule: false },
  }
  await update({ kind: 'managed-request', runId: 'run' })
  fireEvent.click(await screen.findByRole('button', { name: 'Review request' }))
  const dialog = within(await screen.findByRole('dialog', { name: 'Approve subscription' }))
  expect(dialog.getByText(/Field guide · Approved → Release check/)).toBeVisible()
  expect(dialog.getByText('Send the decision, its note and the reviewer’s brief to this agent’s provider and start a run. The schedule stays unchanged.')).toBeVisible()
  expect(dialog.queryByText(/event type and source ID only/)).toBeNull()
  expect(api.answer).not.toHaveBeenCalled()
})

it('shows the report sources, delivery deadline and fallback before the user grants access', async () => {
  const { api, conversation, update } = mount()
  conversation.request = {
    id: 'group', action: 'configure', config, draft, timeZone: 'UTC',
    event: { source: 'first', topic: 'agent.output.ready', sourceLabel: 'Research + Analysis', action: 'agent.run',
      reports: { sources: ['first', 'second'], days: [1, 2], timeZone: 'America/New_York', deadline: '08:00' },
      existingId: null, enabled: true, pauseSchedule: false },
  }
  await update({ kind: 'managed-request', runId: 'run' })
  fireEvent.click(await screen.findByRole('button', { name: 'Review request' }))
  const dialog = within(await screen.findByRole('dialog', { name: 'Approve subscription' }))
  expect(dialog.getByText(/Research \+ Analysis → Release check/)).toBeVisible()
  expect(dialog.getByText(/Mon, Tue before 08:00 \(America\/New_York\)/)).toBeVisible()
  expect(dialog.getByText(/save a local notice/)).toBeVisible()
  expect(api.answer).not.toHaveBeenCalled()
})

it('sets a monthly date and time from the conversation, warning about short months', async () => {
  const { api } = mount()
  const dialog = await openSchedule()
  fireEvent.click(dialog.getByRole('button', { name: /Repeat:/ }))
  fireEvent.click(await screen.findByRole('option', { name: 'Monthly' }))
  fireEvent.click(dialog.getByRole('button', { name: /Day of month:/ }))
  fireEvent.click(await screen.findByRole('option', { name: '31' }))
  expect(dialog.getByText(/Months without this date/)).toBeVisible()
  fireEvent.change(dialog.getByLabelText('Local time'), { target: { value: '' } })
  expect(dialog.getByRole('button', { name: 'Review changes' })).toBeDisabled()
  fireEvent.change(dialog.getByLabelText('Local time'), { target: { value: '08:05' } })
  fireEvent.click(dialog.getByRole('button', { name: 'Review changes' }))
  expect(await dialog.findByText(/Monthly on day 31 at/)).toBeVisible()
  expect(dialog.queryByText(/5 8 31/)).toBeNull()
  fireEvent.click(dialog.getByRole('button', { name: 'Approve revision 3' }))
  await waitFor(() => expect(api.configure).toHaveBeenCalledWith(
    draft, 'saved', { ...config, time: null, effort: null, cadence: 'cron', cron: '5 8 31 * *' },
    project, { enable: true, timeZone: 'America/New_York' },
  ))
})
