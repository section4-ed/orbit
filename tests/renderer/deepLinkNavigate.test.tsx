import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge, sampleSeed, withAgentPreview } from '../../src/renderer/fixtures/orbit.fixture'
import { settingsPlace } from '../../src/shared/navigate'
import { outsideRow } from './helpers'

afterEach(() => vi.restoreAllMocks())

const projectId = 'local_aaaaaaaa-0000-4000-8000-000000000001'
const projectUrl = `orbit://project/${projectId}`
const nativeProject = { id: projectId, url: projectUrl, name: 'Trail Map' }

/** The sample workspace with main's orbit:// link slot driven by the test; `held` is a link waiting in main before load. */
function setup(selected: string, held: string | null = null, seed = sampleSeed()) {
  const bridge = createFixtureBridge({ ...seed, settings: { ...seed.settings, 'ui.selected': selected } })
  let pending = held
  let arrived: (() => void) | null = null
  // As main does: the newest link waits until taken, and taking clears it.
  const take = vi.fn(async () => {
    const key = pending
    pending = null
    return key
  })
  const subscribe = vi.fn((cb: () => void) => {
    arrived = cb
    return () => {
      arrived = null
    }
  })
  bridge.pendingNavigate = take
  bridge.onNavigate = subscribe
  const fire = (key: string) =>
    act(async () => {
      pending = key
      arrived!()
    })
  return { bridge, take, subscribe, fire }
}

