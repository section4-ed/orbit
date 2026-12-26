import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { StrictMode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { TaskCleanup } from '../../src/renderer/foryou/TaskCleanup'
import type { CleanupReview, CleanupStatus, TaskCleanupApi } from '../../src/shared/taskCleanup'
import { deferred } from '../deferred'

const REVIEW: CleanupReview = {
  token: 'review-token',
  items: [
    { id: 'agent-1', text: 'Draft a checklist', kind: 'agent', dueOn: null },
    { id: 'yours-1', text: 'Send meeting notes', kind: 'yours', dueOn: '2026-12-30' },
    { id: 'check-1', text: 'Verify release copy', kind: 'check', dueOn: null },
  ],
}
const OFFER = { state: 'offer', count: 3 } as const
const UNDO = { state: 'undo', count: 2, batchId: 'batch-one' } as const

function setup(status: CleanupStatus = OFFER, review = REVIEW) {
  const api = {
    review: vi.fn<TaskCleanupApi['review']>(async () => review),
    dismiss: vi.fn<TaskCleanupApi['dismiss']>(async () => {}),
    keep: vi.fn<TaskCleanupApi['keep']>(async () => {}),
    undo: vi.fn<TaskCleanupApi['undo']>(async () => {}),
    finish: vi.fn<TaskCleanupApi['finish']>(async () => {}),
  }
  const view = (current: CleanupStatus) => <StrictMode><TaskCleanup api={api} status={current} /></StrictMode>
  const { rerender } = render(view(status))
  return { api, setStatus: (next: CleanupStatus) => rerender(view(next)) }
}

const button = (name: string | RegExp) => screen.getByRole('button', { name })
const keepTask = (text: string) => screen.getByRole('checkbox', { name: `Keep ${text}` })
const openReview = () => fireEvent.click(button('Review'))
const escape = () => fireEvent.keyDown(document, { key: 'Escape' })

describe('TaskCleanup', () => {
  it('shows the offer count, reads on Review alone, and groups the current candidates', async () => {
    const { api } = setup({ state: 'offer', count: 5 })
    expect(screen.getByText(/5 older tasks to review/)).toBeVisible()
    expect(api.review).not.toHaveBeenCalled()
    openReview()

    const modal = screen.getByRole('dialog', { name: 'Review older tasks' })
    expect(modal).toHaveAccessibleDescription(/connected ChatGPT dot.*automatically before this upgrade.*automation continues/)
    expect(button('Cancel')).toHaveFocus()
    expect(button('Dismiss 0')).toBeDisabled()
    expect(await within(modal).findAllByRole('list')).toHaveLength(3)
    expect(within(screen.getByRole('list', { name: 'Yours' })).getByText('Dec 30, 2026')).toBeVisible()
    expect(within(screen.getByRole('list', { name: 'Checks' })).getByText('Verify release copy')).toBeVisible()
    expect(within(screen.getByRole('list', { name: 'Agent backlog' })).getByText('Draft a checklist')).toBeVisible()
    expect(button('Dismiss 3')).toHaveAttribute('type', 'button')
    expect(button('Cancel')).toHaveFocus()
    expect(api.review).toHaveBeenCalledTimes(1)
    expect(api.dismiss).not.toHaveBeenCalled()
    expect(api.keep).not.toHaveBeenCalled()

    escape()
    expect(screen.queryByRole('dialog')).toBeNull()
    await waitFor(() => expect(button('Review')).toHaveFocus())
    expect(api.dismiss).not.toHaveBeenCalled()
    expect(api.keep).not.toHaveBeenCalled()
  })

  it('keeps a selection across bounded pages and dismisses only the remaining IDs', async () => {
    const items: CleanupReview['items'] = Array.from({ length: 60 }, (_, i) => ({
      id: `task-${i}`, text: `Older task ${i}`, kind: i < 30 ? 'yours' : 'check', dueOn: null,
    }))
    const { api } = setup({ state: 'offer', count: items.length }, { token: 'many-tasks', items })
    openReview()
    expect(await screen.findAllByRole('checkbox')).toHaveLength(25)
    expect(screen.getByRole('status')).toHaveTextContent('1–25 of 60 tasks')
    fireEvent.click(keepTask('Older task 0'))
    fireEvent.click(button('Next'))
    expect(screen.getByRole('status')).toHaveTextContent('26–50 of 60 tasks')
    fireEvent.click(keepTask('Older task 35'))
    fireEvent.click(button('Next'))
    expect(screen.getAllByRole('checkbox')).toHaveLength(10)
    expect(button('Next')).toBeDisabled()
    fireEvent.click(button('Previous'))
    fireEvent.click(button('Previous'))
    expect(keepTask('Older task 0')).toBeChecked()

    fireEvent.click(button('Dismiss 58'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.dismiss).toHaveBeenCalledExactlyOnceWith('many-tasks', items.filter((_, index) => index !== 0 && index !== 35).map(({ id }) => id))
    expect(api.review).toHaveBeenCalledTimes(1)
    expect(api.keep).not.toHaveBeenCalled()
  })

  it('retains off-page Keep choices on reload and drops only IDs no longer eligible', async () => {
    const items: CleanupReview['items'] = Array.from({ length: 30 }, (_, i) => ({
      id: String(i), text: `Task ${i}`, kind: 'yours', dueOn: null,
    }))
    const { api, setStatus } = setup({ state: 'offer', count: items.length }, { token: 'before', items })
    openReview()
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Keep Task 0' }))
    fireEvent.click(button('Next'))
    fireEvent.click(keepTask('Task 29'))
    setStatus({ state: 'offer', count: 29 })
    api.review.mockResolvedValueOnce({ token: 'after', items: items.slice(1) })
    fireEvent.click(button('Reload tasks'))
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss 28' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.dismiss).toHaveBeenCalledExactlyOnceWith('after', items.slice(1, 29).map(item => item.id))
  })

  it('permanently skips from the offer without a review or a duplicate write', async () => {
    const { api } = setup()
    const saving = deferred()
    api.keep.mockReturnValueOnce(saving.promise)
    act(() => {
      fireEvent.click(button('Keep all'))
      fireEvent.click(button('Keep all'))
    })
    expect(button('Review')).toBeDisabled()
    expect(api.keep).toHaveBeenCalledTimes(1)
    await act(() => saving.resolve())
    expect(screen.queryByRole('region', { name: 'Tasks cleanup' })).toBeNull()
    expect(api.review).not.toHaveBeenCalled()
    expect(api.dismiss).not.toHaveBeenCalled()
  })

  it('supports Keep all in the dialog and preserves selections when it fails', async () => {
    const { api } = setup()
    api.keep.mockRejectedValueOnce(new Error('Could not save choice'))
    openReview()
    for (const task of await screen.findAllByRole('checkbox')) fireEvent.click(task)
    expect(button('Dismiss 0')).toBeDisabled()
    fireEvent.click(button('Keep all'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save choice')
    for (const task of screen.getAllByRole('checkbox')) expect(task).toBeChecked()
    fireEvent.click(button('Keep all'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.keep).toHaveBeenCalledTimes(2)
    expect(api.dismiss).not.toHaveBeenCalled()
  })

  it('lets Cancel leave a read behind and ignores its result after reopening', async () => {
    const { api } = setup()
    const old = deferred<CleanupReview>()
    api.review.mockReturnValueOnce(old.promise)
    openReview()
    expect(screen.getByRole('status')).toHaveTextContent('Loading tasks')
    fireEvent.click(button('Cancel'))
    expect(screen.queryByRole('dialog')).toBeNull()
    openReview()
    await screen.findByRole('checkbox', { name: 'Keep Draft a checklist' })
    await act(() => old.resolve({ token: 'old-token', items: [] }))
    expect(button('Dismiss 3')).toBeEnabled()
    expect(api.review).toHaveBeenCalledTimes(2)
    expect(api.keep).not.toHaveBeenCalled()
    expect(api.dismiss).not.toHaveBeenCalled()
  })

  it('retries a failed read on click and handles an empty result', async () => {
    const { api } = setup(OFFER, { token: 'empty', items: [] })
    api.review.mockRejectedValueOnce(new Error('Could not read older tasks'))
    openReview()
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not read older tasks')
    expect(button('Dismiss 0')).toBeDisabled()
    expect(api.review).toHaveBeenCalledTimes(1)
    fireEvent.click(button('Reload tasks'))
    expect(await screen.findByText('There are no older tasks to dismiss.')).toHaveAttribute('role', 'status')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(button('Dismiss 0')).toBeDisabled()
  })

  it('requires an explicit fresh review when the offer changes', async () => {
    const { api, setStatus } = setup()
    openReview()
    await screen.findByRole('checkbox', { name: 'Keep Draft a checklist' })
    setStatus({ state: 'offer', count: 1 })
    expect(screen.getByRole('status')).toHaveTextContent('The cleanup offer changed')
    expect(button('Dismiss 0')).toBeDisabled()
    expect(api.review).toHaveBeenCalledTimes(1)
    api.review.mockResolvedValueOnce({ token: 'current', items: REVIEW.items.slice(0, 1) })
    fireEvent.click(button('Reload tasks'))
    await screen.findByRole('button', { name: 'Dismiss 1' })
    fireEvent.click(button('Dismiss 1'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.dismiss).toHaveBeenCalledExactlyOnceWith('current', ['agent-1'])
  })

  it('serializes dismissal and requires a new token after a rejected write', async () => {
    const { api } = setup()
    const saving = deferred()
    api.dismiss.mockReturnValueOnce(saving.promise)
    openReview()
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss 3' }))
    escape()
    expect(screen.getByRole('dialog')).toBeVisible()
    expect(button('Cancel')).toBeDisabled()
    expect(button('Keep all')).toBeDisabled()
    expect(api.dismiss).toHaveBeenCalledTimes(1)
    await act(() => saving.reject(new Error('Review expired')))
    expect(screen.getByRole('alert')).toHaveTextContent('Review expired')
    expect(button('Dismiss 0')).toBeDisabled()
    expect(api.review).toHaveBeenCalledTimes(1)
    api.review.mockResolvedValueOnce({ ...REVIEW, token: 'fresh-review' })
    fireEvent.click(button('Reload tasks'))
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Keep Verify release copy' }))
    fireEvent.click(button('Dismiss 2'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.dismiss).toHaveBeenLastCalledWith('fresh-review', ['yours-1', 'agent-1'])
  })

  it('offers Undo for the batch and allows retry after an error', async () => {
    const { api } = setup(UNDO)
    api.undo.mockRejectedValueOnce(new Error('Could not restore tasks'))
    expect(screen.getByRole('status')).toHaveTextContent('Dismissed 2 tasks.')
    expect(api.undo).not.toHaveBeenCalled()
    fireEvent.click(button('Undo'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not restore tasks')
    fireEvent.click(button('Undo'))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull())
    expect(api.undo.mock.calls).toEqual([['batch-one'], ['batch-one']])
    expect(api.finish).not.toHaveBeenCalled()
    expect(api.review).not.toHaveBeenCalled()
  })

  it('closes through finish and keeps a replacement batch independent of an older write', async () => {
    const { api, setStatus } = setup(UNDO)
    const finishing = deferred()
    api.finish.mockReturnValueOnce(finishing.promise)
    fireEvent.click(button(/^Close cleanup notice/))
    expect(button('Undo')).toBeDisabled()
    fireEvent.click(button('Undo'))
    expect(api.undo).not.toHaveBeenCalled()
    expect(api.finish).toHaveBeenCalledExactlyOnceWith('batch-one')

    setStatus({ state: 'undo', count: 1, batchId: 'batch-two' })
    await act(() => finishing.resolve())
    expect(screen.getByRole('status')).toHaveTextContent('Dismissed 1 task.')
    fireEvent.click(button(/^Close cleanup notice/))
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
    expect(api.finish).toHaveBeenLastCalledWith('batch-two')
  })
})
