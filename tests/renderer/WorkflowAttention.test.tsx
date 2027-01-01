import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { Covered } from '../../src/renderer/state/covered'
import { ThreadView } from '../../src/renderer/thread/ThreadView'
import type { ManagedBridge } from '../../src/shared/agentBridge'
import type { Workflow, WorkflowBridge } from '../../src/shared/managedWorkflows'
import type { ChangeEvent } from '../../src/shared/types'
import { deferred } from '../deferred'
import { run } from './helpers'

const workflow: Workflow = {
  id: 'field-guide', name: 'Field guide', folder: '/sample', agents: [], ready: true,
  runs: [{ id: 'collection', at: 1, steps: [], state: 'review' }],
}

function setup() {
  const bridge = createFixtureBridge({ runs: [
    run({ id: 'reviewer', provider: 'codex', nativeRef: 'reviewer-native' }),
    run({ id: 'other', provider: 'codex', nativeRef: 'other-native' }),
  ] })
  const listeners = new Set<(event: ChangeEvent) => void>()
  bridge.onChange = (listener) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  const emit = (event: ChangeEvent) => listeners.forEach(listener => listener(event))
  let pending: Workflow[] = [workflow]
  const api = {
    picker: vi.fn<WorkflowBridge['picker']>(),
    earlier: vi.fn<WorkflowBridge['earlier']>(),
    project: vi.fn<WorkflowBridge['project']>(),
    pending: vi.fn(async (_runId: string) => pending),
    decide: vi.fn<WorkflowBridge['decide']>(async () => { pending = [] }),
    addResult: vi.fn<WorkflowBridge['addResult']>(),
    notNow: vi.fn<WorkflowBridge['notNow']>(async () => { pending = [] }),
    list: vi.fn(async () => ({ workflows: [], agents: [], projects: [] })),
    save: vi.fn(async () => {}),
    run: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
  }
  const managed: Pick<ManagedBridge, 'workflows' | 'conversation'> = {
    workflows: api, conversation: async () => ({ drafts: [], request: null }),
  }
  bridge.portable = { managed } as NonNullable<typeof bridge.portable>
  const reply = vi.spyOn(bridge.sessions, 'reply')
  const view = (workflowDecision?: true, covered = false, id = 'reviewer') => (
    <Covered.Provider value={covered}>
      <ThreadView key={id} bridge={bridge} sessionRef={{ type: 'run', id }} onShow={() => {}} workflowDecision={workflowDecision} />
    </Covered.Provider>
  )
  return { api, emit, view, reply }
}

it('loads only a flagged session and records an accessible decision independently of the composer', async () => {
  const { api, view, reply, emit } = setup()
  const app = render(view())
  await act(async () => emit({ kind: 'sessions', runIds: ['reviewer'] }))
  expect(api.pending).not.toHaveBeenCalled()

  app.rerender(view(true))
  const region = await screen.findByRole('region', { name: 'Field guide decision' })
  expect(api.pending).toHaveBeenCalledExactlyOnceWith('reviewer')
  const composer = screen.getByRole('combobox', { name: 'Message' })
  fireEvent.change(composer, { target: { value: 'Keep this reply draft' } })
  fireEvent.change(within(region).getByRole('textbox', { name: 'Decision note' }), { target: { value: 'Wait for the illustrations' } })
  expect(within(region).getAllByRole('button').map(button => button.textContent)).toEqual(['Approve', 'Decline', 'Not now'])
  fireEvent.click(within(region).getByRole('button', { name: 'Decline' }))
  await act(async () => {})

  expect(api.decide).toHaveBeenCalledExactlyOnceWith('field-guide', 'collection', 'Decline', 'Wait for the illustrations')
  expect(api.notNow).not.toHaveBeenCalled()
  expect(api.pending.mock.calls).toEqual([['reviewer'], ['reviewer']])
  expect(api.list).not.toHaveBeenCalled()
  expect(reply).not.toHaveBeenCalled()
  expect(composer).toHaveValue('Keep this reply draft')
  expect(screen.queryByRole('region', { name: 'Workflow decisions' })).toBeNull()
})

it('sets a run aside with Not now without recording a decision and clears it from the session', async () => {
  const { api, view } = setup()
  render(view(true))
  const region = await screen.findByRole('region', { name: 'Field guide decision' })
  fireEvent.change(within(region).getByRole('textbox', { name: 'Decision note' }), { target: { value: 'Unsent draft' } })
  fireEvent.click(within(region).getByRole('button', { name: 'Not now' }))
  await act(async () => {})

  expect(api.notNow).toHaveBeenCalledExactlyOnceWith('field-guide', 'collection')
  expect(api.decide).not.toHaveBeenCalled()
  expect(api.pending.mock.calls).toEqual([['reviewer'], ['reviewer']])
  expect(screen.queryByRole('region', { name: 'Field guide decision' })).toBeNull()
})

it('coalesces targeted changes, skips hidden and covered reads, and catches up once on return', async () => {
  const state = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  onTestFinished(() => { state.mockRestore(); hidden.mockRestore() })
  const { api, emit, view } = setup()
  const changed = () => emit({ kind: 'sessions', runIds: ['reviewer'] })
  const app = render(view(true))
  await act(async () => { changed(); changed() })
  expect(api.pending).not.toHaveBeenCalled()

  state.mockReturnValue('visible')
  hidden.mockReturnValue(false)
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(api.pending).toHaveBeenCalledExactlyOnceWith('reviewer')
  await act(async () => {
    emit({ kind: 'sessions', runIds: ['other'] })
    emit({ kind: 'sessions' })
  })
  expect(api.pending).toHaveBeenCalledTimes(1)

  await act(async () => { changed(); changed() })
  expect(api.pending).toHaveBeenCalledTimes(2)
  app.rerender(view(true, true))
  await act(async () => { changed(); changed() })
  expect(api.pending).toHaveBeenCalledTimes(2)
  await act(async () => app.rerender(view(true)))
  expect(api.pending.mock.calls).toEqual([['reviewer'], ['reviewer'], ['reviewer']])
})

it('discards results after the flagged run is replaced or its flag clears', async () => {
  const { api, view, emit } = setup()
  const first = deferred<Workflow[]>()
  const second = deferred<Workflow[]>()
  api.pending.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  const app = render(view(true))
  await act(async () => {})
  await act(async () => app.rerender(view(true, false, 'other')))
  await act(async () => first.resolve([workflow]))
  expect(screen.queryByRole('region', { name: 'Workflow decisions' })).toBeNull()

  await act(async () => app.rerender(view(undefined, false, 'other')))
  await act(async () => {
    second.resolve([workflow])
    emit({ kind: 'sessions', runIds: ['other'] })
  })
  expect(screen.queryByRole('region', { name: 'Workflow decisions' })).toBeNull()
  expect(api.pending.mock.calls).toEqual([['reviewer'], ['other']])
})
