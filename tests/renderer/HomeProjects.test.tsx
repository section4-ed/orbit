import { deferred } from '../deferred'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { createBoardProjection } from '../../src/renderer/board/boardProjection'
import { HomeProjects, ProjectVisit } from '../../src/renderer/board/HomeProjects'
import { newDraft } from '../../src/renderer/composer/drafts'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { Covered } from '../../src/renderer/state/covered'
import type { HomeProject } from '../../src/shared/linkedWork'
import { sessionLink } from '../../src/shared/orbitLinks'
import type { Todo } from '../../src/shared/types'
import { broadcasts, outsideRow, todo } from './helpers'

const link = (id: string) => sessionLink('claude', id)
function project(n: number, name: string, sessions: string[] = [], taskIds: string[] = []): HomeProject {
  const id = 'local_aaaaaaaa-0000-4000-8000-' + String(n).padStart(12, '0')
  return { id, url: 'orbit://project/' + id, name, sessions: sessions.map(link), taskIds }
}
function setup(saved: HomeProject[], todos: Todo[] = []) {
  const bridge = createFixtureBridge()
  const emit = broadcasts(bridge)
  const read = vi.fn(async (ids?: string[]) => saved.filter(p => !ids || ids.includes(p.id)))
  bridge.links!.homeProjects = read
  const board = createBoardProjection(Date.now(), true)
  const visit = new ProjectVisit()
  const draft = newDraft()
  const onSession = vi.fn()
  const view = (covered = false) => <Covered.Provider value={covered}><div data-home-board="">
    <HomeProjects bridge={bridge} board={board} visit={visit} onSession={onSession}
      draft={draft} todos={todos} groups={[]} today="2026-12-01" onStart={vi.fn()} onOpen={vi.fn()} onClose={vi.fn()} />
  </div></Covered.Provider>
  return { view, emit, board, read, onSession, visit }
}

it('reads links only while visible, patches named projects and skips unrelated cards', async () => {
  const saved = Array.from({ length: 51 }, (_, i) => project(i, 'Stream ' + i, ['s' + i]))
  const { board, view, read, emit } = setup(saved)
  // One shared time keeps the list in name order. A clock tick between rows would rank the later ones first.
  const lastActivityAt = new Date().toISOString()
  const rows = saved.map((_, i) => outsideRow({ id: 's' + i, lastActivityAt }))
  board.updateRows('outside', rows, undefined, Date.now())
  const { rerender } = render(view(true))
  expect(read).not.toHaveBeenCalled()
  rerender(view())
  await screen.findByText('Stream 0')
  expect(read).toHaveBeenCalledTimes(1)
  expect(screen.getAllByText(/^Stream /)).toHaveLength(20)
  const lookup = vi.spyOn(board.byCard, 'get')
  act(() => board.updateRows('outside', [outsideRow({ id: 'unrelated' })], new Set(['unrelated']), Date.now()))
  expect(lookup.mock.calls.filter(([key]) => key.startsWith('claude:s'))).toHaveLength(0)
  act(() => board.updateRows('outside', [{ ...rows[0]!, needsYou: true }], new Set(['s0']), Date.now()))
  expect(await screen.findByText('1 needs you')).toBeVisible()
  expect(lookup.mock.calls.filter(([key]) => /^claude:s[1-9]/.test(key))).toHaveLength(0)
  expect(read).toHaveBeenCalledTimes(1)
  lookup.mockRestore()
  saved[0]!.name = 'Updated'
  const change = { kind: 'sessionProjects' as const, projectIds: [saved[0]!.id], url: link('s0') }
  await emit(change)
  expect(await screen.findByText('Updated')).toBeVisible()
  expect(read).toHaveBeenLastCalledWith(change.projectIds)
  rerender(view(true))
  await emit(change)
  await emit(change)
  expect(read).toHaveBeenCalledTimes(2)
  rerender(view())
  await act(async () => {})
  expect(read).toHaveBeenCalledTimes(3)
  expect(read.mock.calls[2]?.[0]).toBeUndefined()
})

it('finds quiet duplicate names beyond the first 40, preserves search, and opens prior work beyond 20 families', async () => {
  const saved = Array.from({ length: 44 }, (_, i) => project(i, 'Quiet ' + i))
  const rows = Array.from({ length: 23 }, (_, i) => outsideRow({ id: 'old' + i, title: 'Old ' + i,
    lastActivityAt: '2020-01-01T12:00:00Z' }))
  saved.push(project(50, 'Hiking', rows.map(r => r.id)), project(51, 'Hiking'))
  const { board, view, read, onSession } = setup(saved)
  board.updateRows('outside', rows, undefined, Date.now())
  render(view())
  const input = await screen.findByRole('searchbox')
  fireEvent.change(input, { target: { value: 'hiking' } })
  expect(screen.getByText(/Hiking · 00000051/)).toBeVisible()
  fireEvent.click(screen.getByText(/Hiking · 00000050/))
  expect(screen.getAllByRole('button', { name: /^Old / })).toHaveLength(20)
  fireEvent.click(screen.getByText('Show more sessions'))
  expect(screen.getAllByRole('button', { name: /^Old / })).toHaveLength(23)
  fireEvent.click(screen.getByText('Old 22'))
  expect(onSession).toHaveBeenCalledExactlyOnceWith(rows[22], saved[44]!.id)
  fireEvent.click(screen.getByRole('button', { name: 'Back to projects' }))
  expect(screen.getByRole('searchbox')).toHaveValue('hiking')
  expect(screen.getByRole('button', { name: /Hiking · 00000050/ })).toHaveFocus()
  expect(read).toHaveBeenCalledTimes(1)
})

