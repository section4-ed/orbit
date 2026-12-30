import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { sentPrompts } from '../../src/renderer/composer/promptHistory'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { ProjectControls } from '../../src/renderer/thread/ProjectControls'
import type { OutsideApproval } from '../../src/shared/outsideApproval'
import type { SessionThread } from '../../src/shared/thread'
import type { PendingRequest } from '../../src/shared/types'
import { deferred } from '../deferred'
import { outsideRow, run } from './helpers'

const first = run({ id: 'cedar', provider: 'codex', nativeRef: 'cedar-native', title: 'Cedar inventory', status: 'running' })
const second = run({ id: 'willow', provider: 'codex', nativeRef: 'willow-native', title: 'Willow inventory' })
const previewStopTurn = 'cedar-turn'
const firstRow = outsideRow({ id: first.id, kind: 'run', provider: first.provider })
const secondRow = outsideRow({ id: second.id, kind: 'run', provider: second.provider })
const approval: PendingRequest = {
  id: 'request-cedar', providerRequestId: 'provider-cedar', runId: first.id, state: 'open', kind: 'approval',
  prompt: { method: 'item/commandExecution/requestApproval', params: { command: 'ls fixtures' } },
}

async function fixture() {
  const bridge = createFixtureBridge({ runs: [first, second] })
  const data: SessionThread = { ...await bridge.sessions.thread({ type: 'run', id: first.id }), previewStopTurn }
  const other = await bridge.sessions.thread({ type: 'run', id: second.id })
  const thread = vi.spyOn(bridge.sessions, 'thread').mockResolvedValue(data)
  const reply = vi.spyOn(bridge.sessions, 'reply').mockResolvedValue(data.ref)
  const interrupt = vi.spyOn(bridge.runs, 'interrupt').mockResolvedValue(undefined)
  const answer = vi.spyOn(bridge.pending, 'answer').mockResolvedValue({ ok: true })
  const outsideAnswer = vi.spyOn(bridge.approvals, 'answer').mockResolvedValue({ ok: true })
  const refresh = vi.fn()
  const preview = (snapshot = data, row = firstRow) => (
    <ProjectControls bridge={bridge} data={snapshot} row={row} refresh={refresh} />
  )
  return { bridge, data, other, thread, reply, interrupt, answer, outsideAnswer, refresh, preview }
}

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const write = (text: string) => fireEvent.change(screen.getByRole('combobox'), { target: { value: text } })
const replyText = () => (screen.getByRole('combobox') as HTMLTextAreaElement).value

