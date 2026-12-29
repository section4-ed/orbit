import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { createFixtureBridge, sampleSeed } from '../../src/renderer/fixtures/orbit.fixture'
import { deferred } from '../deferred'
import { broadcasts, mockClipboard } from './helpers'
import { linkCreatedWork } from '../../src/renderer/links/changeLink'
import { MeetingLinks } from '../../src/renderer/links/MeetingLinks'
import { LinkHost, LINKS_CHANGED } from '../../src/renderer/links/LinkedWork'
import { requestOpenLink, showLinks } from '../../src/renderer/links/LinkActions'
import { lookup, type Directory } from '../../src/renderer/links/directory'
import { replyLinks } from '../../src/renderer/links/related'
import { SessionCopyActions } from '../../src/renderer/thread/SessionCopyActions'

afterEach(cleanup)
const url = 'orbit://session/codex/example'
const projectId = 'local_aaaaaaaa-0000-4000-8000-000000000001'
const projectUrl = `orbit://project/${projectId}`
const nativeProject = { id: projectId, url: projectUrl, name: 'Trail Map' }

async function setup() {
  const bridge = createFixtureBridge(sampleSeed())
  const emit = broadcasts(bridge)
  const api = bridge.links!
  const { todos } = await bridge.todos.list()
  const task = await api.address('task', todos[0].id)
  const data = { bridge, meetings: [], orbit: {
    todos, boardLayout: { groups: [] }, taskGroups: [], projection: { rows: [], sessionName: () => 'Sample session' },
  } } as unknown as Directory
  const navigate = vi.fn()
  render(<LinkHost data={data} navigate={navigate} />)
  return { emit, data, api, task, name: todos[0].text, navigate }
}

it('finds project names on demand and follows a project relationship without editing it', async () => {
  const { api, navigate } = await setup()
  const project = api.project = vi.fn(async () => nativeProject)
  const projectList = api.projectList = vi.fn(async () => [nativeProject])
  const change = vi.spyOn(api, 'change')
  const list = vi.spyOn(api, 'list').mockImplementation(async href => href === url
    ? [{ url: projectUrl, label: 'Project' }]
    : [{ url, label: 'Project member' }])
  act(() => { showLinks({ url }) })
  const dialog = within(await screen.findByRole('dialog', { name: 'Related work' }))
  expect(dialog.getByText('Projects · 1')).toBeVisible()
  const input = dialog.getByLabelText('Find work')
  expect(projectList).not.toHaveBeenCalled()
  fireEvent.change(input, { target: { value: 'Trail' } })
  fireEvent.change(input, { target: { value: 'Trail Map' } })
  expect(await dialog.findByRole('button', { name: 'project Trail Map' })).toBeVisible()
  expect(projectList).toHaveBeenCalledExactlyOnceWith('Trail Map')
  expect(project).toHaveBeenCalledExactlyOnceWith(projectUrl)
  fireEvent.click(dialog.getByRole('button', { name: 'Trail Map' }))
  expect(await dialog.findByRole('button', { name: 'Sample session' })).toBeVisible()
  expect(dialog.getByText('Project member')).toBeVisible()
  expect(project).toHaveBeenCalledTimes(2)
  expect(list.mock.calls).toEqual([[url], [projectUrl]])
  expect(change).not.toHaveBeenCalled()
  expect(navigate).not.toHaveBeenCalled()
})

it('refreshes a visible project only for its membership changes and catches up once on return', async () => {
  const { api, emit } = await setup()
  const project = api.project = vi.fn(async () => nativeProject)
  const list = vi.spyOn(api, 'list').mockResolvedValue([{ url, label: 'Project member' }])
  act(() => { requestOpenLink(projectUrl) })
  const dialog = within(await screen.findByRole('dialog', { name: 'Related work' }))
  expect(dialog.getByRole('button', { name: 'Sample session' })).toBeVisible()
  await emit({ kind: 'sessionProjects', url, projectIds: ['unrelated'] })
  await emit({ kind: 'sessionProjects', url, projectIds: [projectId], metadataChanged: true })
  expect(list).toHaveBeenCalledExactlyOnceWith(projectUrl)
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  onTestFinished(() => hidden.mockRestore())
  list.mockResolvedValue([])
  await emit({ kind: 'sessionProjects', url, projectIds: [projectId] })
  await emit({ kind: 'sessionProjects', url, projectIds: [projectId] })
  expect(list).toHaveBeenCalledExactlyOnceWith(projectUrl)
  hidden.mockReturnValue(false)
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(dialog.queryByRole('button', { name: 'Sample session' })).toBeNull()
  expect(list.mock.calls).toEqual([[projectUrl], [projectUrl]])
  expect(project.mock.calls).toEqual([[projectUrl], [projectUrl]])
  fireEvent.click(dialog.getByRole('button', { name: 'Close related work' }))
  await emit({ kind: 'sessionProjects', url, projectIds: [projectId] })
  expect(list).toHaveBeenCalledTimes(2)
})

