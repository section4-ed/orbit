import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { createBoardProjection } from '../../src/renderer/board/boardProjection'
import { ProjectTickets } from '../../src/renderer/thread/ProjectTickets'
import type { ProjectTicket, ProjectTicketPage, ProjectTicketStart } from '../../src/shared/linkedWork'
import { sessionLink } from '../../src/shared/orbitLinks'
import type { OrbitBridge } from '../../src/shared/types'
import { outsideRow } from './helpers'

const projectId = 'local_aaaaaaaa-0000-4000-8000-000000000001'
const projectUrl = 'orbit://project/' + projectId
const linearUrl = 'https://linear.app/example/project/garden-abc123'
const link = (id: string) => sessionLink('claude', id)
const member = link('gardener')
const activeSession = link('assistant')
const issue = (number: number, title: string, status: string, sessions: string[] = [], parent: string | null = null): ProjectTicket => ({
  uuid: `issue-${number}`, id: `GDN-${number}`, url: `https://linear.app/example/issue/GDN-${number}`, title, status, sessions, parent,
})
const page = (tickets: ProjectTicket[]): ProjectTicketPage => ({ reader: 'codex', tickets })
const section = () => screen.getByRole('region', { name: 'Linear tickets' })
const controls = () => within(screen.getByRole('group', { name: 'Ticket filters' }))
const summary = (id: string) => screen.getByText(id).closest('summary')!

async function expand(id: string) {
  const detail = summary(id).closest('details')!
  const toggled = new Promise<void>(resolve => detail.addEventListener('toggle', () => resolve(), { once: true }))
  fireEvent.click(summary(id))
  await act(() => toggled)
  return within(detail)
}

function setup(read: NonNullable<OrbitBridge['links']>['projectTickets']) {
  const board = createBoardProjection(Date.now(), true)
  const lead = outsideRow({ id: 'gardener', title: 'Garden planning' })
  const worker = outsideRow({ id: 'assistant', parentId: lead.id, title: 'Check the seedlings' })
  const other = outsideRow({ id: 'vegetables', title: 'Plan the vegetable beds' })
  const put = (rows = [lead, worker, other]) => board.updateRows('outside', rows, undefined, Date.now())
  put()
  const openExternal = vi.fn()
  const launch = vi.fn()
  const reply = vi.fn()
  const bridge = { links: { projectTickets: read }, openExternal, sessions: { start: launch, reply }, onChange: () => () => {} } as unknown as OrbitBridge
  const start = { current: vi.fn<(draft: ProjectTicketStart) => void>() }
  const visit = vi.fn()
  const inspect = vi.fn()
  const view = (shown = true) => <ProjectTickets bridge={bridge} board={board} active shown={shown} projectId={projectId}
    projectUrl={projectUrl} member={member} activeSession={activeSession} linearUrl={linearUrl} start={start} onSession={visit} onInspect={inspect} />
  return { view, start, launch, reply, openExternal, visit, inspect, worker, removeWorker: () => act(() => put([lead, other])) }
}

