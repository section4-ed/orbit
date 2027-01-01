import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { ManagedRunControls } from '../../src/renderer/agents/ManagedRunControls'
import { scheduleEdit, timingForm } from '../../src/renderer/agents/ManagedScheduleFields'
import { nextCronFire } from '../../src/shared/standing'
import { resolveCapability } from '../../src/shared/capabilities'
import type { ChangeEvent, OrbitBridge } from '../../src/shared/types'
import type { AgentTriggers, ManagedBridge, ManagedState } from '../../src/shared/managedRuns'
import { deferred } from '../deferred'

vi.mock('../../src/shared/capabilities', async (importOriginal) => {
  const catalog = await importOriginal<typeof import('../../src/shared/capabilities')>()
  return { ...catalog, resolveCapability: vi.fn(catalog.resolveCapability) }
})

beforeEach(() => { vi.mocked(resolveCapability).mockClear() })

function setup(instructions: string, binding: ManagedState['binding'] = null, overrides: Partial<ManagedBridge> = {}) {
  const state: ManagedState = {
    binding,
    models: [
      { provider: 'codex', id: 'fixture-model', label: 'Fixture Model', efforts: [] },
      { provider: 'gemini', id: 'sample-model', label: 'Sample Model', efforts: [] },
    ],
    nextAt: null, timeZone: 'UTC', runId: null, busy: false, canRun: false, status: null, lastAt: null,
    history: [], lastAttempt: null, error: null,
  }
  const api: ManagedBridge = {
    conversation: vi.fn(), requestAgain: vi.fn(), answer: vi.fn(), state: vi.fn(async () => state), chooseFolder: vi.fn(),
    reviewFolder: vi.fn(), configure: vi.fn(), schedule: vi.fn(), investigate: vi.fn(), runNow: vi.fn(), resetSession: vi.fn(),
    ...overrides,
  }
  const listeners = new Set<(event: ChangeEvent) => void>()
  const onChange = vi.fn<OrbitBridge['onChange']>(listener => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  })
  const props = { api, id: 'agent', revision: 2, instructions, changed: false, onChange }
  const rendered = render(<ManagedRunControls {...props} />)
  return {
    api, state, onChange,
    emit: (event: ChangeEvent) => { for (const listener of listeners) listener(event) },
    rerender: (next: string) => rendered.rerender(<ManagedRunControls {...props} instructions={next} />),
  }
}

const autoDoneName = 'Automatically mark successful runs as done'
const configured: NonNullable<ManagedState['binding']> = {
  provider: 'codex', model: 'fixture-model', folder: '/fixture/project', time: '09:00',
  approved: true, enabled: true, revision: 2, token: 'saved',
}

it('saves auto-done directly and reflects the binding after a managed change', async () => {
  const saving = deferred()
  const setAutoDone = vi.fn().mockReturnValueOnce(saving.promise).mockResolvedValueOnce(undefined)
  const { api, state, onChange } = setup('Check the build.', configured, { setAutoDone })
  const toggle = await screen.findByRole('switch', { name: autoDoneName, checked: false })
  expect(toggle).toHaveAccessibleDescription(/Previous work on Home.*Recent runs/)

  fireEvent.click(toggle)
  expect(setAutoDone).toHaveBeenNthCalledWith(1, { id: 'agent', revision: 2 }, 'saved', true)
  expect(toggle).toBeDisabled()
  expect(toggle).not.toBeChecked()

  await act(async () => saving.resolve())
  expect(toggle).not.toBeChecked()
  vi.mocked(api.state).mockResolvedValueOnce({ ...state, binding: { ...configured, autoDone: true, token: 'updated' } })
  const [emit] = onChange.mock.calls.at(-1)!
  const reads = vi.mocked(api.state).mock.calls.length
  await act(async () => emit({ kind: 'managed-preference', agentId: 'other' }))
  expect(api.state).toHaveBeenCalledTimes(reads)
  await act(async () => emit({ kind: 'managed-preference', agentId: 'agent' }))
  expect(api.state).toHaveBeenCalledTimes(reads + 1)
  expect(screen.getByRole('switch', { name: autoDoneName, checked: true })).toBe(toggle)

  await act(async () => { fireEvent.click(toggle) })
  expect(setAutoDone).toHaveBeenNthCalledWith(2, { id: 'agent', revision: 2 }, 'updated', false)
  expect(api.schedule).not.toHaveBeenCalled()
  expect(api.reviewFolder).not.toHaveBeenCalled()
  expect(api.configure).not.toHaveBeenCalled()
  expect(screen.getByRole('switch', { name: 'Pause schedule', checked: true })).toBeEnabled()
  expect(screen.getByRole('status')).toHaveTextContent('Approved · Revision 2')
})