it('resolves only the changed worker in a large open project and removes its family without reads', async () => {
  const { data, api, emit } = await setup()
  api.project = vi.fn(async () => nativeProject)
  const resolve = vi.spyOn(data.orbit.projection, 'sessionName')
  const list = vi.spyOn(api, 'list').mockResolvedValue(Array.from({ length: 100 }, (_, i) =>
    ({ url: i ? url + i : url, source: 'manual' as const })))
  act(() => { requestOpenLink(projectUrl) })
  const dialog = within(await screen.findByRole('dialog', { name: 'Related work' }))
  expect(dialog.getByText('Sessions · 100')).toBeVisible()
  expect(resolve).toHaveBeenCalledTimes(100)
  const child = url + 'child'
  await emit({ kind: 'sessionProjects', url: child, projectIds: [projectId], members: [{ url: child, role: 'worker' }] })
  expect(dialog.getByText('Delegated work')).toBeVisible()
  expect(dialog.getByText('Sessions · 101')).toBeVisible()
  await emit({ kind: 'sessionProjects', url, projectIds: [projectId],
    members: [{ url, role: 'removed' }, { url: child, role: 'removed' }] })
  expect(dialog.getByText('Sessions · 99')).toBeVisible()
  expect(dialog.queryByText('Delegated work')).toBeNull()
  expect(list).toHaveBeenCalledExactlyOnceWith(projectUrl)
  expect(resolve).toHaveBeenCalledTimes(101)
})

it.each([false, true])('keeps controls live when a worker precedes its board row (joins directly: %s)', async direct => {
  const { api, emit, data } = await setup()
  api.project = vi.fn(async () => nativeProject)
  const child = url + 'new'
  const row = data.orbit.projection
  let revision = 0
  Object.defineProperty(row, 'nameRevision', { get: () => revision })
  let ready = false
  let publish: (() => void) | undefined
  const unsubscribe = vi.fn()
  row.subscribe = fn => { publish = fn; return unsubscribe }
  row.sessionName = session => session.ref === 'example' ? 'Parent' : ready ? 'New worker' : null
  const lookup = deferred<boolean>()
  const check = vi.spyOn(data.bridge, 'isDismissedSessionLink').mockReturnValue(lookup.promise)
  const list = vi.spyOn(api, 'list').mockResolvedValue([{ url, source: 'manual' }])
  act(() => { requestOpenLink(projectUrl) })
  const dialog = within(await screen.findByRole('dialog'))
  const parent = dialog.getByRole('button', { name: 'Parent' })
  const mutated = vi.fn()
  const changes = new MutationObserver(mutated)
  changes.observe(parent, { attributes: true, attributeFilter: ['disabled'] })
  await emit({ kind: 'sessionProjects', url: child, projectIds: [projectId], members: [{ url: child, role: 'worker' }] })
  expect(parent).toBeEnabled()
  await act(async () => lookup.resolve(false))
  expect(dialog.getByText('Unavailable item')).toBeVisible()
  if (direct) {
    await emit({ kind: 'sessionProjects', url: child, projectIds: [projectId], members: [{ url: child, role: 'member' }] })
    expect(dialog.queryByText('Delegated work')).toBeNull()
  }
  ready = true
  act(() => publish!())
  expect(dialog.getByText('Unavailable item')).toBeVisible()
  revision++
  act(() => publish!())
  expect(dialog.getByRole('button', { name: 'New worker' })).toBeEnabled()
  expect(unsubscribe).toHaveBeenCalledTimes(direct ? 2 : 1)
  expect(mutated).not.toHaveBeenCalled()
  expect(changes.takeRecords()).toHaveLength(0)
  changes.disconnect()
  expect(check.mock.calls).toEqual(direct ? [[child], [child]] : [[child]])
  expect(list).toHaveBeenCalledExactlyOnceWith(projectUrl)
})