it('filters the verified ticket pages, retains parent IDs and uses the exact local session or draft target', async () => {
  const parent = issue(1, 'Prepare the garden', 'In Progress', [member, activeSession])
  const child = issue(2, 'Check drainage', 'Done', [], parent.uuid)
  const partial = issue(3, 'Plan vegetables', 'In Progress', [link('vegetables'), link('missing')])
  const unavailable = issue(4, 'Order stakes', 'Backlog', [link('remote')], 'unavailable-parent')
  const removed = issue(5, 'Arrange delivery', 'Backlog', [link('vegetables')])
  // The bridge delivers both pages together after validation. The child precedes its parent across that boundary.
  const firstPage = [child, partial, unavailable]
  const secondPage = [parent, removed, issue(6, 'Get seeds', 'Done'), issue(7, 'Measure pathways', 'Backlog')]
  const read = vi.fn().mockResolvedValueOnce(page([...firstPage, ...secondPage]))
    .mockResolvedValueOnce(page([...firstPage, parent, { ...removed, sessions: [] }, ...secondPage.slice(2)]))
  const { view, start, launch, reply, openExternal, visit, inspect, worker, removeWorker } = setup(read)
  const { rerender } = render(view(false))
  expect(read).not.toHaveBeenCalled()
  rerender(view())
  await screen.findByText('7 issues visible in this project · via Codex')
  expect(read).toHaveBeenCalledExactlyOnceWith(member, activeSession, projectUrl, linearUrl, expect.any(String))
  expect(screen.getByRole('status')).toHaveTextContent('On this Mac · 4 issues linked · 3 unlinked · 2 with unavailable sessions')
  expect(summary('GDN-1')).toHaveTextContent('2 sessions')
  expect(summary('GDN-3')).toHaveTextContent('1 session · 1 session unavailable')
  const missing = await expand('GDN-4')
  expect(missing.getByText('Parent issue unavailable')).toBeVisible()
  expect(missing.queryByRole('button', { name: 'Start session' })).toBeNull()

  const status = controls().getByRole('combobox', { name: 'Ticket status' })
  const coverage = controls().getByRole('combobox', { name: 'Session coverage' })
  fireEvent.change(status, { target: { value: '=Done' } })
  fireEvent.change(coverage, { target: { value: 'linked' } })
  expect(screen.getByRole('status')).toHaveTextContent('Showing 0 of 7 issues')
  expect(screen.getByText('No matching tickets.')).toBeVisible()
  fireEvent.change(coverage, { target: { value: 'unlinked' } })
  expect(screen.getByRole('status')).toHaveTextContent('Showing 2 of 7 issues')
  fireEvent.change(screen.getByRole('searchbox', { name: 'Filter tickets' }), { target: { value: 'GDN-1' } })
  expect(screen.getByRole('status')).toHaveTextContent('Showing 1 of 7 issues')
  expect(screen.queryByText('GDN-1', { exact: true })).toBeNull()
  const completed = await expand('GDN-2')
  expect(completed.getByText('Subticket of GDN-1')).toBeVisible()
  expect(start.current).not.toHaveBeenCalled()
  fireEvent.click(completed.getByRole('button', { name: 'Start session' }))
  expect(start.current).toHaveBeenCalledExactlyOnceWith({ projectUrl, linearUrl, member, activeSession,
    ticket: { uuid: child.uuid, id: child.id, url: child.url } })

  section().scrollTop = 75
  fireEvent.scroll(section())
  rerender(view(false))
  section().scrollTop = 0
  rerender(view())
  expect(section().scrollTop).toBe(75)
  expect(screen.getByRole('searchbox', { name: 'Filter tickets' })).toHaveValue('GDN-1')
  expect(controls().getByRole('combobox', { name: 'Ticket status' })).toHaveValue('=Done')
  expect(controls().getByRole('combobox', { name: 'Session coverage' })).toHaveValue('unlinked')
  expect(summary('GDN-2').closest('details')).toHaveAttribute('open')
  fireEvent.change(controls().getByRole('combobox', { name: 'Ticket status' }), { target: { value: '' } })
  fireEvent.change(controls().getByRole('combobox', { name: 'Session coverage' }), { target: { value: '' } })
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } })
  const linked = await expand('GDN-1')
  const reopen = linked.getByRole('button', { name: /^Check the seedlings/ })
  const inspectTrigger = linked.getByRole('button', { name: 'Inspect Check the seedlings' })
  fireEvent.click(inspectTrigger)
  expect(inspect).toHaveBeenCalledExactlyOnceWith(worker, inspectTrigger)
  expect(visit).not.toHaveBeenCalled()
  expect(reopen).toHaveAttribute('aria-current', 'true')
  fireEvent.click(reopen)
  expect(visit).toHaveBeenCalledExactlyOnceWith({ type: 'outside', id: 'assistant' })
  removeWorker()
  expect(summary('GDN-1')).toHaveTextContent('1 session · 1 session unavailable')
  expect(linked.queryByRole('button', { name: /Check the seedlings/ })).toBeNull()
  expect(linked.queryByRole('button', { name: 'Start session' })).toBeNull()
  expect(read).toHaveBeenCalledTimes(1)

  fireEvent.click(screen.getByRole('button', { name: 'Refresh tickets' }))
  await waitFor(() => expect(summary('GDN-5')).toHaveTextContent('Unlinked'))
  expect(screen.getByRole('status')).toHaveTextContent('3 issues linked · 4 unlinked · 3 with unavailable sessions')
  expect(read).toHaveBeenCalledTimes(2)
  expect(launch).not.toHaveBeenCalled()
  expect(reply).not.toHaveBeenCalled()
  expect(openExternal).not.toHaveBeenCalled()
})

it('distinguishes a declined read from a verified empty project and does not retry the refusal', async () => {
  const read = vi.fn().mockRejectedValue(new Error('Linear declined this project read.'))
  const { view, launch, reply, start } = setup(read)
  const { rerender, unmount } = render(view())
  await screen.findByText('Linear declined this project read.')
  const refresh = within(section()).getByRole('button', { name: 'Refresh tickets' })
  expect(refresh).toBeDisabled()
  fireEvent.click(refresh)
  rerender(view(false))
  rerender(view())
  expect(screen.getByRole('status')).toHaveTextContent('Linear declined this project read.')
  expect(screen.queryByText(/issues visible in this project/)).toBeNull()
  expect(read).toHaveBeenCalledTimes(1)
  unmount()

  const emptyRead = vi.fn().mockResolvedValue(page([]))
  render(setup(emptyRead).view())
  await screen.findByText('This connection returned no project tickets.')
  expect(within(section()).getByText('0 issues visible in this project · via Codex')).toBeVisible()
  expect(emptyRead).toHaveBeenCalledTimes(1)
  expect(start.current).not.toHaveBeenCalled()
  expect(launch).not.toHaveBeenCalled()
  expect(reply).not.toHaveBeenCalled()
})