it('shows a save error and retains the saved switch state', async () => {
  const setAutoDone = vi.fn().mockRejectedValue(new Error('The saved settings changed.'))
  setup('Check the build.', { ...configured, autoDone: true }, { setAutoDone })
  const toggle = await screen.findByRole('switch', { name: autoDoneName, checked: true })
  fireEvent.click(toggle)
  expect(await screen.findByRole('alert')).toHaveTextContent('The saved settings changed.')
  expect(toggle).toBeChecked()
  expect(toggle).toBeEnabled()
})

it.each([
  { condition: 'the bridge does not support it', binding: configured, overrides: {}, button: 'Edit run settings' },
  { condition: 'the agent is unconfigured', binding: null, overrides: { setAutoDone: vi.fn() }, button: 'Choose project folder' },
])('hides auto-done when $condition', async ({ binding, overrides, button }) => {
  setup('Check the build.', binding, overrides)
  await screen.findByRole('button', { name: button })
  expect(screen.queryByRole('switch', { name: autoDoneName })).not.toBeInTheDocument()
})

const targetRef = { id: 'agent', revision: 2 }
const buildRef = { id: 'build', revision: 3 }
const notesRef = { id: 'notes', revision: 4 }
const triggers: AgentTriggers = {
  sources: [
    { ...buildRef, name: 'Build check', enabled: false },
    { ...notesRef, name: 'Collect notes', enabled: false },
  ],
  history: [
    { source: buildRef.id, state: 'pending', reason: null },
    { source: 'Archived source', state: 'claimed', reason: null },
    { source: notesRef.id, state: 'failed', reason: 'The project moved.' },
  ],
}

async function openTriggers() {
  fireEvent.click(await screen.findByRole('button', { name: 'Manage triggers', expanded: false }))
  return within(screen.getByRole('region', { name: 'Agent triggers' }))
}

it('allows a retained trigger to be switched off when the folder needs approval again', async () => {
  const eventTriggers = vi.fn(async () => ({ sources: [{ ...buildRef, name: 'Build check', enabled: true }], history: [] }))
  const setEventTrigger = vi.fn()
  setup('Assemble a report.', { ...configured, approved: false, triggerCount: 1 }, { eventTriggers, setEventTrigger })
  const panel = await openTriggers()
  fireEvent.click(await panel.findByRole('switch', { name: 'Build check', checked: true }))
  expect(setEventTrigger).toHaveBeenCalledWith(targetRef, 'saved', buildRef, false)
  await waitFor(() => expect(eventTriggers).toHaveBeenCalledTimes(2))
})