it('retains membership changes deferred behind an in-flight lookup when hidden', async () => {
  const { data, api, emit } = await setup()
  api.project = vi.fn(async () => nativeProject)
  vi.spyOn(api, 'list').mockResolvedValue([{ url, source: 'manual' }])
  act(() => { requestOpenLink(projectUrl) })
  const dialog = within(await screen.findByRole('dialog'))
  const lookup = deferred<boolean>()
  data.orbit.projection.sessionName = session => session.ref === 'example' ? 'Sample session' : null
  vi.spyOn(data.bridge, 'isDismissedSessionLink').mockReturnValueOnce(lookup.promise)
  const other = url + 'other'
  await emit({ kind: 'sessionProjects', url: other, projectIds: [projectId], members: [{ url: other, role: 'member' }] })
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  onTestFinished(() => hidden.mockRestore())
  await emit({ kind: 'sessionProjects', url, projectIds: [projectId], members: [{ url, role: 'removed' }] })
  await act(async () => lookup.resolve(false))
  expect(dialog.getByText('Sample session')).toBeVisible()
  data.orbit.projection.sessionName = () => 'Other session'
  hidden.mockReturnValue(false)
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(dialog.getByRole('button', { name: 'Other session' })).toBeEnabled()
  expect(dialog.queryByText('Sample session')).toBeNull()
})

it('preserves an in-flight task link when a project membership changes', async () => {
  const { api, emit, task } = await setup()
  api.project = vi.fn(async () => nativeProject)
  act(() => { requestOpenLink(projectUrl) })
  const dialog = within(await screen.findByRole('dialog'))
  const key = await api.key(task)
  const lookup = deferred<string | null>()
  vi.spyOn(api, 'key').mockReturnValueOnce(lookup.promise)
  const change = vi.spyOn(api, 'change')
  fireEvent.change(dialog.getByLabelText('Find work'), { target: { value: task } })
  fireEvent.click(dialog.getByRole('button', { name: 'Link task' }))
  await emit({ kind: 'sessionProjects', url, projectIds: [projectId], members: [{ url, role: 'member', source: 'agent' }] })
  await act(async () => lookup.resolve(key))
  await waitFor(() => expect(change).toHaveBeenCalledExactlyOnceWith(projectUrl, task, 'link'))
  expect(await dialog.findByRole('button', { name: 'Sample session' })).toBeEnabled()
  expect(dialog.getByText('Agent')).toBeVisible()
})

it('updates an open worker when its parent leaves the project', async () => {
  const { api, emit } = await setup()
  api.project = vi.fn(async () => nativeProject)
  const list = vi.spyOn(api, 'list').mockResolvedValue([{ url: projectUrl, label: 'Parent project' }])
  act(() => { showLinks({ url }) })
  const dialog = within(await screen.findByRole('dialog', { name: 'Related work' }))
  expect(dialog.getByText('Parent project')).toBeVisible()
  list.mockResolvedValue([])
  await emit({ kind: 'sessionProjects', url: url + 'parent', projectIds: [projectId],
    members: [{ url, role: 'removed' }] })
  expect(dialog.queryByText('Parent project')).toBeNull()
  expect(list.mock.calls).toEqual([[url], [url]])
})

it('explains the first connection, then yields to search and connected work', async () => {
  const { task, name } = await setup()
  const { writeText } = mockClipboard()
  act(() => { showLinks({ url }) })
  const panel = await screen.findByRole('dialog', { name: 'Related work' })
  expect(panel).toHaveAccessibleDescription(/Connect this session to other sessions, tasks, meetings, or sites/)
  const dialog = within(panel)
  const input = dialog.getByPlaceholderText('Search for related work or paste an Orbit link')
  expect(input).toHaveFocus()
  expect(dialog.getByText('Nothing connected yet')).toBeVisible()
  expect(dialog.getByText(/where you first discussed/)).toBeVisible()
  fireEvent.change(input, { target: { value: task } })
  expect(dialog.queryByText('Nothing connected yet')).toBeNull()
  fireEvent.click(dialog.getByRole('button', { name: 'Link task' }))
  const unlink = await dialog.findByRole('button', { name: 'Unlink ' + name })
  expect(dialog.queryByText('Nothing connected yet')).toBeNull()
  fireEvent.click(dialog.getByRole('button', { name: 'Copy Orbit Link' }))
  await dialog.findByText('Copied')
  expect(writeText).toHaveBeenCalledExactlyOnceWith(url)
  fireEvent.click(unlink)
  await dialog.findByText('Nothing connected yet')
})

