import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { expect, it, vi } from 'vitest'
import * as icons from '../../src/renderer/board/status'
import { createBoardProjection } from '../../src/renderer/board/boardProjection'
import { Covered } from '../../src/renderer/state/covered'
import { Row, type PanelRow } from '../../src/renderer/thread/ConversationPanel'
import { SessionSubagents } from '../../src/renderer/thread/SubagentsPanel'
import type { NativeProject, ProjectEdit, SessionProjects } from '../../src/shared/linkedWork'
import { sessionLink } from '../../src/shared/orbitLinks'
import type { ChangeEvent, OrbitBridge } from '../../src/shared/types'
import { mockClipboard, outsideRow } from './helpers'
import { sessionPaneWidth } from './sessionPaneWidth'

const link = (id: string) => sessionLink('claude', id)
const page = (projects: SessionProjects['projects'], urls: string[] = [], more = false): SessionProjects => ({ projects, urls, more })
const native = (suffix: string, name: string): NativeProject => {
  const id = `local_10000000-2000-4000-8000-00000000000${suffix}`
  return { id, name, url: 'orbit://project/' + id }
}
const entry = (project: NativeProject) => ({ id: project.id, name: project.name, context: [], native: project })
const audit = { ...entry(native('4', 'Winter audit')), context: ['Atlas', 'Editor'] }
const access = entry(native('5', 'Keyboard access'))
const atlas = native('1', 'Atlas launch')
const winter = native('2', 'Winter release')
const linearUrl = 'https://linear.app/example/project/winter-release-ab0123'
const dialog = () => within(screen.getByRole('dialog'))
const action = (name: string) => fireEvent.click(dialog().getByRole('button', { name }))
const openProjects = () => fireEvent.click(screen.getByRole('button', { name: 'Project actions' }))

function setup(read: (url: string, id?: string, offset?: number) => Promise<SessionProjects>, solo = false) {
  const board = createBoardProjection(Date.now(), true)
  const child = (id: string, parentId?: string) => outsideRow({ id, title: 'Session ' + id, parentId })
  const rows = [child('origin'), child('second'), child('third'), child('one', 'second'), child('two', 'third'), child('elsewhere')]
  if (!solo) rows.push(child('worker', 'origin'))
  board.updateRows('outside', rows, undefined, Date.now())
  const listeners = new Set<(event: ChangeEvent) => void>()
  const projects = vi.fn(read)
  const bridge = {
    links: { projects },
    sessions: { providerActivity: async () => ({ agents: [], jobs: [] }) },
    onChange(callback: (event: ChangeEvent) => void) {
      listeners.add(callback)
      return () => listeners.delete(callback)
    },
  } as unknown as OrbitBridge
  const emit = (url: string, id: string) => act(() => {
    for (const listener of listeners) listener({ kind: 'sessionProjects', url, projectIds: [id], members: [{ url, role: 'member' }] })
  })
  const visit = vi.fn()
  const show = vi.fn()
  function View({ id = 'origin', hidden = false, closed = false, initialProjectId = '' }) {
    const [open, setOpen] = useState<boolean | null>(closed ? false : null)
    const family = board.familyOf(id)!
    return <Covered.Provider value={hidden}>
      <SessionSubagents bridge={bridge} session={{ type: 'outside', id }} provider="claude"
        sidebarOpen={open} onSidebarOpenChange={setOpen} topSession={family} sides={family.children}
        activeSideId={family.row.id === id ? null : id} initialProjectId={initialProjectId} projectBoard={board} onProjectSession={visit} onShowSession={show}>
        {() => <textarea aria-label="Draft" />}
      </SessionSubagents>
    </Covered.Provider>
  }
  return { View, projects, visit, show, emit, board, rows, bridge, notify: (event: ChangeEvent) => act(() => {
    for (const listener of listeners) listener(event)
  }) }
}

it('keeps the parent project across workers, ignores topic updates and switches only among saved memberships', async () => {
  const saved = { ...winter, linearUrl }
  const topic = { id: 'audit', name: saved.name, context: ['Atlas'] }
  const another = { ...topic, id: 'other', context: [] }
  let direct = false
  const { View, projects, notify, emit } = setup(async (url, id) => id ? page([])
    : page(url === link('origin') ? [entry(saved), topic, another] : direct ? [entry(atlas)] : [another]))
  const { rerender } = render(<View />)
  await screen.findByText(winter.name)
  rerender(<View id="worker" />)
  await waitFor(() => expect(projects).toHaveBeenCalledTimes(3))
  for (const ref of ['origin', 'worker']) {
    notify({ kind: 'sessionProjects', url: link(ref), projectIds: [topic.id, another.id] })
  }
  expect(projects).toHaveBeenCalledTimes(3)
  expect(screen.getByRole('button', { name: 'Linear' })).toHaveAttribute('title', linearUrl)
  expect(screen.queryByRole('combobox', { name: 'Project' })).toBeNull()
  direct = true
  emit(link('worker'), atlas.id)
  const picker = await screen.findByRole('combobox', { name: 'Project' })
  expect(picker).toHaveValue(winter.id)
  fireEvent.change(picker, { target: { value: atlas.id } })
  expect(picker).toHaveValue(atlas.id)
  rerender(<View />)
  expect(screen.queryByRole('combobox', { name: 'Project' })).toBeNull()
  expect(screen.getByText(winter.name)).toBeVisible()
})