describe('Project preview session controls', () => {
  it('dispatches one decision when Allow and Deny are clicked together', async () => {
    const { data, answer, thread, refresh, preview } = await fixture()
    const pending = { ...data, pending: [approval] }
    const fresh = deferred<SessionThread>()
    thread.mockReturnValueOnce(fresh.promise)
    render(preview(pending))
    expect(screen.getByText('Cedar inventory · ChatGPT')).toBeInTheDocument()
    act(() => {
      click('Allow once')
      click('Deny')
    })
    await act(async () => fresh.resolve(pending))
    expect(thread).toHaveBeenCalledExactlyOnceWith(data.ref, { preview: true })
    expect(answer).toHaveBeenCalledExactlyOnceWith(approval.id, { kind: 'approval', decision: 'accept' })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it.each(['resolved', 'moved', 'replaced', 'read-only'])('rejects a %s approval without dispatch', async change => {
    const { data, other, answer, thread, preview } = await fixture()
    const pending = { ...data, pending: [approval] }
    const next = change === 'resolved' ? { ...pending, pending: [] }
      : change === 'moved' ? other
      : change === 'replaced' ? { ...pending, pending: [{ ...approval, providerRequestId: 'different-request' }] }
      : { ...pending, blockedFolders: ['/work/invented'] }
    thread.mockResolvedValueOnce(next)
    render(preview(pending))
    click('Allow once')
    expect(await screen.findByText('The session or request changed. Review the latest preview and try again.')).toBeInTheDocument()
    expect(thread).toHaveBeenCalledExactlyOnceWith(data.ref, { preview: true })
    expect(answer).not.toHaveBeenCalled()
  })

  it('uses the existing session event to remove a settled approval from Needs You', async () => {
    const bridge = createFixtureBridge({ runs: [first], pending: [approval] })
    const ref = { type: 'run', id: first.id } as const
    const data = await bridge.sessions.thread(ref)
    const listener = vi.fn()
    const off = bridge.onChange(listener)
    try {
      render(<ProjectControls bridge={bridge} data={data} row={firstRow} refresh={() => {}} />)
      click('Allow once')
      await screen.findByText('Sent')
      expect(listener).toHaveBeenCalledWith({ kind: 'thread', key: 'run:cedar' })
      expect(listener).toHaveBeenCalledWith(expect.objectContaining({ kind: 'sessions' }))
      const fresh = await bridge.sessions.thread(ref)
      expect(fresh.pending).toEqual([])
      expect(fresh.statusKind).toBe('working')
    } finally {
      off()
    }
  })

  it('requires the full outside approval input before allowing it', async () => {
    const row = outsideRow({ id: 'birch', title: 'Birch inventory' })
    const request: OutsideApproval = {
      id: 'request-birch', provider: 'claude', sessionId: row.id, tool: 'List files',
      details: ['ls'], reason: null, cwd: null, always: null, cut: 'Input truncated', expandable: true,
      at: '2025-01-01T00:00:00.000Z', expiresAt: '2099-01-01T00:00:00.000Z',
    }
    const bridge = createFixtureBridge({ outside: [row] })
    const data = await bridge.sessions.thread({ type: 'outside', id: row.id })
    const pending = { ...data, approvals: [request] }
    const thread = vi.spyOn(bridge.sessions, 'thread').mockResolvedValue(pending)
    const full = vi.spyOn(bridge.approvals, 'full').mockResolvedValue('ls fixtures')
    const answer = vi.spyOn(bridge.approvals, 'answer').mockResolvedValue({ ok: true })
    render(<ProjectControls bridge={bridge} data={pending} row={row} refresh={() => {}} />)
    expect(screen.getByRole('button', { name: 'Allow once' })).toBeDisabled()
    click('Show full input')
    expect(await screen.findByText('ls fixtures')).toBeInTheDocument()
    click('Allow once')
    await screen.findByText('Sent')
    expect(answer).toHaveBeenCalledExactlyOnceWith(request.id, 'allow', true)
    expect(full).toHaveBeenCalledExactlyOnceWith(request.id)
    expect(thread.mock.calls).toEqual([[data.ref, { preview: true }], [data.ref, { preview: true }]])
  })

  it('preserves a failed reply and isolates text while a reply to another session is in flight', async () => {
    const { data, other, thread, reply, preview } = await fixture()
    const delivery = deferred<SessionThread['ref']>()
    reply.mockReturnValueOnce(delivery.promise)
    const view = render(preview())
    write('Continue the cedar count.')
    act(() => {
      click('Send reply')
      click('Send reply')
    })
    await waitFor(() => expect(reply).toHaveBeenCalledTimes(1))
    view.rerender(preview(other, secondRow))
    expect(replyText()).toBe('')
    write('Check the willow totals.')
    await act(async () => delivery.reject(new Error('The provider did not accept the reply.')))
    expect(replyText()).toBe('Check the willow totals.')
    view.rerender(preview())
    expect(replyText()).toBe('Continue the cedar count.')
    expect(thread).toHaveBeenCalledExactlyOnceWith(data.ref, { preview: true })
    expect(reply).toHaveBeenCalledExactlyOnceWith(
      data.ref, 'Continue the cedar count.', [], undefined, false, 'cedar-native', undefined, 'preview')
  })

  it('leaves a recorded failed reply with Orbit instead of offering a duplicate send', async () => {
    const { data, reply, preview } = await fixture()
    reply.mockResolvedValueOnce({ ...data.ref, savedForRetry: true })
    render(preview())
    write('Continue the cedar count.')
    click('Send reply')
    expect(await screen.findByText('Orbit kept the reply. Review its delivery in the conversation.')).toBeInTheDocument()
    expect(replyText()).toBe('')
    expect(screen.getByRole('button', { name: 'Send reply' })).toBeDisabled()
    expect(reply).toHaveBeenCalledTimes(1)
  })

  it('clears a successful preview reply without adding it to shared prompt history', async () => {
    const { data, thread, reply, preview } = await fixture()
    const history = sentPrompts()
    render(preview())
    write('Finish the cedar count.')
    click('Send reply')
    await waitFor(() => expect(replyText()).toBe(''))
    expect(thread).toHaveBeenCalledExactlyOnceWith(data.ref, { preview: true })
    expect(reply).toHaveBeenCalledExactlyOnceWith(
      data.ref, 'Finish the cedar count.', [], undefined, false, 'cedar-native', undefined, 'preview')
    expect(sentPrompts()).toEqual(history)
  })

  it('cancels a reply still in preflight when the preview changes', async () => {
    const { data, other, thread, reply, preview } = await fixture()
    const fresh = deferred<SessionThread>()
    thread.mockReturnValueOnce(fresh.promise)
    const view = render(preview())
    write('Continue the cedar count.')
    click('Send reply')
    await waitFor(() => expect(thread).toHaveBeenCalledExactlyOnceWith(data.ref, { preview: true }))
    view.rerender(preview(other, secondRow))
    await act(async () => fresh.resolve(data))
    expect(reply).not.toHaveBeenCalled()
    expect(replyText()).toBe('')
    view.rerender(preview())
    expect(replyText()).toBe('Continue the cedar count.')
  })

  it('keeps a short reply from answering an unseen start proposal', async () => {
    const { bridge, thread, reply, preview } = await fixture()
    const proposals = vi.spyOn(bridge.runs, 'proposals').mockResolvedValue([{
      id: 'proposal-cedar', provider: 'codex', model: 'Example model', folder: '/work/invented', task: 'Count the seedlings',
    }])
    render(preview())
    write('Yes')
    click('Send reply')
    expect(await screen.findByText('Review the proposed start in the conversation before sending this reply.')).toBeInTheDocument()
    expect(replyText()).toBe('Yes')
    expect(proposals).toHaveBeenCalledExactlyOnceWith(first.id)
    expect(thread).not.toHaveBeenCalled()
    expect(reply).not.toHaveBeenCalled()
  })

  it('requires stop confirmation and rechecks the target before dispatch', async () => {
    const { data, thread, interrupt, preview } = await fixture()
    render(preview())
    click('Stop session')
    expect(screen.getByText('Stop work in Cedar inventory?')).toBeInTheDocument()
    click('Cancel')
    expect(thread).not.toHaveBeenCalled()
    click('Stop session')
    click('Confirm stop')
    await waitFor(() => expect(interrupt).toHaveBeenCalledExactlyOnceWith(first.id, {
      nativeRef: first.nativeRef, turnId: previewStopTurn,
    }))
    expect(thread).toHaveBeenCalledExactlyOnceWith(data.ref, { preview: true })
  })

  it('writes nothing when reply or stop eligibility is lost after the click', async () => {
    const { data, thread, reply, interrupt, preview } = await fixture()
    thread.mockResolvedValue({ ...data, reply: { mode: 'blocked', message: 'Read-only session' } })
    render(preview())
    write('Continue the cedar count.')
    click('Send reply')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send reply' })).toBeEnabled())
    expect(replyText()).toBe('Continue the cedar count.')
    click('Stop session')
    click('Confirm stop')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Stop session' })).toBeEnabled())
    expect(thread.mock.calls).toEqual([[data.ref, { preview: true }], [data.ref, { preview: true }]])
    expect(reply).not.toHaveBeenCalled()
    expect(interrupt).not.toHaveBeenCalled()
  })

  it('offers no stop without a turn token or native session ID', async () => {
    const { data, thread, interrupt, preview } = await fixture()
    const view = render(preview({ ...data, previewStopTurn: undefined }))
    expect(screen.queryByRole('button', { name: 'Stop session' })).not.toBeInTheDocument()
    view.rerender(preview({ ...data, run: { ...first, nativeRef: null } }))
    expect(screen.queryByRole('button', { name: 'Stop session' })).not.toBeInTheDocument()
    expect(thread).not.toHaveBeenCalled()
    expect(interrupt).not.toHaveBeenCalled()
  })

  it.each(['replacement-turn', undefined])('does not stop after the verified turn token changes to %s', async previewStopTurn => {
    const { data, thread, interrupt, preview } = await fixture()
    thread.mockResolvedValue({ ...data, previewStopTurn })
    render(preview())
    click('Stop session')
    click('Confirm stop')
    await screen.findByText('The session or request changed. Review the latest preview and try again.')
    expect(thread).toHaveBeenCalledExactlyOnceWith(data.ref, { preview: true })
    expect(interrupt).not.toHaveBeenCalled()
  })

  it('offers no writes for unsupported outside providers', async () => {
    const { data, answer, outsideAnswer, thread, reply, interrupt, preview } = await fixture()
    const row = outsideRow({ id: 'larch', provider: 'gemini' })
    render(preview({ ...data, provider: row.provider, ref: { type: 'outside', id: row.id }, run: null, pending: [approval] }, row))
    write('Continue the larch count.')
    expect(screen.getByRole('button', { name: 'Send reply' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Stop session' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Allow once' })).not.toBeInTheDocument()
    expect(thread).not.toHaveBeenCalled()
    expect(reply).not.toHaveBeenCalled()
    expect(answer).not.toHaveBeenCalled()
    expect(outsideAnswer).not.toHaveBeenCalled()
    expect(interrupt).not.toHaveBeenCalled()
  })
})