it('describes Plan blocks without calling them meetings', async () => {
  await setup()
  const start = Date.parse('2026-04-01T13:00Z')
  act(() => { showLinks({ kind: 'meeting', objectKey: 'plan-focus-' + start }) })
  const panel = await screen.findByRole('dialog', { name: 'Related work' })
  expect(panel).toHaveAccessibleDescription(/Connect related sessions/)
  expect(within(panel).getByText(/notes or decisions/)).toBeVisible()
})

it('presents one result per object and keeps recorded facts after unlinking an explicit pair', async () => {
  const { api, task, name, navigate } = await setup()
  const stored = api.list
  const list = vi.spyOn(api, 'list').mockImplementation(async url => [
    ...await stored(url), { url: task, label: 'Created' }, { url: task, label: 'Sent task' },
  ])
  await api.change(url, task, 'link')
  const key = vi.spyOn(api, 'key')
  act(() => { showLinks({ url }) })
  const dialog = within(await screen.findByRole('dialog'))
  expect(dialog.getByText('Tasks · 1')).toBeVisible()
  expect(dialog.getByText('Created · Sent task · Manual')).toBeVisible()
  expect(key).toHaveBeenCalledExactlyOnceWith(task)
  fireEvent.click(dialog.getByRole('button', { name: 'Unlink ' + name }))
  await waitFor(() => expect(dialog.queryByRole('button', { name: /Unlink/ })).toBeNull())
  expect(dialog.getByText('Created · Sent task')).toBeVisible()
  expect(list).toHaveBeenCalledTimes(2)
  fireEvent.click(dialog.getByText(name))
  await waitFor(() => expect(navigate).toHaveBeenCalledOnce())
})

it('allows a durable manual link to a related task even after the task is reassigned', async () => {
  const { api, task, name } = await setup()
  const list = api.list
  let related = true
  vi.spyOn(api, 'list').mockImplementation(async address => related ? [{ url: task, label: 'Sent task' }] : list(address))
  act(() => { showLinks({ url }) })
  const dialog = within(await screen.findByRole('dialog'))
  fireEvent.change(dialog.getByLabelText('Find work'), { target: { value: task } })
  related = false
  fireEvent.click(dialog.getByRole('button', { name: 'Link task' }))
  await dialog.findByRole('button', { name: 'Unlink ' + name })
  expect(await list(url)).toEqual([{ url: task, source: 'manual' }])
})

it('refreshes only the affected meeting and closes a stale editor after a native ID moves', async () => {
  const { data, api, emit } = await setup()
  const meeting = { id: 'demo', title: 'Demo' }
  const origin = await api.address('meeting', meeting.id)
  const replacement = 'orbit://session/codex/next'
  data.meetings = [meeting]
  await api.change(url, origin, 'link')
  const list = vi.spyOn(api, 'list')
  render(<MeetingLinks data={data} meeting={meeting} />)
  await screen.findByRole('button', { name: 'Sample session' })
  act(() => { showLinks({ url }) })
  await screen.findByRole('dialog')
  list.mockClear()
  await emit({ kind: 'sessionLinksMoved', previous: replacement, replacement: replacement + '2', neighbors: [] })
  expect(list).not.toHaveBeenCalled()
  expect(screen.getByRole('dialog')).toBeVisible()
  await api.change(url, origin, 'unlink')
  await api.change(replacement, origin, 'link')
  data.orbit.projection.sessionName = () => null
  await emit({ kind: 'sessionLinksMoved', previous: url, replacement, neighbors: [origin] })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(list).toHaveBeenCalledExactlyOnceWith(origin)
  const open = vi.spyOn(data.bridge, 'openLink')
  fireEvent.click(screen.getByRole('button', { name: 'Sample session' }))
  await waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith(replacement, null))
})