it('groups peer families once, keeps titles and drafts in place, and folds status groups independently', async () => {
  const { View, visit, board, rows, projects } = setup(async (_, id) => id
    ? page([], ['origin', 'worker', 'second', 'one', 'second', 'third', 'unknown'].map(link))
    : page([audit]))
  const { rerender } = render(<View />)
  const panel = within(await screen.findByRole('complementary', { name: 'Project sessions' }))
  await panel.findByText('Session second')
  expect(panel.getByText('Atlas · Editor')).toBeVisible()
  expect(panel.getAllByText('Session worker')).toHaveLength(1)
  expect(panel.getByRole('button', { name: /Other project sessions 2/ })).toBeVisible()
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'My draft' } })
  expect(panel.queryByRole('button', { name: /Expand Session|Collapse Session/ })).toBeNull()
  fireEvent.click(panel.getByRole('button', { name: 'Idle 1' }))
  expect(panel.queryByText('Session worker')).toBeNull()
  expect(panel.getByText('Session one')).toBeVisible()
  fireEvent.click(panel.getByText('Session two'))
  expect(visit).toHaveBeenCalledWith({ type: 'outside', id: 'two' })
  expect(screen.getByRole('textbox')).toHaveValue('My draft')
  const count = projects.mock.calls.length
  const title = panel.getByText('Session third')
  const update = (id: string) => act(() => {
    const changed = rows.map(row => row.id === id ? { ...row, title: 'Revised ' + id } : row)
    board.updateRows('outside', changed, new Set([id]), Date.now())
  })
  update('elsewhere')
  update('second')
  expect(panel.getByText('Revised second')).toBeVisible()
  expect(panel.getByText('Session third')).toBe(title)
  expect(projects).toHaveBeenCalledTimes(count)
  rerender(<View id="worker" />)
  expect(panel.getByText('Winter audit')).toBeVisible()
  expect(panel.getByText('Session two')).toBeVisible()
})

it('resolves a matching worker to its parent once without duplicating the open family', async () => {
  const { View } = setup(async (_, id) => id ? page([], [link('worker'), link('one'), link('one')]) : page([audit]))
  render(<View />)
  await screen.findByText('Session one')
  expect(screen.getAllByText('Session one')).toHaveLength(1)
  expect(screen.getAllByText('Session origin')).toHaveLength(1)
  expect(screen.queryByText('Session third')).toBeNull()
})

it('counts scoped reads, skips closed peer lists and catches up once after being covered', async () => {
  let found = false
  const { View, projects, emit } = setup(async (_, id) => id ? page([], [link('second')]) : page(found ? [audit] : []), true)
  const { rerender } = render(<View closed />)
  await waitFor(() => expect(projects).toHaveBeenCalledTimes(1))
  expect(screen.queryByRole('complementary')).toBeNull()
  found = true
  emit(link('origin'), audit.id)
  const show = await screen.findByRole('button', { name: 'Show project sessions' })
  expect(projects).toHaveBeenCalledTimes(2)
  fireEvent.click(show)
  await screen.findByText('Session second')
  expect(projects).toHaveBeenCalledTimes(3)
  emit(link('elsewhere'), access.id)
  expect(projects).toHaveBeenCalledTimes(3)
  emit(link('third'), audit.id)
  expect(projects).toHaveBeenCalledTimes(4)
  rerender(<View hidden />)
  emit(link('origin'), audit.id)
  emit(link('third'), audit.id)
  expect(projects).toHaveBeenCalledTimes(4)
  rerender(<View />)
  await waitFor(() => expect(projects).toHaveBeenCalledTimes(6))
  found = false
  emit(link('origin'), audit.id)
  await waitFor(() => expect(screen.queryByRole('complementary')).toBeNull())
})

