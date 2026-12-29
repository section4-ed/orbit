import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { expect, it, vi } from 'vitest'
import { createBoardProjection } from '../../src/renderer/board/boardProjection'
import { Covered } from '../../src/renderer/state/covered'
import { SessionSubagents } from '../../src/renderer/thread/SubagentsPanel'
import type { SessionProjects } from '../../src/shared/linkedWork'
import { sessionLink } from '../../src/shared/orbitLinks'
import type { ChangeEvent, OrbitBridge } from '../../src/shared/types'
import { outsideRow } from './helpers'

const audit = { id: 'audit', name: 'Winter audit', context: ['Atlas', 'Editor'] }
const access = { id: 'access', name: 'Keyboard access', context: ['Atlas'] }
const link = (id: string) => sessionLink('claude', id)
const page = (projects: SessionProjects['projects'], urls: string[] = [], more = false): SessionProjects => ({ projects, urls, more })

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
    sessions: { subagents: async () => [] },
    onChange(callback: (event: ChangeEvent) => void) {
      listeners.add(callback)
      return () => listeners.delete(callback)
    },
  } as unknown as OrbitBridge
  const emit = (url: string, id: string) => act(() => {
    for (const listener of listeners) listener({ kind: 'sessionProjects', url, projectIds: [id] })
  })
  const visit = vi.fn()
  function View({ id = 'origin', hidden = false, closed = false }) {
    const [open, setOpen] = useState<boolean | null>(closed ? false : null)
    const family = board.familyOf(id)!
    return <Covered.Provider value={hidden}>
      <SessionSubagents bridge={bridge} session={{ type: 'outside', id }} provider="claude"
        sidebarOpen={open} onSidebarOpenChange={setOpen} topSession={family} sides={family.children}
        activeSideId={family.row.id === id ? null : id} projectBoard={board} onProjectSession={visit}>
        {() => <textarea aria-label="Draft" />}
      </SessionSubagents>
    </Covered.Provider>
  }
  return { View, projects, visit, emit, board, rows, bridge, notify: (event: ChangeEvent) => act(() => {
    for (const listener of listeners) listener(event)
  }) }
}

it('groups peer families once, keeps titles and drafts in place, and toggles each family independently', async () => {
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
  for (const id of ['second', 'third']) fireEvent.click(panel.getByRole('button', { name: new RegExp('Expand Session ' + id) }))
  fireEvent.click(panel.getByRole('button', { name: /Collapse Session origin/ }))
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
  fireEvent.click(await screen.findByRole('button', { name: /Expand Session second/ }))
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
  fireEvent.change(picker, { target: { value: 'access' } })
  await screen.findByText('Session second')
  await act(async () => finish(page([], [link('elsewhere')])))
  expect(screen.queryByText('Session elsewhere')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Show more' }))
  await screen.findByText('Session third')
  expect(projects).toHaveBeenLastCalledWith(link('origin'), access.id, 1)
  expect(screen.getAllByText('Session second')).toHaveLength(1)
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