it('cancels a pending add when a session moves during the destination lookup', async () => {
  const { api, emit, task, data } = await setup()
  const change = vi.spyOn(api, 'change')
  const key = deferred<string>()
  vi.spyOn(api, 'key').mockReturnValueOnce(key.promise)
  act(() => { showLinks({ url }) })
  const dialog = within(await screen.findByRole('dialog'))
  fireEvent.change(dialog.getByLabelText('Find work'), { target: { value: task } })
  fireEvent.click(dialog.getByRole('button', { name: 'Link task' }))
  expect(api.key).toHaveBeenCalledExactlyOnceWith(task)
  await emit({ kind: 'sessionLinksMoved', previous: url, replacement: url + '2', neighbors: [] })
  expect(screen.queryByRole('dialog')).toBeNull()
  await act(async () => { key.resolve(data.orbit.todos[0].id) })
  expect(change).not.toHaveBeenCalled()
})

it('keeps a replacement clickable before the first label or the board row arrives', async () => {
  const { api, emit, data } = await setup()
  const meeting = { id: 'demo', title: 'Demo' }
  const origin = await api.address('meeting', meeting.id)
  const replacement = 'orbit://session/codex/next'
  const pending = deferred<Awaited<ReturnType<typeof api.list>>>()
  const list = vi.spyOn(api, 'list').mockReturnValueOnce(pending.promise)
  data.orbit.projection.sessionName = () => null
  render(<MeetingLinks data={data} meeting={meeting} />)
  await waitFor(() => expect(list).toHaveBeenCalledOnce())
  await api.change(replacement, origin, 'link')
  await emit({ kind: 'sessionLinksMoved', previous: url, replacement, neighbors: [origin] })
  await act(async () => pending.resolve([{ url, source: 'manual' }]))
  expect(screen.getByRole('button', { name: /session next/ })).toBeEnabled()
  expect(list).toHaveBeenCalledTimes(2)
  await act(async () => { window.dispatchEvent(new CustomEvent(LINKS_CHANGED, { detail: [origin] })) })
  expect(list).toHaveBeenCalledTimes(3)
  expect(screen.getByRole('button', { name: /session next/ })).toBeEnabled()
})

it('clears a previous account title immediately even when the next read is delayed', async () => {
  const { api, data, emit } = await setup()
  const meeting = { id: 'demo', title: 'Demo' }
  const origin = await api.address('meeting', meeting.id)
  const site = await api.address('site', 'chatgpt-sites:guide')
  await api.change(origin, site, 'link')
  const pending = deferred<null>()
  api.site = vi.fn().mockResolvedValueOnce({ key: 'chatgpt-sites:guide', title: 'Old account' }).mockReturnValue(pending.promise)
  render(<MeetingLinks data={data} meeting={meeting} />)
  await screen.findByText('Old account')
  await emit({ kind: 'sites', accountChanged: true })
  expect(screen.queryByText('Old account')).toBeNull()
  await act(async () => pending.resolve(null))
  expect(screen.getByText('Unavailable item')).toBeVisible()
})

it('invalidates an unfinished site lookup when the account changes', async () => {
  const { api, data, emit } = await setup()
  const meeting = { id: 'demo', title: 'Demo' }
  const origin = await api.address('meeting', meeting.id)
  const site = await api.address('site', 'chatgpt-sites:guide')
  await api.change(origin, site, 'link')
  const pending = deferred<{ key: string; title: string }>()
  api.site = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(null)
  render(<MeetingLinks data={data} meeting={meeting} />)
  await waitFor(() => expect(api.site).toHaveBeenCalledOnce())
  await emit({ kind: 'sites', accountChanged: true })
  await act(async () => pending.resolve({ key: 'chatgpt-sites:guide', title: 'Old account' }))
  expect(screen.queryByText('Old account')).toBeNull()
  expect(api.site).toHaveBeenCalledTimes(2)
  expect(screen.getByText('Unavailable item')).toBeVisible()
})

