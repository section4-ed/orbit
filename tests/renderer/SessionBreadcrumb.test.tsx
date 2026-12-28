import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { broadcasts } from './helpers'
import { App } from '../../src/renderer/App'
import { createFixtureBridge, sampleSeed } from '../../src/renderer/fixtures/orbit.fixture'

/**
 * The app opened on a session of the sample board: o15 has no side sessions; o9 started o10 to o12; o13 started o14,
 * which has subagents; o16, a top session, has its workflow's subagents.
 */
function renderAt(id: string) {
  render(<App bridge={createFixtureBridge({ ...sampleSeed(), settings: { 'agent.preferred': 'claude', 'ui.selected': `session:outside:${id}` } })} />)
}
const nav = () => screen.getByRole('navigation', { name: 'Breadcrumb' })
const crumbs = () => Array.from(nav().querySelectorAll('button, [aria-current]')).map((el) => el.textContent)
const current = () => nav().querySelector('[aria-current="page"]')?.textContent

describe('the session view’s breadcrumb', () => {
  it('a session alone shows Home > its name, beside back and forward, and the view has no Back of its own', async () => {
    renderAt('o15')
    await screen.findByRole('navigation', { name: 'Breadcrumb' })
    await waitFor(() => expect(crumbs()).toEqual(['Home', 'Orbit: card tools']))
    expect(current()).toBe('Orbit: card tools')
    // Right after the back and forward buttons, in the row that holds them.
    const history = screen.getByRole('group', { name: 'Visit history' })
    expect(history.nextElementSibling!.firstElementChild).toBe(nav())
    expect(screen.queryByRole('button', { name: 'Shift' })).toBeNull()
    expect(within(nav()).getAllByRole('button')).toHaveLength(1)
  })

  it('updates the ticket from the named session row and opens it only once its URL is verified', async () => {
    const seed = sampleSeed()
    const ticket = seed.outside!.find(o => o.id === 'o8')!.tickets![0]!
    const bridge = createFixtureBridge({ ...seed, settings: { ...seed.settings, 'ui.selected': 'session:outside:o8' } })
    const emit = broadcasts(bridge)
    const opened = vi.spyOn(bridge, 'openExternal').mockResolvedValue(undefined)
    const list = bridge.outside.list
    let linked: typeof ticket = { ...ticket, url: null }
    const reads = vi.spyOn(bridge.outside, 'list').mockImplementation(async ids =>
      (await list(ids)).map(row => row.id === 'o8' ? { ...row, tickets: [linked] } : row))
    render(<App bridge={bridge} />)
    const trail = within(await screen.findByRole('navigation', { name: 'Breadcrumb' }))
    const pending = await trail.findByRole('button', { name: 'Linear ticket DEMO-27, In Progress' })
    expect(pending).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(pending)
    expect(opened).not.toHaveBeenCalled()
    reads.mockClear()

    linked = { ...ticket, status: 'Done', statusType: 'completed' }
    await emit({ kind: 'outside', outsideIds: ['o8'] })
    const done = await trail.findByRole('button', { name: 'Linear ticket DEMO-27, Done' })
    expect(done).toAppearBefore(nav().querySelector('[aria-current="page"]')!)
    fireEvent.click(done)
    expect(opened).toHaveBeenCalledExactlyOnceWith(ticket.url)
    expect(reads.mock.calls).toEqual([[['o8']]])
  })

  it('a side session shows Home > its top session > itself; the top session’s crumb shows the top session', async () => {
    renderAt('o10')
    await screen.findByRole('navigation', { name: 'Breadcrumb' })
    await waitFor(() => expect(crumbs()).toEqual(['Home', 'Orbit: child sessions', 'Orbit: collapsible Previous work']))
    expect(current()).toBe('Orbit: collapsible Previous work')
    fireEvent.click(within(nav()).getByRole('button', { name: 'Orbit: child sessions' }))
    await waitFor(() => expect(crumbs()).toEqual(['Home', 'Orbit: child sessions']))
  })

  it('a subagent open over the top session is its last level; the top session’s crumb closes it, the draft as left', async () => {
    renderAt('o16')
    const panel = await screen.findByRole('complementary', { name: 'Subagents' })
    await waitFor(() => expect(crumbs()).toEqual(['Home', 'Orbit: agents tab gate']))
    const reply = await screen.findByRole('combobox', { name: 'Message' })
    fireEvent.change(reply, { target: { value: 'half typed' } })
    fireEvent.click(await within(panel).findByRole('button', { name: /^wf_7c1d: Review the tab for correctness/ }))
    expect(await screen.findByRole('region', { name: 'Subagent Review the tab for correctness' })).toBeInTheDocument()
    expect(crumbs()).toEqual(['Home', 'Orbit: agents tab gate', 'Review the tab for correctness'])
    expect(current()).toBe('Review the tab for correctness')
    fireEvent.click(within(nav()).getByRole('button', { name: 'Orbit: agents tab gate' }))
    expect(screen.queryByRole('region', { name: 'Subagent Review the tab for correctness' })).toBeNull()
    expect(screen.getByRole('combobox', { name: 'Message' })).toHaveValue('half typed')
    expect(crumbs()).toEqual(['Home', 'Orbit: agents tab gate'])
  })

  it('keeps parent and side tickets separate through all four levels of a subagent path', async () => {
    const seed = sampleSeed()
    const tickets = seed.outside!.find(o => o.id === 'o8')!.tickets
    const outside = seed.outside!.map(o => o.id === 'o14' ? { ...o, tickets } : o)
    const bridge = createFixtureBridge({ ...seed, outside, settings: { 'agent.preferred': 'claude', 'ui.selected': 'session:outside:o14' } })
    const opened = vi.spyOn(bridge, 'openExternal').mockResolvedValue(undefined)
    render(<App bridge={bridge} />)
    const panel = await screen.findByRole('complementary', { name: 'Side sessions and subagents' })
    const path = ['Home', '3/5', 'Harbor: review gate', 'DEMO-27', 'Harbor: integration suite']
    await waitFor(() => expect(crumbs()).toEqual(path))
    const trail = within(nav())
    fireEvent.click(trail.getByRole('button', { name: '5 Linear tickets, 3 done' }))
    fireEvent.click(trail.getByRole('menuitem', { name: /^DEMO-31 · / }))
    expect(opened).toHaveBeenCalledWith('https://linear.app/example-workspace/issue/DEMO-31')
    expect(current()).toBe('Harbor: integration suite')
    fireEvent.click(await within(panel).findByRole('button', { name: /^Build approval box/ }))
    await waitFor(() => expect(crumbs()).toEqual([...path, 'Build approval box']))
    fireEvent.click(trail.getByRole('button', { name: 'Linear ticket DEMO-27, In Progress' }))
    expect(opened).toHaveBeenLastCalledWith('https://linear.app/example-workspace/issue/DEMO-27')
    expect(current()).toBe('Build approval box')
    fireEvent.click(within(nav()).getByRole('button', { name: 'Harbor: integration suite' }))
    expect(screen.queryByRole('region', { name: 'Subagent Build approval box' })).toBeNull()
    expect(crumbs()).toEqual(path)
  })

  it('opening a pin for the session behind a subagent returns to the session', async () => {
    const seed = sampleSeed()
    const bridge = createFixtureBridge({
      ...seed,
      board: { groups: [], groupOf: {}, pinned: ['claude:fixture-o16'] },
      settings: { 'agent.preferred': 'claude', 'ui.selected': 'session:outside:o16' },
    })
    render(<App bridge={bridge} />)
    const panel = await screen.findByRole('complementary', { name: 'Subagents' })
    fireEvent.click(await within(panel).findByRole('button', { name: /^wf_7c1d: Review the tab for correctness/ }))
    expect(current()).toBe('Review the tab for correctness')
    fireEvent.click(screen.getByRole('button', { name: 'Pins' }))
    fireEvent.click(screen.getByRole('tab', { name: /Orbit: agents tab gate/ }))
    await waitFor(() => expect(current()).toBe('Orbit: agents tab gate'))
    expect(screen.getByRole('combobox', { name: 'Message' })).toBeVisible()
  })

  it('Home goes to the board, where no breadcrumb shows', async () => {
    renderAt('o10')
    await screen.findByRole('navigation', { name: 'Breadcrumb' })
    fireEvent.click(within(nav()).getByRole('button', { name: 'Home' }))
    expect(await screen.findByRole('region', { name: 'Needs you' })).toBeInTheDocument()
    expect(screen.queryByRole('navigation', { name: 'Breadcrumb' })).toBeNull()
  })
})