it('discards a late project page and pages the selected project without duplicate families', async () => {
  let finish!: (result: SessionProjects) => void
  const { View, projects } = setup(async (_, id, offset) => {
    if (!id) return page([audit, access])
    if (id === audit.id) return new Promise(resolve => { finish = resolve })
    return offset ? page([], [link('second'), link('third')]) : page([], [link('second')], true)
  }, true)
  render(<View />)
  const picker = await screen.findByRole('combobox', { name: 'Project' })
  await waitFor(() => expect(projects).toHaveBeenCalledTimes(2))
  fireEvent.change(picker, { target: { value: access.id } })
  await screen.findByText('Session second')
  await act(async () => finish(page([], [link('elsewhere')])))
  expect(screen.queryByText('Session elsewhere')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Show more' }))
  await screen.findByText('Session third')
  expect(projects).toHaveBeenLastCalledWith(link('origin'), access.id, 1)
  expect(screen.getAllByText('Session second')).toHaveLength(1)
})


it('keeps the wider view and keyboard focus when a site arrives and pauses measurements behind Settings', async () => {
  const resize = sessionPaneWidth(2560)
  const { View, bridge, notify } = setup(async () => page([]))
  const outputs = vi.fn().mockResolvedValue([])
  bridge.sites = { outputs } as unknown as OrbitBridge['sites']
  const { rerender } = render(<View />)
  await waitFor(() => expect(outputs).toHaveBeenCalledTimes(1))
  const widen = screen.getByRole('button', { name: 'Widen side sessions' })
  const layout = widen.closest<HTMLElement>('[data-panel]')!
  widen.focus()
  fireEvent.click(widen)
  outputs.mockResolvedValue([{ title: 'Guide', url: 'https://demo.chatgpt.site/', source: link('worker') }])
  notify({ kind: 'sites' })
  expect(await screen.findByRole('button', { name: 'Hide session details' })).toHaveFocus()
  expect(layout.style.getPropertyValue('--session-panel')).toBe('720px')
  rerender(<View hidden />)
  const write = vi.spyOn(layout.style, 'setProperty')
  expect(resize(1648)).toBe(0)
  expect(resize(1608)).toBe(0)
  expect(write).not.toHaveBeenCalled()
  rerender(<View />)
  expect(write).toHaveBeenCalledExactlyOnceWith('--session-panel', '600px')
  write.mockRestore()
})

it('opens sites separately from source messages without a project and counts hidden refreshes', async () => {
  const { View, bridge, visit, notify } = setup(async () => page([]))
  const url = 'https://demo.chatgpt.site/'
  const outputs = vi.fn(async () => [
    { title: 'Guide', url, source: link('worker'), snippet: url },
    { title: 'Map', url: 'https://claude.ai/artifact/map', key: 'map', source: link('origin') },
  ])
  const open = vi.fn()
  bridge.sites = { outputs, open } as unknown as OrbitBridge['sites']
  bridge.openExternal = vi.fn(async () => {})
  const { rerender } = render(<View />)
  fireEvent.click(await screen.findByRole('button', { name: 'Open Guide in browser' }))
  expect(bridge.openExternal).toHaveBeenCalledWith(url)
  expect(visit).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Go to message for Guide' }))
  expect(visit).toHaveBeenCalledWith({ type: 'outside', id: 'worker' }, { role: 'assistant', snippet: url, siteUrl: url })
  fireEvent.click(screen.getByRole('button', { name: 'Open Map in browser' }))
  expect(open).toHaveBeenCalledWith('map')
  fireEvent.click(screen.getByRole('button', { name: 'Open source session for Map' }))
  expect(visit).toHaveBeenLastCalledWith({ type: 'outside', id: 'origin' }, undefined)
  rerender(<View hidden />)
  notify({ kind: 'sites' })
  notify({ kind: 'sites' })
  expect(outputs).toHaveBeenCalledTimes(1)
  rerender(<View />)
  await waitFor(() => expect(outputs).toHaveBeenCalledTimes(2))
  expect(outputs).toHaveBeenLastCalledWith([link('origin'), link('worker')], [])
})

it('creates and selects a project from the solo rail while preserving the draft', async () => {
  let found: SessionProjects['projects'] = []
  const { View, bridge, emit, projects } = setup(async (_, id) => id ? page([], [link('second')]) : page(found), true)
  const created = { ...winter, linearUrl }
  const editProject = vi.fn(async () => {
    found = [entry(atlas), entry(created)]
    emit(link('origin'), created.id)
    return created
  })
  const projectList = vi.fn()
  Object.assign(bridge.links!, { editProject, projectList })
  render(<View />)
  await waitFor(() => expect(projects).toHaveBeenCalledExactlyOnceWith(link('origin'), undefined, 0))
  expect(screen.queryByRole('complementary')).toBeNull()
  const draft = screen.getByRole('textbox', { name: 'Draft' })
  fireEvent.change(draft, { target: { value: 'Draft stays here' } })
  openProjects()
  action('Create project')
  fireEvent.change(dialog().getByRole('textbox', { name: 'Project name' }), { target: { value: ' Winter release ' } })
  fireEvent.change(dialog().getByRole('textbox', { name: 'Linear project link (optional)' }), { target: { value: linearUrl } })
  action('Create project')
  const panel = within(await screen.findByRole('complementary', { name: 'Project sessions' }))
  expect(panel.getByRole('combobox', { name: 'Project' })).toHaveValue(created.id)
  await panel.findByText('Session second')
  expect(editProject).toHaveBeenCalledExactlyOnceWith(link('origin'), { action: 'create', name: created.name, linearUrl })
  expect(projects.mock.calls).toEqual([[link('origin'), undefined, 0], [link('origin'), undefined, 0], [link('origin'), created.id, 0]])
  expect(projectList).not.toHaveBeenCalled()
  expect(draft).toHaveValue('Draft stays here')
})

it('targets a child for pasted joins and leaves the explicit membership named in the action', async () => {
  let childProject = false
  const { View, bridge, emit, projects } = setup(async (url, id) => id ? page([])
    : page(url === link('origin') || childProject ? [entry(atlas)] : []))
  const editProject = vi.fn(async (url: string, edit: ProjectEdit) => {
    childProject = edit.action === 'join'
    emit(url, atlas.id)
    return atlas
  })
  const projectList = vi.fn()
  Object.assign(bridge.links!, { editProject, projectList })
  render(<View id="worker" />)
  const panel = within(await screen.findByRole('complementary', { name: 'Project sessions' }))
  expect(panel.getByText(atlas.name)).toBeVisible()
  openProjects()
  expect(dialog().getByText('Current session · Session worker')).toBeVisible()
  expect(dialog().getByText('Parent session · Session origin')).toBeVisible()
  expect(dialog().getByRole('button', { name: 'Leave project for parent session' })).toBeVisible()
  expect(dialog().queryByRole('button', { name: 'Leave project for current session' })).toBeNull()
  action('Join project')
  const input = dialog().getByRole('textbox', { name: /Find a project/ })
  fireEvent.change(input, { target: { value: link('origin') } })
  expect(dialog().getByRole('button', { name: 'Join project' })).toBeDisabled()
  fireEvent.change(input, { target: { value: ` ${atlas.url} ` } })
  action('Join project')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(editProject).toHaveBeenLastCalledWith(link('worker'), { action: 'join', projectUrl: atlas.url })
  openProjects()
  action('Leave project for current session')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(editProject).toHaveBeenLastCalledWith(link('worker'), { action: 'leave', projectUrl: atlas.url })
  expect(panel.getByText(atlas.name)).toBeVisible()
  expect(projectList).not.toHaveBeenCalled()
  expect(projects.mock.calls.filter(([url, id]) => url === link('origin') && id === undefined)).toHaveLength(1)
  expect(projects.mock.calls.filter(([url, id]) => url === link('worker') && id === undefined)).toHaveLength(3)
})

it('keeps the child create form on a validation failure and selects the result on success', async () => {
  let childProject = false
  const { View, bridge, emit } = setup(async (url, id) => id ? page([])
    : page(url === link('origin') ? [entry(atlas)] : childProject ? [entry(winter)] : []))
  const editProject = vi.fn(async (_url: string, _edit: ProjectEdit) => winter)
    .mockRejectedValueOnce(new Error("Error invoking remote method 'orbit:links:editProject': Error: Use an existing Linear project URL."))
    .mockImplementationOnce(async url => {
      childProject = true
      emit(url, winter.id)
      return winter
    })
  Object.assign(bridge.links!, { editProject })
  render(<View id="worker" />)
  await screen.findByText(atlas.name)
  openProjects()
  action('Create project')
  const name = dialog().getByRole('textbox', { name: 'Project name' })
  const url = dialog().getByRole('textbox', { name: 'Linear project link (optional)' })
  fireEvent.change(name, { target: { value: winter.name } })
  fireEvent.change(url, { target: { value: 'https://example.test/project' } })
  action('Create project')
  expect(await dialog().findByRole('alert')).toHaveTextContent(/^Use an existing Linear project URL\.$/)
  expect(name).toHaveValue(winter.name)
  expect(editProject).toHaveBeenCalledExactlyOnceWith(link('worker'), {
    action: 'create', name: winter.name, linearUrl: 'https://example.test/project',
  })
  fireEvent.change(url, { target: { value: '' } })
  action('Create project')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  const panel = within(screen.getByRole('complementary', { name: 'Project sessions' }))
  expect(panel.getByRole('combobox', { name: 'Project' })).toHaveValue(winter.id)
  expect(panel.queryByRole('img', { name: 'Side session' })).toBeNull()
  expect(editProject).toHaveBeenLastCalledWith(link('worker'), { action: 'create', name: winter.name })
})

it('uses the bounded picker only for a typed query and ignores superseded results', async () => {
  const { View, bridge, emit } = setup(async () => page([]), true)
  let finishOld!: (projects: NativeProject[]) => void
  const projectList = vi.fn((query: string) => query === 'atlas'
    ? new Promise<NativeProject[]>(resolve => { finishOld = resolve }) : Promise.resolve([winter]))
  const editProject = vi.fn(async (url: string) => { emit(url, winter.id); return winter })
  Object.assign(bridge.links!, { projectList, editProject })
  const { rerender } = render(<View />)
  expect(projectList).not.toHaveBeenCalled()
  openProjects()
  action('Join project')
  expect(projectList).not.toHaveBeenCalled()
  const input = dialog().getByRole('textbox', { name: /Find a project/ })
  fireEvent.change(input, { target: { value: 'atlas' } })
  await waitFor(() => expect(projectList).toHaveBeenCalledExactlyOnceWith('atlas'))
  fireEvent.change(input, { target: { value: ' winter ' } })
  fireEvent.change(input, { target: { value: 'winter' } })
  fireEvent.click(await dialog().findByRole('button', { name: winter.name }))
  await act(async () => finishOld([atlas]))
  expect(dialog().queryByRole('button', { name: atlas.name })).toBeNull()
  expect(dialog().getByRole('button', { name: winter.name })).toHaveAttribute('aria-pressed', 'true')
  rerender(<View />)
  action('Join project')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(projectList.mock.calls).toEqual([['atlas'], ['winter']])
  expect(editProject).toHaveBeenCalledExactlyOnceWith(link('origin'), { action: 'join', projectUrl: winter.url })
})

it('distinguishes same-name projects and joins only the selected identity', async () => {
  const { View, bridge, emit } = setup(async () => page([]), true)
  const twin = { ...native('3', winter.name), linearUrl }
  const editProject = vi.fn(async (url: string) => { emit(url, twin.id); return twin })
  Object.assign(bridge.links!, { projectList: async () => [winter, twin], editProject })
  render(<View />)
  openProjects()
  action('Join project')
  fireEvent.change(dialog().getByRole('textbox', { name: /Find a project/ }), { target: { value: 'Winter' } })
  const choice = await dialog().findByRole('button', { name: 'Winter release · example · 00000003' })
  expect(dialog().getByRole('button', { name: 'Winter release · 00000002' })).toHaveAttribute('title', winter.url)
  fireEvent.click(choice)
  action('Join project')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(editProject).toHaveBeenCalledExactlyOnceWith(link('origin'), { action: 'join', projectUrl: twin.url })
})

it('copies the Orbit link and changes or opens the Linear URL through the selected membership', async () => {
  let saved = winter
  const { View, bridge, projects, notify } = setup(async (url, id) => id ? page([])
    : page(url === link('origin') ? [entry(saved)] : []))
  const editProject = vi.fn(async (url: string, edit: ProjectEdit) => {
    if (edit.action !== 'bind') throw new Error('Unexpected edit')
    saved = edit.linearUrl ? { ...winter, linearUrl: edit.linearUrl } : winter
    notify({ kind: 'sessionProjects', url, projectIds: [winter.id], metadataChanged: true })
    return saved
  })
  Object.assign(bridge.links!, { editProject })
  bridge.openExternal = vi.fn(async () => {})
  const clipboard = mockClipboard()
  render(<View id="worker" />)
  await screen.findByText(winter.name)
  openProjects()
  action('Copy Orbit project link')
  expect(await dialog().findByRole('status')).toHaveTextContent('Orbit project link copied.')
  expect(clipboard.writeText).toHaveBeenCalledExactlyOnceWith(winter.url)
  action('Link Linear project')
  fireEvent.change(dialog().getByRole('textbox', { name: 'Linear project link' }), { target: { value: linearUrl } })
  action('Link Linear project')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(editProject).toHaveBeenLastCalledWith(link('origin'), { action: 'bind', projectUrl: winter.url, linearUrl })
  expect(await screen.findByRole('button', { name: 'Linear' })).toHaveAttribute('title', linearUrl)
  openProjects()
  action('Open Linear project')
  await waitFor(() => expect(dialog().getByRole('button', { name: 'Unlink Linear project' })).toBeEnabled())
  expect(bridge.openExternal).toHaveBeenCalledExactlyOnceWith(linearUrl)
  action('Unlink Linear project')
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(editProject).toHaveBeenLastCalledWith(link('origin'), { action: 'bind', projectUrl: winter.url, linearUrl: null })
  openProjects()
  expect(dialog().getByRole('button', { name: 'Link Linear project' })).toBeEnabled()
  saved = { ...winter, linearUrl }
  notify({ kind: 'sessionProjects', url: link('elsewhere'), projectIds: [atlas.id], metadataChanged: true })
  expect(projects.mock.calls.filter(([url, id]) => url === link('origin') && id === undefined)).toHaveLength(3)
  notify({ kind: 'sessionProjects', url: link('elsewhere'), projectIds: [winter.id], metadataChanged: true })
  expect(await dialog().findByRole('button', { name: 'Open Linear project' })).toBeEnabled()
  expect(projects.mock.calls.filter(([, id]) => id === winter.id)).toHaveLength(1)
  expect(projects.mock.calls.filter(([url, id]) => url === link('origin') && id === undefined)).toHaveLength(4)
  expect(projects.mock.calls.filter(([url]) => url === link('worker'))).toHaveLength(1)
})

it('keeps the Linear form tied to the project it was opened for when membership refreshes', async () => {
  let selected = winter
  const { View, bridge, emit } = setup(async (_, id) => id ? page([]) : page([entry(selected)]), true)
  const editProject = vi.fn().mockRejectedValue(new Error('Join this Orbit project before changing its link.'))
  Object.assign(bridge.links!, { editProject })
  render(<View />)
  const panel = within(await screen.findByRole('complementary', { name: 'Project sessions' }))
  openProjects()
  action('Link Linear project')
  selected = atlas
  emit(link('origin'), winter.id)
  await panel.findByText(atlas.name)
  expect(dialog().getByText(winter.name)).toBeVisible()
  fireEvent.change(dialog().getByRole('textbox', { name: 'Linear project link' }), { target: { value: linearUrl } })
  action('Link Linear project')
  expect(await dialog().findByRole('alert')).toHaveTextContent('Join this Orbit project before changing its link.')
  expect(editProject).toHaveBeenCalledExactlyOnceWith(link('origin'), { action: 'bind', projectUrl: winter.url, linearUrl })
})

it('reads linked tickets only while visible, expands exact sessions and leaves unstarted work available', async () => {
  const saved = { ...winter, linearUrl }
  const { View, bridge, visit, notify } = setup(async (_, id) => id ? page([]) : page([entry(saved)]))
  const ticket = { uuid: 'one', id: 'WIN-1', url: 'https://linear.app/example/issue/WIN-1',
    status: 'In Progress', title: 'Verify totals', parent: null, sessions: [link('second')] }
  const read = vi.fn().mockResolvedValue({ reader: 'codex', tickets: [ticket, { ...ticket, id: 'WIN-2', uuid: 'two', title: 'Publish totals',
    status: 'Backlog', sessions: [], parent: 'one' }] })
  bridge.links!.projectTickets = read
  const { rerender } = render(<View hidden />)
  expect(read).not.toHaveBeenCalled()
  rerender(<View />)
  const tickets = await screen.findByRole('tab', { name: 'Tickets' })
  expect(read).not.toHaveBeenCalled()
  fireEvent.click(tickets)
  const first = await screen.findByText('WIN-1')
  expect(read).toHaveBeenCalledTimes(1)
  expect(screen.getByText(/via Codex/)).toBeVisible()
  expect(screen.queryByText('Session second')).toBeNull()
  fireEvent.click(first)
  fireEvent.click(await screen.findByText('Session second'))
  expect(visit).toHaveBeenCalledWith({ type: 'outside', id: 'second' })
  fireEvent.click(screen.getByText('WIN-2'))
  expect(screen.getByText('Unlinked')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Start session' })).toBeVisible()
  expect(screen.getByText('Subticket of WIN-1')).toBeVisible()
  notify({ kind: 'sessionProjects', ticketUuid: 'two', url: link('third'), projectIds: [winter.id] })
  expect(await screen.findByText('Session third')).toBeVisible()
  expect(screen.queryByText('Unlinked')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Start session' })).toBeNull()
  expect(read).toHaveBeenCalledTimes(1)
  rerender(<View hidden />)
  rerender(<View />)
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
})

it('keeps drawer navigation local, loads only the requested sources and resets on project change', async () => {
  const { View, bridge, projects, emit, notify } = setup(async (_, id) => id ? page([]) : page([entry({ ...winter, linearUrl }), entry(atlas)]))
  const outputs = vi.fn().mockResolvedValue([])
  bridge.sites = { outputs } as unknown as OrbitBridge['sites']
  const read = vi.fn().mockResolvedValue({ reader: 'claude', tickets: Array.from({ length: 8 }, (_, index) => ({
    uuid: String(index), id: 'WIN-' + index, title: 'Task ' + index, status: 'Backlog', sessions: [],
  })) })
  bridge.links!.projectTickets = read
  render(<View />)
  const sessions = await screen.findByRole('tab', { name: 'Sessions' })
  const tickets = screen.getByRole('tab', { name: 'Tickets' })
  const context = screen.getByRole('tab', { name: 'Context' })
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Keep this draft' } })
  fireEvent.click(screen.getByRole('button', { name: 'Idle 1' }))
  sessions.focus()
  fireEvent.keyDown(sessions, { key: 'ArrowRight' })
  expect(tickets).toHaveFocus()
  expect(read).not.toHaveBeenCalled()
  const baseline = outputs.mock.calls.length
  const memberReads = projects.mock.calls.length
  notify({ kind: 'sites' })
  expect(outputs).toHaveBeenCalledTimes(baseline)
  fireEvent.click(tickets)
  emit(link('third'), winter.id)
  emit(link('second'), winter.id)
  expect(projects).toHaveBeenCalledTimes(memberReads)
  fireEvent.change(await screen.findByRole('searchbox'), { target: { value: 'Task 4' } })
  const issue = screen.getByText('WIN-4')
  const toggled = new Promise<void>(resolve => issue.closest('details')!.addEventListener('toggle', () => resolve(), { once: true }))
  fireEvent.click(issue)
  await act(() => toggled)
  expect(screen.getByRole('button', { name: 'Start session' })).toBeVisible()
  expect(outputs).toHaveBeenCalledTimes(baseline)
  fireEvent.click(context)
  await waitFor(() => expect(outputs).toHaveBeenCalledTimes(baseline + 1))
  expect(screen.getByRole('tabpanel', { name: 'Context' })).toHaveTextContent('Session origin · Claude')
  expect(read).toHaveBeenCalledTimes(1)
  fireEvent.click(tickets)
  expect(await screen.findByText('WIN-4')).toBeVisible()
  expect(screen.getByRole('searchbox')).toHaveValue('Task 4')
  expect(screen.getByText('WIN-4').closest('details')).toHaveAttribute('open')
  expect(read).toHaveBeenCalledTimes(1)
  fireEvent.click(sessions)
  await waitFor(() => expect(projects).toHaveBeenCalledTimes(memberReads + 1))
  expect(screen.getByRole('button', { name: 'Idle 1' })).toHaveAttribute('aria-expanded', 'false')
  fireEvent.click(context)
  fireEvent.change(screen.getByRole('combobox', { name: 'Project' }), { target: { value: atlas.id } })
  expect(sessions).toHaveAttribute('aria-selected', 'true')
  fireEvent.click(tickets)
  expect(screen.getByText('No Linear project linked.')).toBeVisible()
  expect(read).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('textbox')).toHaveValue('Keep this draft')
})

it('counts each family member once across pages and opens the exact request without treating unread output as review', async () => {
  const { View, rows, board, visit } = setup(async (_, id, offset) => id
    ? offset ? page([], [link('second'), link('third'), link('missing')]) : page([], [link('second'), link('one')], true)
    : page([entry(winter)]))
  const changed = rows.map(row => {
    if (row.id === 'one') return { ...row, managedReview: true as const }
    if (row.id === 'two') return { ...row, lastTurn: 'failed' as const }
    return row
  })
  board.updateRows('outside', changed, new Set(['one', 'two']), Date.now())
  render(<View />)
  const activity = within(await screen.findByRole('region', { name: 'Activity in visible project families' }))
  expect(await activity.findByText('4 sessions · More available · Shown families')).toBeVisible()
  fireEvent.click(activity.getByText('1 requiring attention'))
  fireEvent.click(activity.getByRole('button', { name: /Session one Review plan/ }))
  expect(visit).toHaveBeenCalledExactlyOnceWith({ type: 'outside', id: 'one' })
  fireEvent.click(screen.getByRole('button', { name: 'Show more' }))
  expect(await activity.findByText('6 sessions · Partial · Shown families')).toBeVisible()
  expect(activity.getByText('2 requiring attention')).toBeVisible()
  expect(activity.getByRole('button', { name: /Session two Run failed/ })).toBeVisible()
  expect(activity.getAllByRole('button')).toHaveLength(2)
})

it.each(['claude', 'codex', 'copilot', 'gemini'] as const)('opens a %s peer directly without loading a drawer preview', async provider => {
  const peer = sessionLink(provider, 'second')
  const { View, board, rows, bridge, notify, visit } = setup(async (_, id) => id ? page([], [peer]) : page([entry(winter)]))
  const changed = rows.map(row => row.id === 'second' ? { ...row, provider, cardKey: provider + ':second' } : row)
  board.updateRows('outside', changed, new Set(['second']), Date.now())
  const read = vi.fn()
  bridge.sessions.thread = read
  bridge.sessions.threadUpdate = read
  const unwatch = vi.fn(async () => {})
  bridge.sessions.unwatch = unwatch
  const mark = vi.fn()
  bridge.outside = { markSeen: mark } as unknown as OrbitBridge['outside']
  render(<View />)
  const draft = screen.getByRole('textbox', { name: 'Draft' })
  fireEvent.change(draft, { target: { value: 'Still here' } })
  const button = await screen.findByRole('button', { name: /^Session second/ })
  expect(screen.queryByRole('button', { name: /^Inspect / })).toBeNull()
  expect(button).not.toHaveAttribute('aria-expanded')
  expect(button).not.toHaveTextContent(/Claude|ChatGPT|Gemini|Copilot/)
  expect(button.closest('li')?.querySelectorAll('button')).toHaveLength(1)
  fireEvent.click(button)
  expect(visit).toHaveBeenCalledExactlyOnceWith({ type: 'outside', id: 'second' })
  notify({ kind: 'thread', key: 'outside:second' })
  notify({ kind: 'outside', outsideIds: ['elsewhere'] })
  await act(async () => {})
  expect(read).not.toHaveBeenCalled()
  expect(unwatch).not.toHaveBeenCalled()
  expect(mark).not.toHaveBeenCalled()
  expect(draft).toHaveValue('Still here')
  expect(screen.queryByRole('region', { name: 'Session inspection' })).toBeNull()
})

it('keeps unchanged peer buttons stable when a member of another family updates', async () => {
  const { View, board, rows, visit } = setup(async (_, id) => id ? page([], [link('second'), link('third')]) : page([entry(winter)]))
  const before = rows.map(row => row.id === 'one' ? { ...row, seenAt: row.lastActivityAt } : row)
  board.updateRows('outside', before, new Set(['one']), Date.now())
  const iconsRendered = vi.spyOn(icons, 'StatusIcon')
  try {
    render(<View />)
    const idle = await screen.findByRole('button', { name: /^Session one .*Idle/ })
    const idleRenders = () => iconsRendered.mock.calls.filter(([props]) => props.status === 'ready').length
    expect(idleRenders()).toBeGreaterThan(0)
    iconsRendered.mockClear()
    const after = before.map(row => row.id === 'two' ? { ...row, title: 'Recheck totals' } : row)
    act(() => board.updateRows('outside', after, new Set(['two']), Date.now()))
    expect(screen.getByText('Recheck totals')).toBeVisible()
    expect(idleRenders()).toBe(0)
    fireEvent.click(idle)
    expect(visit).toHaveBeenCalledExactlyOnceWith({ type: 'outside', id: 'one' })
  } finally {
    iconsRendered.mockRestore()
  }
})

it('skips unchanged session buttons on age ticks and updates the changed label', () => {
  const title = vi.fn(() => 'Review totals')
  const row: PanelRow = { id: 'one', get title() { return title() }, look: 'ready', lastActivityAt: new Date(0).toISOString(), latestLine: null }
  const onOpen = vi.fn()
  const list = (now: number) => <ul><Row row={row} open={false} now={now} onOpen={onOpen} /></ul>
  const { rerender } = render(list(60_000))
  expect(screen.getByText('1m ago')).toBeVisible()
  title.mockClear()
  rerender(list(90_000))
  expect(title).not.toHaveBeenCalled()
  rerender(list(120_000))
  expect(screen.getByText('2m ago')).toBeVisible()
  const working: PanelRow = { ...row, session: outsideRow({ id: 'one' }), look: 'working', status: 'Working', latestLine: 'Checking totals' }
  rerender(<ul><Row row={working} open={false} now={120_000} onOpen={onOpen} /></ul>)
  expect(screen.getByRole('button', { name: /Review totals Working/ })).toHaveAccessibleDescription('Checking totals')
})

it('opens children and parents in the conversation with an inline ticket and distinct unread and idle icons', async () => {
  const { View, show, board, rows } = setup(async (_, id) => id ? page([]) : page([entry(winter)]))
  const ticket = { id: 'WIN-1', url: 'https://linear.app/example/issue/WIN-1', title: 'Review', description: null,
    status: null, statusType: null, updatedAt: null }
  const changed = rows.map(row => row.id === 'worker' ? { ...row, tickets: [ticket] } : row)
  board.updateRows('outside', changed, new Set(['worker']), Date.now())
  const { rerender } = render(<View />)
  await screen.findByRole('tab', { name: 'Sessions' })
  const worker = () => screen.getByRole('button', { name: /^Session worker/ })
  expect(worker()).toHaveTextContent('WIN-1')
  expect(worker()).toHaveAccessibleName(/Unread/)
  expect(worker().querySelector('svg')).toHaveClass('lucide-circle-dot')
  fireEvent.click(worker())
  expect(show).toHaveBeenCalledExactlyOnceWith('worker')
  rerender(<View id="worker" />)
  expect(worker()).toHaveAttribute('aria-current', 'true')
  act(() => board.updateRows('outside', changed.map(row => row.id === 'worker'
    ? { ...row, seenAt: row.lastActivityAt } : row), new Set(['worker']), Date.now()))
  rerender(<View id="worker" />)
  expect(worker()).toHaveAccessibleName(/Idle/)
  expect(worker().querySelector('svg')).toHaveClass('lucide-circle')
  fireEvent.click(screen.getByRole('button', { name: /^Session origin/ }))
  expect(show).toHaveBeenLastCalledWith(null)
})

it('reads workflows only on the selected project tab and opens the exact step session', async () => {
  const { View, bridge, visit } = setup(async (_, id) => id ? page([]) : page([entry(winter)]))
  const project = vi.fn(async () => [{
    id: 'one', name: 'Product trial', ready: true, agents: [{ id: 'worker', name: 'Evidence scout' }],
    runs: [{ id: 'first', state: 'running', at: 100, steps: [{ runId: 'discovery', outcome: 'handed_off' }] }],
  }])
  bridge.portable = { managed: { workflows: { project } } } as unknown as OrbitBridge['portable']
  render(<View />)
  const tab = await screen.findByRole('tab', { name: 'Workflows' })
  expect(project).not.toHaveBeenCalled()
  fireEvent.click(tab)
  fireEvent.click(await screen.findByRole('button', { name: /Evidence scout/ }))
  expect(project).toHaveBeenCalledExactlyOnceWith(winter.id)
  expect(visit).toHaveBeenCalledExactlyOnceWith({ type: 'run', id: 'discovery' })
  fireEvent.click(screen.getByRole('tab', { name: 'Sessions' }))
  expect(project).toHaveBeenCalledTimes(1)
})

it('shows a run set aside with Not now in the project without asking for its decision again', async () => {
  const { View, bridge } = setup(async (_, id) => id ? page([]) : page([entry(winter)]))
  const agents = [{ id: 'worker', name: 'Evidence scout' }]
  const project = vi.fn(async () => [
    { id: 'one', name: 'Field guide', ready: true, agents, runs: [{ id: 'first', state: 'review', at: 100, steps: [], notNow: true }] },
    { id: 'two', name: 'Atlas notes', ready: true, agents, runs: [{ id: 'second', state: 'review', at: 100, steps: [] }] },
    { id: 'three', name: 'Trail map', ready: true, agents, runs: [{ id: 'third', state: 'review', at: 100, steps: [], decision: 'Approve' }] },
  ])
  bridge.portable = { managed: { workflows: { project } } } as unknown as OrbitBridge['portable']
  render(<View />)
  fireEvent.click(await screen.findByRole('tab', { name: 'Workflows' }))
  expect(await screen.findByText(/ · Not now$/)).toBeVisible()
  // A recorded decision reads in the past tense.
  expect(screen.getByText(/ · Approved$/)).toBeVisible()
  expect(screen.getByRole('region', { name: 'Atlas notes decision' })).toBeVisible()
  expect(screen.queryByRole('region', { name: 'Field guide decision' })).toBeNull()
})

it('says to answer the agent a project workflow waits on, and opens that agent’s session', async () => {
  const { View, bridge, visit } = setup(async (_, id) => id ? page([]) : page([entry(winter)]))
  const agents = [{ id: 'worker', name: 'Evidence scout' }, { id: 'judge', name: 'Reviewer' }]
  const steps = [{ runId: 'discovery', outcome: 'completed' }, { runId: 'verdict', outcome: 'completed' }]
  const project = vi.fn(async () => [
    { id: 'one', name: 'Product trial', ready: true, agents, runs: [{ id: 'first', state: 'waiting', answerIn: 'verdict', at: 100, steps }] },
    { id: 'two', name: 'Report join', ready: true, agents, runs: [{ id: 'second', state: 'waiting', at: 100, steps: steps.slice(0, 1) }] },
  ])
  bridge.portable = { managed: { workflows: { project } } } as unknown as OrbitBridge['portable']
  render(<View />)
  fireEvent.click(await screen.findByRole('tab', { name: 'Workflows' }))
  const open = within((await screen.findByRole('heading', { name: 'Product trial' })).closest('section')!)
  expect(open.getByText(/ · Answer the agent to continue\.$/)).toBeVisible()
  expect(open.getByRole('button', { name: /Evidence scout/ })).toHaveAccessibleName('Evidence scout · Parent turn completed')
  fireEvent.click(open.getByRole('button', { name: 'Reviewer · Answer the agent to continue.' }))
  expect(visit).toHaveBeenCalledExactlyOnceWith({ type: 'run', id: 'verdict' })
  // A run waiting on a report keeps its plain state.
  const joining = within(screen.getByRole('heading', { name: 'Report join' }).closest('section')!)
  expect(joining.getByText(/ · waiting$/)).toBeVisible()
  expect(joining.queryByText(/Answer the agent/)).toBeNull()
})

it('opens the chosen Home project only when the parent or child actually belongs', async () => {
  const { View, projects } = setup(async (url, id) => id ? page([]) :
    page([entry(url === link('origin') ? winter : atlas)]))
  const view = render(<View id="worker" initialProjectId={atlas.id} />)
  const picker = await screen.findByRole('combobox', { name: 'Project' })
  expect(picker).toHaveValue(atlas.id)
  await waitFor(() => expect(projects).toHaveBeenCalledTimes(3))
  expect(projects.mock.calls.filter(([, id]) => id).map(([url, id]) => [url, id])).toEqual([[link('worker'), atlas.id]])
  fireEvent.change(picker, { target: { value: winter.id } })
  expect(picker).toHaveValue(winter.id)
  view.unmount()
  render(<View id="worker" initialProjectId={audit.id} />)
  expect(await screen.findByRole('combobox', { name: 'Project' })).toHaveValue(winter.id)
  expect(projects.mock.calls.some(([, id]) => id === audit.id)).toBe(false)
})
