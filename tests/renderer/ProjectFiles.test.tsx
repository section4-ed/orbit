import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { SetupAgents } from '../../src/renderer/state/useAgents'
import { ProjectFiles } from '../../src/renderer/thread/ProjectFiles'
import type { PanelProject, ProjectBoard } from '../../src/renderer/thread/useSessionProjects'
import { rowUrl } from '../../src/shared/board'
import { sessionKey } from '../../src/shared/thread'
import type { ChangeEvent, OutsideRow } from '../../src/shared/types'
import { deferred } from '../deferred'
import { outsideRow } from './helpers'

const parent = outsideRow({ id: 'parent', provider: 'codex', title: 'Planning session', folder: '/example/parent' })
const member = outsideRow({ id: 'outside-child', cardKey: 'claude:child', parentId: parent.id,
  title: 'Saved review session', folder: '/example/review' })
const other = outsideRow({ id: 'other', title: member.title, folder: '/example/other' })
const memberUrl = rowUrl(member)!
const projectId = 'local_aaaaaaaa-0000-4000-8000-000000000001'
const native = { id: projectId, url: 'orbit://project/' + projectId, name: 'Review' }
const browse = () => fireEvent.click(screen.getByRole('button', { name: 'Browse files' }))
type List = NonNullable<NonNullable<PanelProject['bridge']['links']>['projectFiles']>
type ProjectListing = Awaited<ReturnType<List>>
const listing = (...files: string[]): ProjectListing => ({ files, truncated: false, folder: '/example/worktree' })

function fixture() {
  const rows = new Map([parent, member, other].map(row => [row.cardKey, row]))
  const changes = new Set<(change: ChangeEvent) => void>()
  const snapshots = new Set<() => void>()
  const familyOf = vi.fn<ProjectBoard['familyOf']>()
  let revision = 0
  const board: ProjectBoard = {
    byCard: rows, familyOf, revision: () => revision,
    subscribe(listener) {
      snapshots.add(listener)
      return () => { snapshots.delete(listener) }
    },
  }
  const list = vi.fn<List>().mockResolvedValue(listing('notes.md'))
  const cancel = vi.fn(async () => {})
  const openLink = vi.fn()
  const projects = vi.fn()
  const bridge = {
    openLink, links: { projects, cancelProjectFiles: cancel, projectFiles: list },
    onChange(listener: (change: ChangeEvent) => void) {
      changes.add(listener)
      return () => changes.delete(listener)
    },
  } as unknown as PanelProject['bridge']
  const project = {
    active: true, tab: 'Context', board, bridge,
    selected: { ...native, url: memberUrl, native, context: [] },
    target: { url: rowUrl(parent)!, title: parent.title! },
  } as unknown as PanelProject
  const update = (row: OutsideRow | undefined, key = row?.cardKey ?? member.cardKey) => act(() => {
    if (row) rows.set(key, row)
    else rows.delete(key)
    ++revision
    snapshots.forEach(listener => listener())
  })
  const emit = (change: ChangeEvent) => act(() => changes.forEach(listener => listener(change)))
  const membership = (role: 'member' | 'worker' | 'removed', url = memberUrl) =>
    emit({ kind: 'sessionProjects', url, projectIds: [projectId], members: [{ url, role }] })
  return { list, cancel, project, update, membership, emit, familyOf, openLink, projects, changes, snapshots }
}