describe('orbit:// links in the renderer', () => {
  it('opens a cold project link by exact ID without consulting the projects page, and reports missing IDs', async () => {
    const { bridge, fire } = setup('board', projectUrl)
    const api = bridge.links!
    const project = api.project = vi.fn(async (href: string) => href === projectUrl ? nativeProject : null)
    const projectList = api.projectList = vi.fn(async () => [])
    const key = vi.spyOn(api, 'key')
    const list = vi.spyOn(api, 'list').mockImplementation(async href => href === projectUrl
      ? [{ url: 'orbit://session/claude/00000000-0000-4000-8000-000000000106', label: 'Project member' }] : [])
    render(<App bridge={bridge} />)
    const dialog = within(await screen.findByRole('dialog', { name: 'Related work' }))
    expect(dialog.getByText('Trail Map')).toBeVisible()
    expect(dialog.getByRole('button', { name: 'Rename the billing webhook handlers' })).toBeEnabled()
    expect(dialog.getByText('Project member')).toBeVisible()
    expect(dialog.getByRole('button', { name: 'Copy Orbit Link' })).toBeVisible()
    const unknown = 'orbit://project/local_aaaaaaaa-0000-4000-8000-000000000002'
    await fire(unknown)
    expect(dialog.getByRole('alert')).toHaveTextContent('This item is unavailable on this Mac.')
    expect(dialog.queryByText('Trail Map')).toBeNull()
    expect(project.mock.calls).toEqual([[projectUrl], [unknown]])
    expect(list).toHaveBeenCalledExactlyOnceWith(projectUrl)
    expect(projectList).not.toHaveBeenCalled()
    expect(key).not.toHaveBeenCalled()
    expect(await bridge.settings.get('ui.selected')).toBe('board')
  })

  it('opens a project search result and a pasted link in the same Related work dialog', async () => {
    const { bridge } = setup('board')
    const api = bridge.links!
    const project = api.project = vi.fn(async () => nativeProject)
    const projectList = api.projectList = vi.fn(async () => [nativeProject])
    const search = vi.spyOn(bridge, 'search')
    render(<App bridge={bridge} />)
    await screen.findByRole('region', { name: 'Working' })
    expect(project).not.toHaveBeenCalled()
    expect(projectList).not.toHaveBeenCalled()
    const showSearch = () => {
      fireEvent.keyDown(window, { key: 'k', metaKey: true })
      return screen.getByRole('combobox', { name: 'Search' })
    }
    const input = showSearch()
    expect(projectList).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: 'Trail' } })
    fireEvent.change(input, { target: { value: 'Trail Map' } })
    fireEvent.click(await screen.findByRole('option', { name: 'Trail Map' }))
    const dialog = within(await screen.findByRole('dialog', { name: 'Related work' }))
    expect(dialog.getByText('Trail Map')).toBeVisible()
    expect(projectList).toHaveBeenCalledExactlyOnceWith('Trail Map')
    expect(project).toHaveBeenCalledExactlyOnceWith(projectUrl)
    fireEvent.click(dialog.getByRole('button', { name: 'Close related work' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Related work' })).toBeNull())
    search.mockClear()
    const paste = showSearch()
    fireEvent.change(paste, { target: { value: projectUrl } })
    fireEvent.keyDown(paste, { key: 'Enter' })
    expect(await screen.findByText('Trail Map')).toBeVisible()
    expect(project).toHaveBeenCalledTimes(2)
    expect(projectList).toHaveBeenCalledTimes(1)
    expect(search).not.toHaveBeenCalled()
  })

  it("a link opens that session's thread and stores it as the selection", async () => {
    const { bridge, fire } = setup('board')
    render(<App bridge={bridge} />)
    await screen.findByRole('region', { name: 'Working' })
    // The board can paint before the navigation subscription is installed.
    await waitFor(() => expect(bridge.onNavigate).toHaveBeenCalled())
    await fire('run:l1')
    expect(await screen.findByRole('heading', { name: 'Rename the billing webhook handlers' })).toBeInTheDocument()
    expect(await bridge.settings.get('ui.selected')).toBe('session:run:l1')
  })

  it('guards a session link while an Agents edit is unsaved', async () => {
    const { bridge, fire, subscribe } = setup('agents', null, withAgentPreview(sampleSeed(), 'tickets'))
    const clearNotices = vi.spyOn(bridge.sessions, 'clearNotices')
    render(<App bridge={bridge} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Manage Product maintenance' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Unsaved name' } })
    const confirm = () => within(screen.getByRole('dialog', { name: 'Discard changes?' }))

    await fire('run:l1')
    expect(await bridge.settings.get('ui.selected')).toBe('agents')
    expect(clearNotices).not.toHaveBeenCalled()
    fireEvent.click(confirm().getByRole('button', { name: 'Keep editing' }))
    expect(screen.getByLabelText('Name')).toHaveValue('Unsaved name')

    await fire('run:l1')
    fireEvent.click(confirm().getByRole('button', { name: 'Discard changes' }))
    expect(await screen.findByRole('heading', { name: 'Rename the billing webhook handlers' })).toBeInTheDocument()
    expect(await bridge.settings.get('ui.selected')).toBe('session:run:l1')
    expect(clearNotices).toHaveBeenCalledExactlyOnceWith({ type: 'run', id: 'l1' })
    expect(subscribe).toHaveBeenCalledTimes(1)
  })

  it('a link held from before the page loaded wins over the stored selection', async () => {
    const { bridge, take, subscribe } = setup('pricing', 'run:l1')
    render(<App bridge={bridge} />)
    expect(await screen.findByRole('heading', { name: 'Rename the billing webhook handlers' })).toBeInTheDocument()
    // Taken only after the first load applied the stored selection, so that load cannot replace the link's view.
    expect(subscribe).toHaveBeenCalled()
    expect(take).toHaveBeenCalledTimes(1)
    await act(async () => new Promise((r) => setTimeout(r, 20)))
    expect(await bridge.settings.get('ui.selected')).toBe('session:run:l1')
    expect(screen.getByRole('heading', { name: 'Rename the billing webhook handlers' })).toBeInTheDocument()
  })

  it('a key that names no session is logged and leaves the view as it was', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { bridge, fire } = setup('board')
    render(<App bridge={bridge} />)
    await screen.findByRole('region', { name: 'Working' })
    await waitFor(() => expect(bridge.onNavigate).toHaveBeenCalled())
    await fire('group:pricing')
    expect(warn).toHaveBeenCalledWith('[orbit] ignored a link to group:pricing: not a session key')
    expect(await bridge.settings.get('ui.selected')).toBe('board')
    expect(screen.getByRole('region', { name: 'Working' })).toBeInTheDocument()
  })

  it('the menu bar asking for Release notes opens Settings on them, each time it asks, keeping the view under it', async () => {
    // Keep a real Working lane underneath both navigations without rendering the entire demo workspace.
    const { bridge, fire } = setup('board', null, {
      outside: [outsideRow({ id: 'working', lastTurn: 'in_progress', processRunning: true })],
    })
    render(<App bridge={bridge} />)
    await screen.findByRole('region', { name: 'Working' })
    await waitFor(() => expect(bridge.onNavigate).toHaveBeenCalled())
    expect(screen.queryByRole('tab', { name: 'Release notes' })).toBeNull()
    await fire(settingsPlace('releases'))
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Release notes' })).toHaveAttribute('aria-selected', 'true'))
    expect(await bridge.settings.get('ui.selected')).toBe('board')
    // Another section chosen, then asked again: Release notes again.
    fireEvent.click(screen.getByRole('tab', { name: 'General' }))
    expect(screen.getByRole('tab', { name: 'Release notes' })).toHaveAttribute('aria-selected', 'false')
    await fire(settingsPlace('releases'))
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Release notes' })).toHaveAttribute('aria-selected', 'true'))
  })

  it('lets a menu bar link cover cleanup and restores the review selection on Back', async () => {
    const { bridge, fire } = setup('board')
    const list = await bridge.todos.list()
    vi.spyOn(bridge.todos, 'list').mockResolvedValue({ ...list, cleanup: { state: 'offer', count: 1 } })
    const review = vi.fn(async () => ({
      token: 'review',
      items: [{ id: 'one', text: 'Draft notes', kind: 'yours' as const, dueOn: null }],
    }))
    bridge.tasks.cleanup = { review, keep: vi.fn(), dismiss: vi.fn(), undo: vi.fn(), finish: vi.fn() }
    render(<App bridge={bridge} />)
    const notice = await screen.findByRole('region', { name: 'Tasks cleanup' })
    fireEvent.click(within(notice).getByRole('button', { name: 'Review' }))
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Keep Draft notes' }))
    await fire(settingsPlace('releases'))
    expect(await screen.findByRole('tab', { name: 'Release notes' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('dialog', { name: 'Review older tasks' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(await screen.findByRole('checkbox', { name: 'Keep Draft notes' })).toBeChecked()
    expect(review).toHaveBeenCalledTimes(1)
  })

  it('a session asked for while Settings covers that same session shows it, closing Settings', async () => {
    const { bridge, fire } = setup('session:run:l1')
    render(<App bridge={bridge} />)
    expect(await screen.findByRole('heading', { name: 'Rename the billing webhook handlers' })).toBeInTheDocument()
    await waitFor(() => expect(bridge.onNavigate).toHaveBeenCalled())
    await fire(settingsPlace('releases'))
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Release notes' })).toHaveAttribute('aria-selected', 'true'))
    await fire('run:l1')
    await waitFor(() => expect(screen.queryByRole('tab', { name: 'Release notes' })).toBeNull())
    expect(screen.getByRole('heading', { name: 'Rename the billing webhook handlers' })).toBeInTheDocument()
  })

  it("a sending notice's place opens Settings on the page that turns it off; one naming no page opens nothing", async () => {
    const { bridge, fire } = setup('board')
    render(<App bridge={bridge} />)
    await screen.findByRole('region', { name: 'Working' })
    await waitFor(() => expect(bridge.onNavigate).toHaveBeenCalled())
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await fire(settingsPlace('no-such-page'))
    expect(screen.queryByRole('tab', { name: 'Providers' })).toBeNull()
    expect(warn).toHaveBeenCalledWith('[orbit] ignored a link to Settings > no-such-page: no such page')
    await fire(settingsPlace('providers'))
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Providers' })).toHaveAttribute('aria-selected', 'true'))
    await fire(settingsPlace('experimental'))
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Experimental' })).toHaveAttribute('aria-selected', 'true'))
    // Housekeeping's and Tasks' pages, by every section a sending notice can name.
    await fire(settingsPlace('for-you'))
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Tasks' })).toHaveAttribute('aria-selected', 'true'))
    await fire(settingsPlace('general'))
    await waitFor(() => expect(screen.getByRole('tab', { name: 'General' })).toHaveAttribute('aria-selected', 'true'))
  })

  it('Release notes held from before the page loaded open once it has', async () => {
    const { bridge } = setup('board', settingsPlace('releases'))
    render(<App bridge={bridge} />)
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Release notes' })).toHaveAttribute('aria-selected', 'true'))
  })
})