it('opts in to multiple sources and removes one independently of Schedule', async () => {
  const saving = deferred()
  let snapshot = triggers
  const eventTriggers = vi.fn(async () => snapshot)
  const setEventTrigger = vi.fn<NonNullable<ManagedBridge['setEventTrigger']>>(async (_target, token, source, enabled) => {
    if (token === 'saved') await saving.promise
    snapshot = { ...snapshot, sources: snapshot.sources.map(row => row.id === source.id ? { ...row, enabled } : row) }
    state.binding = { ...configured, enabled: false, token: token + '-updated' }
  })
  const { api, state } = setup('Assemble a report.', { ...configured, enabled: false }, { eventTriggers, setEventTrigger })
  const panel = await openTriggers()
  expect(panel.getByRole('button', { name: 'Hide triggers', expanded: true })).toBeVisible()
  const build = await panel.findByRole('switch', { name: 'Build check', checked: false })
  expect(build).toHaveAccessibleDescription(/successful final answer ending with “Run complete\.” on its own line.*shares the answer.*independently of Schedule/)
  const history = within(panel.getByRole('list', { name: 'Trigger history' }))
  expect(history.getByText('Build check · Pending')).toBeVisible()
  expect(history.getByText('Archived source · Claimed')).toBeVisible()
  expect(history.getByText('Collect notes · Failed · The project moved.')).toBeVisible()
  expect(setEventTrigger).not.toHaveBeenCalled()

  fireEvent.click(build)
  expect(setEventTrigger).toHaveBeenNthCalledWith(1, targetRef, 'saved', buildRef, true)
  expect(build).not.toBeChecked()
  expect(build).toBeDisabled()
  expect(panel.getByRole('switch', { name: 'Collect notes' })).toBeDisabled()
  await act(async () => saving.resolve())
  expect(build).toBeChecked()
  expect(build).toBeEnabled()

  await act(async () => { fireEvent.click(panel.getByRole('switch', { name: 'Collect notes' })) })
  expect(setEventTrigger).toHaveBeenNthCalledWith(2, targetRef, 'saved-updated', notesRef, true)
  expect(panel.getAllByRole('switch', { checked: true })).toHaveLength(2)

  await act(async () => { fireEvent.click(build) })
  expect(setEventTrigger).toHaveBeenNthCalledWith(3, targetRef, 'saved-updated-updated', buildRef, false)
  expect(build).not.toBeChecked()
  expect(panel.getByRole('switch', { name: 'Collect notes', checked: true })).toBeEnabled()
  expect(screen.getByRole('switch', { name: 'Enable schedule', checked: false })).toBeEnabled()
  expect(api.schedule).not.toHaveBeenCalled()
  expect(api.configure).not.toHaveBeenCalled()
  expect(api.runNow).not.toHaveBeenCalled()
})

it('only reads triggers on opening and relevant changes, and ignores older results', async () => {
  const first = deferred<AgentTriggers>()
  const eventTriggers = vi.fn<NonNullable<ManagedBridge['eventTriggers']>>()
    .mockReturnValueOnce(first.promise).mockResolvedValue(triggers)
  const { emit } = setup('Assemble a report.', configured, { eventTriggers, setEventTrigger: vi.fn() })
  await screen.findByRole('button', { name: 'Manage triggers' })
  await act(async () => emit({ kind: 'managed', agentId: targetRef.id }))
  expect(eventTriggers).not.toHaveBeenCalled()

  const panel = await openTriggers()
  expect(panel.getByRole('status')).toHaveTextContent('Loading triggers')
  expect(eventTriggers).toHaveBeenCalledExactlyOnceWith(targetRef)
  await act(async () => {
    emit({ kind: 'managed', agentId: targetRef.id })
    emit({ kind: 'managed', agentId: 'unrelated', triggers: true })
    emit({ kind: 'managed' })
    emit({ kind: 'portable', configuredId: 'unrelated' })
  })
  expect(eventTriggers).toHaveBeenCalledTimes(1)
  await act(async () => emit({ kind: 'managed', agentId: targetRef.id, triggers: true }))
  expect(eventTriggers).toHaveBeenCalledTimes(2)
  expect(panel.getByRole('switch', { name: 'Build check' })).toBeVisible()
  await act(async () => first.resolve({ sources: [], history: [] }))
  expect(panel.getByRole('switch', { name: 'Build check' })).toBeVisible()

  const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  try {
    await act(async () => {
      emit({ kind: 'portable', savedId: buildRef.id })
      emit({ kind: 'managed-preference', agentId: targetRef.id })
    })
    expect(eventTriggers).toHaveBeenCalledTimes(2)
    visibility.mockReturnValue(false)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(eventTriggers).toHaveBeenCalledTimes(3)
  } finally {
    visibility.mockRestore()
  }

  fireEvent.click(panel.getByRole('button', { name: 'Hide triggers' }))
  expect(panel.queryByRole('switch')).toBeNull()
  await act(async () => emit({ kind: 'managed', agentId: targetRef.id }))
  expect(eventTriggers).toHaveBeenCalledTimes(3)
  await openTriggers()
  expect(eventTriggers).toHaveBeenCalledTimes(4)
  expect(eventTriggers.mock.calls).toEqual(Array.from({ length: 4 }, () => [targetRef]))
})