it('drops the open picker and its cached titles when the site account changes', async () => {
  const { emit } = await setup()
  act(() => { showLinks({ url }) })
  await screen.findByRole('dialog')
  await emit({ kind: 'sites' })
  expect(screen.getByRole('dialog')).toBeVisible()
  await emit({ kind: 'sites', accountChanged: true })
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('reviews only exact links from a finished reply on demand and persists only the chosen pair', async () => {
  const { api, data, task, name } = await setup()
  const thread = vi.spyOn(data.bridge.sessions, 'thread')
  const current = await data.bridge.sessions.thread({ type: 'run', id: 'p1' })
  thread.mockClear()
  const list = vi.spyOn(api, 'list')
  const change = vi.spyOn(api, 'change')
  const message = { kind: 'assistant' as const, text: 'See [proposal](' + task + ') ' + task, id: 'a', at: null }
  render(<SessionCopyActions data={{ ...current, working: false, answerComplete: true, sessionLink: url, thread: { items: [message] } }} />)
  expect(list).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Related work' }))
  const dialog = within(await screen.findByRole('dialog'))
  expect(change).not.toHaveBeenCalled()
  expect(dialog.queryByText('Nothing connected yet')).toBeNull()
  expect(list).toHaveBeenCalledExactlyOnceWith(url)
  fireEvent.click(dialog.getByRole('button', { name: 'Link task · ' + name }))
  await dialog.findByRole('button', { name: 'Unlink ' + name })
  expect(change).toHaveBeenCalledExactlyOnceWith(url, task, 'link')
  expect(dialog.queryByText('From the latest reply')).toBeNull()
  expect(thread).not.toHaveBeenCalled()
})

it('rejects URL prefixes, unregistered destinations and adjacent commands', () => {
  expect(replyLinks('orbit://task/a?x orbit://task/a/more orbit://project/b https://host/orbit://task/a orbit://task/ok_.')).toEqual(['orbit://task/ok_'])
})

it('requests only the linked agent and site without listing other sites', async () => {
  const { data, api } = await setup()
  const list = vi.fn(async () => ({ drafts: [] }))
  Object.assign(data.bridge, { portable: { list } })
  const sites = vi.spyOn(data.bridge.sites, 'list')
  api.site = vi.fn(async key => ({ key, title: 'Notebook' }))
  const resolve = lookup(data)
  await resolve({ kind: 'agent', objectKey: 'one' })
  expect(list).toHaveBeenCalledExactlyOnceWith(['one'], 'status')
  expect((await resolve({ kind: 'site', objectKey: 'claude-artifacts:A' }))?.name).toBe('Notebook')
  expect(api.site).toHaveBeenCalledExactlyOnceWith('claude-artifacts:A')
  expect(sites).not.toHaveBeenCalled()
})

it('looks up dismissed sessions only on board misses', async () => {
  const { data } = await setup()
  const check = vi.spyOn(data.bridge, 'isDismissedSessionLink').mockResolvedValue(true)
  const resolve = lookup(data)
  expect((await resolve({ url }))?.name).toBe('Sample session')
  expect(check).not.toHaveBeenCalled()
  data.orbit.projection.sessionName = () => null
  expect((await resolve({ url }))?.name).toContain('example')
  expect(check).toHaveBeenCalledExactlyOnceWith(url)
})

it('stops resolving a previous moment after its pending list arrives', async () => {
  const { api, data, task } = await setup()
  const pending = deferred<Awaited<ReturnType<typeof api.list>>>()
  const list = vi.spyOn(api, 'list').mockReturnValueOnce(pending.promise)
  const key = vi.spyOn(api, 'key')
  const view = render(<MeetingLinks data={data} meeting={{ id: 'earlier', title: 'Earlier' }} />)
  await waitFor(() => expect(list).toHaveBeenCalledOnce())
  view.rerender(<MeetingLinks data={data} meeting={{ id: 'later', title: 'Later' }} />)
  await act(async () => pending.resolve([{ url: task, source: 'manual' }]))
  expect(key).not.toHaveBeenCalled()
})

it('merges a task added while an earlier label is loading without restarting the list', async () => {
  const { api, data, task } = await setup()
  const meeting = { id: 'review', title: 'Review' }
  const origin = await api.address('meeting', meeting.id)
  await api.change(origin, task, 'link')
  const title = deferred<string | null>()
  const resolve = vi.spyOn(api, 'task').mockReturnValueOnce(title.promise)
  const list = vi.spyOn(api, 'list')
  render(<MeetingLinks data={data} meeting={meeting} />)
  await waitFor(() => expect(resolve).toHaveBeenCalledOnce())
  await act(async () => { await linkCreatedWork(api, origin, 'orbit://task/new', 'New item') })
  await act(async () => title.resolve('Prior item'))
  expect(screen.getByText('Prior item')).toBeVisible()
  expect(screen.getByText('New item')).toBeVisible()
  expect(list).toHaveBeenCalledOnce()
  expect(resolve).toHaveBeenCalledOnce()
})