it('keeps child-only membership and task provenance separate, and reports missing members', async () => {
  const source = { nativeRef: 'child', provider: 'claude' as const, title: 'Survey', runId: null, opens: true }
  const direct = todo({ id: 't1', text: 'Check prices', source })
  const related = todo({ id: 't2', text: 'Ask for samples', source })
  const { board, view } = setup([project(1, 'Supplier', ['child', 'missing'], ['t1'])], [direct, related])
  board.updateRows('outside', [outsideRow({ id: 'parent', title: 'Vendor research', needsYou: true }),
    outsideRow({ id: 'child', parentId: 'parent', title: 'Survey' }),
    outsideRow({ id: 'sibling', parentId: 'parent', title: 'Unlinked' })], undefined, Date.now())
  render(view())
  const row = await screen.findByRole('button', { name: /Supplier/ })
  expect(row).toHaveTextContent('1 session · 1 open task · Partial')
  expect(row).not.toHaveTextContent('needs you')
  fireEvent.click(row)
  expect(screen.getByText('Parent · Vendor research')).toBeVisible()
  expect(screen.queryByText('Unlinked')).toBeNull()
  expect(screen.getByText(/Some linked sessions/)).toBeVisible()
  expect(screen.getByText('From linked sessions')).toBeVisible()
  expect(screen.getAllByText('Check prices')).toHaveLength(1)
  expect(screen.getByText('Ask for samples')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '1 side session' }))
  expect(screen.queryByRole('button', { name: /^Survey/ })).toBeNull()
})

it('distinguishes a failed read from an empty drawer and retries once', async () => {
  const { view, read } = setup([])
  read.mockRejectedValueOnce(new Error('offline'))
  render(view())
  fireEvent.click(within(await screen.findByRole('alert')).getByText('Try again'))
  expect(await screen.findByText(/No saved projects/)).toBeVisible()
  expect(read).toHaveBeenCalledTimes(2)
})

it('bounds child rows and checks only changed members while detail is open or folded', async () => {
  const children = Array.from({ length: 100 }, (_, i) => outsideRow({ id: 'c' + i, title: 'Child ' + i, parentId: 'lead' }))
  const saved = [project(1, 'Survey', ['lead', ...children.map(row => row.id)])]
  const { board, read, view, emit } = setup(saved)
  board.updateRows('outside', [outsideRow({ id: 'lead' }), ...children], undefined, Date.now())
  render(view())
  fireEvent.click(await screen.findByText('Survey'))
  expect(screen.getAllByRole('button', { name: /^Child / })).toHaveLength(20)
  fireEvent.click(screen.getByText('Show more side sessions'))
  expect(screen.getAllByRole('button', { name: /^Child / })).toHaveLength(40)
  const lookup = vi.spyOn(board.byCard, 'get')
  const update = (id: string) => act(() => board.updateRows('outside', [outsideRow({ id, needsYou: true })],
    new Set([id]), board.now + 1))
  update('unrelated')
  act(() => board.clock(board.now + 1000, true))
  expect(lookup.mock.calls.filter(([key]) => key.startsWith('claude:c'))).toHaveLength(0)
  update('lead')
  expect(lookup.mock.calls.filter(([key]) => key.startsWith('claude:c'))).toHaveLength(0)
  fireEvent.click(screen.getByRole('button', { name: /^Sessions/ }))
  update('unrelated-again')
  expect(lookup.mock.calls.filter(([key]) => key.startsWith('claude:c'))).toHaveLength(0)
  expect(screen.queryByText(/Child 1/)).toBeNull()
  // Only a real clock rewind revisits all deadlines, including the 100 child placements.
  act(() => board.clock(board.now - 1000, true))
  expect(lookup.mock.calls.filter(([key]) => key.startsWith('claude:c'))).toHaveLength(100)
  lookup.mockRestore()
  await emit({ kind: 'sessionProjects', url: link('lead'), projectIds: ['inferred-topic'] })
  expect(read).toHaveBeenCalledTimes(1)
})

it('withdraws stale member actions before catching up and restores a project that became quiet', async () => {
  const saved = [project(1, 'Ridge', ['review'])]
  const { board, read, view } = setup(saved)
  board.updateRows('outside', [outsideRow({ id: 'review', title: 'Check the route' })], undefined, Date.now())
  const { rerender } = render(view())
  fireEvent.click(await screen.findByText('Ridge'))
  expect(screen.getByText('Check the route')).toBeVisible()
  rerender(view(true))
  const pending = deferred<HomeProject[]>()
  read.mockImplementationOnce(() => pending.promise)
  rerender(view())
  expect(screen.queryByText('Check the route')).toBeNull()
  await act(async () => pending.resolve([project(1, 'Ridge')]))
  expect(await screen.findByText(/No linked sessions/)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Back to projects' }))
  expect(screen.getByRole('button', { name: /Ridge/ })).toHaveFocus()
})

it('keeps rows still during live updates and brings urgent work first on the next visit', async () => {
  const { board, view } = setup([project(1, 'Alpha', ['a']), project(2, 'Bravo', ['b'])])
  const a = outsideRow({ id: 'a' })
  const b = outsideRow({ id: 'b', lastActivityAt: a.lastActivityAt })
  board.updateRows('outside', [a, b], undefined, board.now)
  const { unmount } = render(view())
  const names = () => screen.getAllByText(/^(Alpha|Bravo)$/).map(el => el.textContent)
  await screen.findByText('Alpha')
  expect(names()).toEqual(['Alpha', 'Bravo'])
  act(() => board.updateRows('outside', [{ ...b, needsYou: true }], new Set(['b']), board.now))
  await screen.findByText('1 needs you')
  expect(names()).toEqual(['Alpha', 'Bravo'])
  unmount()
  render(view())
  await screen.findByText('Bravo')
  expect(names()).toEqual(['Bravo', 'Alpha'])
})