it('lists only the exact saved member on demand and filters duplicate names without more reads', async () => {
  const { list, project, update, membership, familyOf, openLink, projects } = fixture()
  list.mockResolvedValueOnce({
    folder: '/example/worktree', files: ['draft/notes.md', 'final/notes.md', '/example/extra/notes.md'], truncated: true,
    roots: ['/example/extra', '/example/missing', '/example/private'],
    gone: ['/example/missing'], unreadable: ['/example/private'],
  })
  render(<ProjectFiles project={project} />)
  expect(screen.getByText('Saved review session · Claude')).toBeVisible()
  expect(screen.getByText('Starting folder · /example/review')).toBeVisible()
  expect(screen.queryByText(/Planning session|\/example\/parent/)).toBeNull()
  expect(list).not.toHaveBeenCalled()

  const trigger = screen.getByRole('button', { name: 'Browse files' })
  trigger.focus()
  fireEvent.click(trigger)
  const paths = within(await screen.findByRole('list', { name: 'Listed file paths' }))
  expect(screen.getByText('Working folder · /example/worktree')).toBeVisible()
  expect(paths.getAllByRole('listitem').map(item => item.textContent)).toEqual([
    'draft/notes.md', 'final/notes.md', '/example/extra/notes.md',
  ])
  const roots = within(screen.getByRole('list', { name: 'Extra folders' }))
  expect(roots.getByText('/example/extra')).toBeVisible()
  expect(roots.getByText('/example/missing').closest('li')).toHaveTextContent('Folder is missing.')
  expect(roots.getByText('/example/private').closest('li')).toHaveTextContent('Folder could not be read.')
  expect(screen.getByText('File listing limited to 20,000 paths.')).toBeVisible()
  expect(paths.queryByRole('link')).toBeNull()
  expect(paths.queryByRole('button')).toBeNull()
  expect(trigger).toHaveAccessibleName('Hide files')
  expect(trigger).toHaveFocus()

  const filter = screen.getByRole('searchbox', { name: 'Filter files' })
  fireEvent.change(filter, { target: { value: 'FINAL/NOTES' } })
  update({ ...other, title: 'Unrelated edit' })
  membership('removed', rowUrl(other)!)
  expect(paths.getAllByRole('listitem').map(item => item.textContent)).toEqual(['final/notes.md'])
  fireEvent.change(filter, { target: { value: '/unlisted/path' } })
  fireEvent.keyDown(filter, { key: 'Enter' })
  expect(screen.getByText('No matching file paths.')).toBeVisible()
  expect(list).toHaveBeenCalledExactlyOnceWith(native.url, memberUrl, { type: 'outside', id: member.id })
  expect(familyOf).not.toHaveBeenCalled()
  expect(openLink).not.toHaveBeenCalled()
  expect(projects).not.toHaveBeenCalled()
})