it('recovers from a read failure and refreshes both revisions and the token after a stale write', async () => {
  const revised = { ...buildRef, revision: 5 }
  const updated = { ...triggers, sources: [{ ...revised, name: 'Build check', enabled: false }] }
  const eventTriggers = vi.fn<NonNullable<ManagedBridge['eventTriggers']>>()
    .mockRejectedValueOnce(new Error('Could not read triggers.'))
    .mockResolvedValueOnce(triggers).mockResolvedValue(updated)
  const setEventTrigger = vi.fn().mockRejectedValueOnce(new Error('Run settings changed. Review them again.')).mockResolvedValue(undefined)
  const { state } = setup('Assemble a report.', configured, { eventTriggers, setEventTrigger })
  const panel = await openTriggers()
  expect(await panel.findByRole('alert')).toHaveTextContent('Could not read triggers.')
  expect(panel.queryByRole('switch')).toBeNull()
  fireEvent.click(panel.getByRole('button', { name: 'Retry' }))
  const source = await panel.findByRole('switch', { name: 'Build check', checked: false })

  state.binding = { ...configured, token: 'updated' }
  fireEvent.click(source)
  expect(await screen.findByRole('alert')).toHaveTextContent('Run settings changed.')
  expect(source).not.toBeChecked()
  expect(source).toBeEnabled()
  expect(panel.queryByRole('switch', { name: 'Collect notes' })).toBeNull()
  await act(async () => { fireEvent.click(source) })
  expect(setEventTrigger.mock.calls).toEqual([
    [targetRef, 'saved', buildRef, true],
    [targetRef, 'updated', revised, true],
  ])
})

it('defers the refresh from a save that finishes while the window is hidden', async () => {
  const saving = deferred()
  const updated = { ...triggers, sources: [{ ...buildRef, name: 'Build check', enabled: true }] }
  const eventTriggers = vi.fn<NonNullable<ManagedBridge['eventTriggers']>>()
    .mockResolvedValueOnce(triggers).mockResolvedValue(updated)
  const { emit } = setup('Assemble a report.', configured, { eventTriggers, setEventTrigger: () => saving.promise })
  const panel = await openTriggers()
  const build = await panel.findByRole('switch', { name: 'Build check', checked: false })
  fireEvent.click(build)

  const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  try {
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      emit({ kind: 'managed-preference', agentId: targetRef.id })
      saving.resolve()
    })
    expect(eventTriggers).toHaveBeenCalledTimes(1)
    visibility.mockReturnValue(false)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(eventTriggers).toHaveBeenCalledTimes(2)
    expect(build).toBeChecked()
  } finally {
    visibility.mockRestore()
  }
})

it.each([
  { label: 'unapproved targets', binding: { ...configured, approved: false }, setEventTrigger: vi.fn() },
  { label: 'an older binding revision', binding: { ...configured, revision: 1 }, setEventTrigger: vi.fn() },
  { label: 'a bridge without a write method', binding: configured, setEventTrigger: undefined },
])('hides triggers for $label', async ({ binding, setEventTrigger }) => {
  const eventTriggers = vi.fn()
  setup('Assemble a report.', binding, { eventTriggers, setEventTrigger })
  await screen.findByRole('button', { name: 'Edit run settings' })
  expect(screen.queryByRole('region', { name: 'Agent triggers' })).toBeNull()
  expect(eventTriggers).not.toHaveBeenCalled()
})

it('labels event-triggered attempts in recent runs and run activity', async () => {
  const { state } = setup('Assemble a report.', configured)
  state.history.push({
    id: 'event-1', at: Date.UTC(2026, 11, 27), trigger: 'event', outcome: 'completed', runId: null, sessionLink: null,
  })
  fireEvent.click(await screen.findByRole('button', { name: /Agent trigger · Parent turn completed/ }))
  const details = within(screen.getByRole('region', { name: 'Run details' }))
  expect(details.getByText(/Agent trigger ·/)).toBeVisible()
})

