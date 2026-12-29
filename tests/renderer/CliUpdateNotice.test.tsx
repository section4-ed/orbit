import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { deferred } from '../deferred'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { AgentsProvider } from '../../src/renderer/state/useAgents'
import { Covered } from '../../src/renderer/state/covered'
import { UsageCorner } from '../../src/renderer/usage/UsageCorner'
import { everyAgent, HIDDEN_KEY, ONBOARDED_KEY, type CliUpdate } from '../../src/shared/agents'

const notice: CliUpdate = { provider: 'claude', installed: '2.1.350', available: '2.1.358', action: 'native', command: 'claude update && claude --version' }
function setup(items: CliUpdate[] = [notice], covered = false) {
  const bridge = createFixtureBridge({ agents: everyAgent('installed'), settings: { [ONBOARDED_KEY]: '1' } })
  const read = vi.spyOn(bridge.agents, 'updates').mockResolvedValue(items)
  const apply = vi.spyOn(bridge.agents, 'applyUpdate')
  const view = (busy: boolean, message?: string) => <AgentsProvider bridge={bridge}><Covered.Provider value={busy}><UsageCorner bridge={bridge} message={message} /></Covered.Provider></AgentsProvider>
  const { rerender } = render(view(covered))
  return { bridge, read, apply, cover: (next: boolean, message?: string) => rerender(view(next, message)) }
}

afterEach(() => localStorage.removeItem('orbit.cliUpdate.claude'))

it('checks once on reveal, runs only on click and clears a verified update', async () => {
  const { cover, read, apply } = setup([notice], true)
  await act(async () => {})
  expect(read).not.toHaveBeenCalled()
  cover(false)
  const button = await screen.findByRole('button', { name: 'Update Claude Code' })
  expect(read).toHaveBeenCalledTimes(1)
  expect(apply).not.toHaveBeenCalled()
  read.mockResolvedValue([])
  fireEvent.click(button)
  await waitFor(() => expect(screen.queryByLabelText('Provider update')).toBeNull())
  expect(apply).toHaveBeenCalledExactlyOnceWith('claude', '2.1.350', '2.1.358')
  expect(read).toHaveBeenCalledTimes(2)
})

it('drops a notice on external update, and never shows a hidden provider', async () => {
  const { bridge, read, apply } = setup()
  await screen.findByLabelText('Provider update')
  read.mockResolvedValueOnce([])
  fireEvent.focus(window)
  await waitFor(() => expect(screen.queryByLabelText('Provider update')).toBeNull())
  await act(() => bridge.settings.set(HIDDEN_KEY, '["claude"]'))
  expect(screen.queryByLabelText('Provider update')).toBeNull()
  expect(apply).not.toHaveBeenCalled()
})

it('dismisses only the offered release and keeps package updates copy-only', async () => {
  const { read, apply } = setup([notice, { ...notice, provider: 'copilot', action: 'copy', command: 'brew upgrade --cask copilot-cli' }])
  fireEvent.click(await screen.findByLabelText('Dismiss Claude Code update'))
  expect(screen.getByLabelText('Copy update command for Copilot CLI')).toBeVisible()
  expect(screen.queryByLabelText('Update Copilot CLI')).toBeNull()
  read.mockResolvedValue([{ ...notice, available: '2.1.359' }])
  fireEvent.focus(window)
  await screen.findByText(/2.1.359/)
  expect(apply).not.toHaveBeenCalled()
})

it('retains Stop across priority messages and defers the post-update read until reveal', async () => {
  const { read, apply, cover } = setup()
  const held = deferred()
  apply.mockReturnValueOnce(held.promise)
  fireEvent.click(await screen.findByLabelText('Update Claude Code'))
  cover(false, 'More important message')
  fireEvent.focus(window)
  expect(read).toHaveBeenCalledTimes(1)
  cover(false)
  expect(screen.getByText('Stop')).toBeVisible()
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
  cover(true)
  await act(async () => held.resolve())
  expect(read).toHaveBeenCalledTimes(2)
  const reveal = deferred<CliUpdate[]>()
  read.mockReturnValueOnce(reveal.promise)
  cover(false)
  expect(screen.queryByLabelText('Update Claude Code')).toBeNull()
  expect(read).toHaveBeenCalledTimes(3)
  await act(async () => reveal.resolve([]))
  expect(screen.queryByLabelText('Provider update')).toBeNull()
})

it('keeps a failed verification visible even if the replacement is unrecognized', async () => {
  const { apply, read } = setup()
  const button = await screen.findByLabelText('Update Claude Code')
  apply.mockRejectedValueOnce(new Error('Could not verify'))
  read.mockResolvedValue([])
  fireEvent.click(button)
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not verify')
  expect(read).toHaveBeenCalledTimes(2)
  expect(screen.queryByLabelText('Update Claude Code')).toBeNull()
  expect(screen.getByRole('alert')).toHaveTextContent('Could not verify')
  fireEvent.click(screen.getByLabelText('Dismiss update error'))
  expect(screen.queryByRole('alert')).toBeNull()
})

it('replaces a stale action after a rejected click while keeping the error separate', async () => {
  const { apply, read } = setup()
  const button = await screen.findByLabelText('Update Claude Code')
  apply.mockRejectedValueOnce(new Error('Channel changed'))
  read.mockResolvedValue([{ ...notice, provider: 'gemini' }])
  fireEvent.click(button)
  expect(await screen.findByRole('alert')).toHaveTextContent('Channel changed')
  expect(screen.queryByLabelText('Update Claude Code')).toBeNull()
  expect(screen.getByLabelText('Update Antigravity')).toBeEnabled()
})

it('does not launch a new version check as a result of Stop', async () => {
  const { read, apply } = setup()
  const held = deferred()
  apply.mockReturnValueOnce(held.promise)
  fireEvent.click(await screen.findByLabelText('Update Claude Code'))
  fireEvent.click(screen.getByText('Stop'))
  await act(async () => held.reject(new Error('Update stopped.')))
  expect(screen.getByRole('alert')).toHaveTextContent('Update stopped.')
  expect(read).toHaveBeenCalledTimes(1)
  fireEvent.focus(window)
  expect(read).toHaveBeenCalledTimes(2)
})

it('keeps the active Stop bound to the original provider when visibility changes', async () => {
  const { bridge, apply } = setup([notice, { ...notice, provider: 'gemini' }])
  const held = deferred()
  const stop = vi.spyOn(bridge.agents, 'stop')
  apply.mockReturnValueOnce(held.promise)
  fireEvent.click(await screen.findByLabelText('Update Claude Code'))
  await act(() => bridge.settings.set(HIDDEN_KEY, '["claude"]'))
  fireEvent.click(screen.getByText('Stop'))
  expect(stop).toHaveBeenCalledExactlyOnceWith('claude', true)
  await act(async () => held.resolve())
  expect(screen.getByLabelText('Update Antigravity')).toBeEnabled()
})