it('withholds hidden or missing member rows and drops pending results after membership is removed', async () => {
  const { project, list, update, membership } = fixture()
  const pending = deferred<ProjectListing>()
  list.mockReturnValueOnce(pending.promise)
  const view = (hidden = false) => <SetupAgents preferred="codex" hidden={hidden ? ['claude'] : []}>
    <ProjectFiles project={project} />
  </SetupAgents>
  const { rerender } = render(view(true))
  expect(screen.getByText('Project session files unavailable.')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Browse files' })).toBeNull()
  rerender(view())
  update(undefined)
  expect(screen.queryByRole('button', { name: 'Browse files' })).toBeNull()
  update(other, member.cardKey)
  expect(screen.queryByRole('button', { name: 'Browse files' })).toBeNull()
  expect(list).not.toHaveBeenCalled()

  update(member)
  browse()
  membership('removed')
  expect(screen.getByText('Project session files unavailable.')).toBeVisible()
  membership('worker')
  expect(screen.queryByRole('button', { name: 'Browse files' })).toBeNull()
  membership('member')
  await act(async () => pending.resolve(listing('revoked.md')))
  expect(screen.queryByText('revoked.md')).toBeNull()
  expect(list).toHaveBeenCalledTimes(1)

  browse()
  expect(await screen.findByText('notes.md')).toBeVisible()
  rerender(view(true))
  expect(screen.queryByText('notes.md')).toBeNull()
  rerender(view())
  expect(screen.getByRole('button', { name: 'Browse files' })).toBeVisible()
  expect(list).toHaveBeenCalledTimes(2)
})

const navigation: [string, (project: PanelProject) => Partial<PanelProject>][] = [
  ['drawer visibility', () => ({ active: false })],
  ['tab', () => ({ tab: 'Sessions' })],
  ['project', project => ({ selected: { ...project.selected!, id: 'another',
    native: { ...native, id: 'another', url: 'orbit://project/another' } } })],
  ['member', project => ({ selected: { ...project.selected!, url: rowUrl(other)! } })],
  ['open session', () => ({ target: { url: rowUrl(other)!, title: other.title! } })],
]

it.each(navigation)('retires an in-flight listing when %s changes and waits for another click', async (_, change) => {
  const { project, list, cancel } = fixture()
  const pending = deferred<ProjectListing>()
  list.mockReturnValueOnce(pending.promise)
  const { rerender } = render(<ProjectFiles project={project} />)
  browse()
  expect(screen.getByText('Listing files…')).toBeVisible()
  rerender(<ProjectFiles project={{ ...project, ...change(project) }} />)
  expect(screen.queryByText('Listing files…')).toBeNull()
  expect(cancel).toHaveBeenCalledTimes(1)
  rerender(<ProjectFiles project={project} />)
  await act(async () => pending.resolve(listing('old-scope.md')))
  expect(screen.queryByText('old-scope.md')).toBeNull()
  expect(screen.getByRole('button', { name: 'Browse files' })).toBeVisible()
  expect(list).toHaveBeenCalledTimes(1)
})

it('keeps a scan when the board catches up to its checkout and drops it on the next move', async () => {
  const { project, list, update } = fixture()
  const pending = deferred<ProjectListing>()
  list.mockReturnValueOnce(pending.promise)
  render(<ProjectFiles project={project} />)
  browse()
  update({ ...member, worktree: { name: 'worktree', path: '/example/worktree' } })
  await act(async () => pending.resolve(listing('current.md')))
  expect(screen.getByText('current.md')).toBeVisible()
  update(member)
  expect(screen.queryByText('current.md')).toBeNull()
  expect(list).toHaveBeenCalledOnce()
})

it('drops listed paths when working or extra folders or the backing session change', async () => {
  const { project, list, update, emit, changes, snapshots } = fixture()
  const { unmount } = render(<ProjectFiles project={project} />)
  browse()
  expect(await screen.findByText('notes.md')).toBeVisible()
  const moved = { ...member, folder: '/example/moved' }
  update(moved)
  expect(screen.queryByText('notes.md')).toBeNull()
  expect(screen.getByText('Starting folder · /example/moved')).toBeVisible()
  expect(list).toHaveBeenCalledTimes(1)

  browse()
  expect(await screen.findByText('notes.md')).toBeVisible()
  update({ ...moved, extraFolders: ['/example/extra'] })
  expect(screen.queryByText('notes.md')).toBeNull()
  expect(list).toHaveBeenCalledTimes(2)

  browse()
  expect(await screen.findByText('notes.md')).toBeVisible()
  emit({ kind: 'thread', key: sessionKey({ type: 'outside', id: member.id }), movedTo: { type: 'run', id: 'filed-child' } })
  expect(screen.queryByText('notes.md')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Browse files' })).toBeNull()
  update({ ...moved, kind: 'run', id: 'filed-child' })
  expect(screen.queryByText('notes.md')).toBeNull()
  expect(list).toHaveBeenCalledTimes(3)
  browse()
  expect(await screen.findByText('notes.md')).toBeVisible()
  expect(list).toHaveBeenLastCalledWith(native.url, memberUrl, { type: 'run', id: 'filed-child' })
  emit({ kind: 'sessionLinksMoved', previous: memberUrl, replacement: rowUrl(other)!, neighbors: [native.url] })
  expect(screen.queryByText('notes.md')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Browse files' })).toBeNull()
  expect(list).toHaveBeenCalledTimes(4)
  unmount()
  expect(changes.size).toBe(0)
  expect(snapshots.size).toBe(0)
})

it('clears a closed listing, reports a denied read and retries only on demand', async () => {
  const { project, list, update } = fixture()
  const pending = deferred<ProjectListing>()
  list.mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error('Permission denied.'))
  render(<ProjectFiles project={project} />)
  browse()
  fireEvent.click(screen.getByRole('button', { name: 'Hide files' }))
  browse()
  expect(await screen.findByRole('alert')).toHaveTextContent('Permission denied.')
  await act(async () => pending.resolve(listing('previous.md')))
  expect(screen.queryByText('previous.md')).toBeNull()
  expect(list).toHaveBeenCalledTimes(2)

  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  expect(await screen.findByText('notes.md')).toBeVisible()
  update({ ...member, folder: null })
  expect(screen.getByText('Working folder unavailable.')).toBeVisible()
  expect(screen.queryByText('notes.md')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Browse files' })).toBeNull()
  expect(list).toHaveBeenCalledTimes(3)
})