it('skips managed state reads for behavior preferences and still refreshes the available models', async () => {
  const { api, onChange } = setup('Check the build.')
  await waitFor(() => expect(api.state).toHaveBeenCalledTimes(1))
  const [emit] = onChange.mock.calls.at(-1)!
  await act(async () => {
    for (const key of ['notices.finished', 'tickets.completion', 'delegation', 'housekeeping.suggestedReplies']) {
      emit({ kind: 'settings', key })
    }
  })
  expect(api.state).toHaveBeenCalledTimes(1)
  await act(async () => emit({ kind: 'settings', key: 'agent.default' }))
  expect(api.state).toHaveBeenCalledTimes(2)
})

const requirements = () => within(screen.getByRole('region', { name: 'Capability requirements' }))

it('uses the current instructions and selected model to distinguish setup, unverified access and unsupported Chrome', async () => {
  const instructions = 'Use Chrome and Google Drive for weekly checks. Compare with previous reports.'
  const { api, rerender } = setup(instructions)
  await screen.findByRole('region', { name: 'Capability requirements' })
  expect(requirements().getByText(/Choose a time or repeat interval/)).toBeVisible()
  expect(requirements().getByText(/A new conversation may have no previous report/)).toBeVisible()
  expect(requirements().getAllByText(/Choose an available model/)).toHaveLength(2)
  const choose = (name: string) => {
    fireEvent.click(screen.getByRole('button', { name: /^Provider and model:/ }))
    fireEvent.click(screen.getByRole('option', { name }))
  }
  choose('ChatGPT · Fixture Model')
  expect(requirements().getByText(/Access unverified. Enable Chrome in Providers/)).toBeVisible()
  expect(requirements().getByText(/Access unverified. Verify the selected account/)).toBeVisible()
  choose('Gemini · Sample Model')
  expect(requirements().getByText(/This provider does not support this Orbit feature/)).toBeVisible()
  rerender('Summarize the report we receive every weekday. Run this only when I click Run now.')
  expect(requirements().getByText(/Optional for manual runs/)).toBeVisible()
  rerender('Summarize the weekly report whenever I run this manually.')
  expect(screen.queryByRole('region', { name: 'Capability requirements' })).toBeNull()
  for (const prompt of ['Review linked work.', 'Review linked work in Linear.']) {
    rerender(prompt)
    expect(requirements().getByText('Browse linked work in Linear')).toBeVisible()
    expect(requirements().getByText(/Review and enable Linear for Orbit/)).toBeVisible()
  }
  rerender('Summarize the local notes.')
  expect(screen.queryByRole('region', { name: 'Capability requirements' })).toBeNull()
  expect(api.state).toHaveBeenCalledTimes(1)
  expect(api.configure).not.toHaveBeenCalled()
  expect(api.schedule).not.toHaveBeenCalled()
  expect(api.runNow).not.toHaveBeenCalled()
})

it('uses the saved schedule and Slack screening without claiming either ran', async () => {
  const { api } = setup('Summarize the matching messages.', {
    provider: 'codex', model: 'fixture-model', folder: '/fixture/project', time: '09:00',
    slackCheck: { channelId: 'C00000000', match: 'digest' }, approved: true, enabled: true, revision: 2, token: 'saved',
  })
  await screen.findByRole('region', { name: 'Capability requirements' })
  expect(requirements().getByText(/Delivery unverified/)).toBeVisible()
  expect(requirements().getByText(/Slack screening requires an authorized Codex connection/)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Edit schedule' }))
  fireEvent.change(screen.getByLabelText('Schedule time'), { target: { value: '' } })
  expect(requirements().getByText(/Complete the schedule settings/)).toBeVisible()
  expect(requirements().getByText(/complete the Slack screening fields/)).toBeVisible()
  expect(api.state).toHaveBeenCalledTimes(1)
  expect(api.configure).not.toHaveBeenCalled()
  expect(api.schedule).not.toHaveBeenCalled()
})

it('does no repeat requirements work for unchanged or hidden inputs', async () => {
  const { api, rerender } = setup('Use Chrome.', {
    provider: 'codex', model: 'fixture-model', folder: '/fixture/project', time: null,
    approved: true, enabled: false, revision: 2, token: 'saved',
  })
  await screen.findByRole('region', { name: 'Capability requirements' })
  expect(resolveCapability).toHaveBeenCalledTimes(1)
  rerender('Use Chrome.')
  expect(resolveCapability).toHaveBeenCalledTimes(1)

  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  try {
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    rerender('Use the browser.')
    expect(resolveCapability).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('region', { name: 'Capability requirements' })).toBeNull()
    visibility.mockReturnValue('visible')
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(requirements().getByText(/Verify browser tools/)).toBeVisible()
    expect(resolveCapability).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(api.state).toHaveBeenCalledTimes(1))
  } finally {
    visibility.mockRestore()
  }
})

it('keeps grouped sources out of individual toggles and offers one group revocation', async () => {
  const group: AgentTriggers = {
    ...triggers, sources: triggers.sources.map(source => ({ ...source, grouped: true })),
    additional: [{ id: 'window', topic: 'agent.output.ready', action: 'agent.run', source: buildRef.id,
      reports: { sources: [buildRef.id, notesRef.id], days: [1, 2], timeZone: 'UTC', deadline: '08:00' } }],
  }
  const setEventTrigger = vi.fn()
  setup('Assemble a report.', configured, { eventTriggers: async () => group, setEventTrigger })
  const panel = await openTriggers()
  expect(await panel.findByRole('switch', { name: /Build check/ })).toBeDisabled()
  expect(panel.getByText(/Wait for Build check \+ Collect notes.*08:00/)).toBeVisible()
  fireEvent.click(panel.getByRole('button', { name: 'Revoke group' }))
  expect(setEventTrigger).toHaveBeenCalledWith(targetRef, 'saved', { id: 'subscription:window', revision: 0 }, false)
})

it('names a workflow decision connection by its workflow and choice and revokes it', async () => {
  const followed: AgentTriggers = { ...triggers, additional: [{
    id: 'decision', topic: 'workflow.decision.recorded', action: 'agent.run', source: 'workflow:field-guide:approve',
    sourceName: 'Field guide · Approved',
  }], history: [{
    source: 'workflow:field-guide:approve', sourceName: 'Field guide · Approved', topic: 'workflow.decision.recorded',
    state: 'claimed', reason: null,
  }] }
  const setEventTrigger = vi.fn()
  setup('Assemble a report.', configured, { eventTriggers: async () => followed, setEventTrigger })
  const panel = await openTriggers()
  expect(await panel.findByText(/^Workflow decision recorded · Field guide · Approved → Run agent/)).toBeVisible()
  expect(panel.getByText(/→ Run agent · The decision, its note and the reviewer’s brief go to this agent’s provider\./)).toBeVisible()
  const history = within(panel.getByRole('list', { name: 'Trigger history' }))
  expect(history.getByText(/^Field guide · Approved · workflow\.decision\.recorded · /)).toBeVisible()
  expect(panel.queryByText(/workflow:field-guide/)).toBeNull()
  fireEvent.click(panel.getByRole('button', { name: 'Revoke' }))
  expect(setEventTrigger).toHaveBeenCalledWith(targetRef, 'saved', { id: 'subscription:decision', revision: 0 }, false)
})

it('edits a saved hourly schedule as a weekday window without exposing cron', async () => {
  const project = { folder: configured.folder, id: 'project' }
  const { api } = setup('Summarize the queue.', { ...configured, time: null, cadence: 'cron', cron: '0 * * * *' },
    { reviewFolder: vi.fn().mockResolvedValue({ project, timeZone: 'UTC' }) })
  const edit = await screen.findByRole('button', { name: 'Edit schedule' })
  expect(edit.textContent).toBe('Every hour')
  fireEvent.click(edit)
  expect(screen.getByRole('button', { name: 'Repeat: Every hour' })).toBeEnabled()
  expect(screen.queryByText(/cron/i)).toBeNull()
  expect(screen.queryByRole('button', { name: 'Review changes' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Days: Every day' }))
  fireEvent.click(await screen.findByRole('option', { name: 'Weekdays' }))
  fireEvent.click(screen.getByLabelText('Limit to certain hours'))
  fireEvent.click(screen.getByRole('button', { name: /Until:/ }))
  fireEvent.click(await screen.findByRole('option', { name: /8:00 AM|08:00$/i }))
  expect(screen.getByRole('button', { name: 'Review changes' })).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: /Until:/ }))
  fireEvent.click(await screen.findByRole('option', { name: /5:00 PM|17:00$/i }))
  fireEvent.click(screen.getByRole('button', { name: 'Review changes' }))
  expect(await screen.findByText(/Every hour from .* until .* · Weekdays UTC/)).toBeVisible()
  expect(api.configure).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Approve settings' }))
  await waitFor(() => expect(api.configure).toHaveBeenCalledWith(
    { id: 'agent', revision: 2 }, 'saved', expect.objectContaining({ time: null, cadence: 'cron', cron: '0 9-16 * * 1-5' }),
    project, { enable: true, timeZone: 'UTC' },
  ))
})

it('keeps selected days when switching to short intervals and requires a selection', async () => {
  setup('Check the queue.', { ...configured, cadence: 'custom', days: [1] })
  fireEvent.click(await screen.findByRole('button', { name: 'Edit schedule' }))
  fireEvent.click(screen.getByRole('button', { name: /Repeat:/ }))
  fireEvent.click(await screen.findByRole('option', { name: 'Every 15 minutes' }))
  expect(screen.getByRole('button', { name: 'Days: Specific days' })).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Mon', pressed: true }))
  expect(screen.getByRole('button', { name: 'Review changes' })).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: 'Fri' }))
  expect(screen.getByRole('button', { name: 'Review changes' })).toBeEnabled()
})

it.each([
  ['0 * * * *', { cadence: '0', on: 'daily', hours: null }],
  ['*/10 9-16 * * MON-FRI', { cadence: '*/10', on: 'weekdays', hours: { start: 9, end: 17 } }],
  ['*/5 23-23 * * 1,3,7', { cadence: '*/5', on: 'custom', days: [0, 1, 3], hours: { start: 23, end: 24 } }],
  ['5 8 31 * *', { cadence: 'monthly', monthDay: '31', time: '08:05' }],
  ['30 11 * * MON-FRI', { cadence: 'weekdays', time: '11:30' }],
  ['0 8,16 * * MON-FRI', { cadence: 'cron' }],
  ['0 9 1 * MON', { cadence: 'cron' }],
])('opens %s without rewriting the saved schedule', (cron, fields) => {
  const saved = { ...configured, time: null, cadence: 'cron' as const, cron, enabled: false }
  const form = timingForm(saved)
  expect(form).toMatchObject(fields)
  expect(scheduleEdit(form, saved, 2)).toMatchObject({
    dirty: false, invalid: false, timing: { time: null, cadence: 'cron', cron },
  })
})

it('stops before the end hour and resumes on the next selected day', () => {
  const form = timingForm({ time: null, cadence: 'cron', cron: '*/15 * * * *' })
  const { timing } = scheduleEdit({ ...form, hours: { start: 9, end: 17 }, on: 'custom', days: [1, 5] }, null, 2)
  expect(timing.cron).toBe('*/15 9-16 * * 1,5')
  expect(nextCronFire(timing.cron!, new Date(2026, 0, 2, 16, 45))).toEqual(new Date(2026, 0, 5, 9))
})

it('keeps a paused weekday expression when the same days are selected individually', async () => {
  const saved = { ...configured, time: null, cadence: 'cron' as const, cron: '0 9 * * MON-FRI', enabled: false }
  const { api } = setup('Summarize the queue.', saved, {
    reviewFolder: vi.fn().mockResolvedValue({ project: { folder: saved.folder }, timeZone: 'UTC' }),
  })
  const form = { ...timingForm(saved), cadence: 'custom' as const, days: [1, 2, 3, 4, 5] }
  const edit = scheduleEdit(form, saved, 2)
  expect(edit.timing).toEqual({ time: null, cadence: 'cron', cron: saved.cron })
  expect((await edit.review(api, saved.folder)).enable).toBe(false)
  const changed = scheduleEdit({ ...form, days: [1, 3, 5] }, saved, 2)
  expect(changed.timing).toEqual({ time: '09:00', cadence: 'custom', days: [1, 3, 5] })
  expect((await changed.review(api, saved.folder)).enable).toBe(true)
})
