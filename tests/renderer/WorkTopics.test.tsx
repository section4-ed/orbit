import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { showLinks } from '../../src/renderer/links/LinkActions'
import { LinkHost } from '../../src/renderer/links/LinkedWork'
import type { Directory, LinkAPI } from '../../src/renderer/links/directory'
import type { WorkTopics } from '../../src/shared/linkedWork'
import { deferred } from '../deferred'
import { broadcasts } from './helpers'

const origin = 'orbit://session/codex/trail-notes'
const product = { id: 'trail-planner', name: 'Trail Planner', kind: 'product', reason: 'This session discusses Trail Planner.' } as const
const area = { id: 'map-editor', name: 'Map editor', kind: 'area', reason: 'These items mention the map editor.' } as const
const problem = { id: 'offline-routing', name: 'Offline routing', kind: 'problem', reason: 'This session discusses routes without a connection.' } as const
const page = (topics: WorkTopics['topics'] = [], items: WorkTopics['items'] = [], more = false): WorkTopics => ({ topics, items, more })

function setup(read?: LinkAPI['topics'], dismiss?: LinkAPI['dismissTopic']) {
  const bridge = createFixtureBridge()
  const emit = broadcasts(bridge)
  const api = bridge.links!
  api.topics = read
  api.dismissTopic = dismiss
  const tasks = new Map([['route', 'Sketch a route'], ['markers', 'Check trail markers']])
  api.task = vi.fn(async id => tasks.get(id) ?? null)
  const data = { bridge, orbit: { projection: { sessionName: () => 'Trail notes' } } } as unknown as Directory
  const navigate = vi.fn()
  render(<StrictMode><LinkHost data={data} navigate={navigate} /></StrictMode>)
  return { bridge, api, emit, navigate }
}

async function open(url = origin) {
  act(() => { showLinks({ url }, 'Trail notes') })
  return within(await screen.findByRole('dialog', { name: 'Related work' }))
}

it('only reads topics on demand and keeps the dialog usable without the optional bridge', async () => {
  const topics = vi.fn(async () => page([product]))
  const { api, emit } = setup(topics)
  const key = vi.spyOn(api, 'key')
  expect(topics).not.toHaveBeenCalled()
  const dialog = await open()
  const topic = await dialog.findByRole('button', { name: product.name })
  expect(dialog.queryByText('Nothing connected yet')).toBeNull()
  expect(topic).toHaveAccessibleDescription(/This session discusses Trail Planner/)
  expect(dialog.queryByRole('button', { name: /Keep separate/ })).toBeNull()
  await emit({ kind: 'sites' })
  expect(topics).toHaveBeenCalledExactlyOnceWith(origin, [], 0)
  expect(key).not.toHaveBeenCalled()

  fireEvent.click(dialog.getByRole('button', { name: 'Close related work' }))
  api.topics = undefined
  const basic = await open()
  expect(basic.getByLabelText('Find work')).toBeEnabled()
  expect(basic.queryByRole('heading', { name: 'Topics' })).toBeNull()
  expect(topics).toHaveBeenCalledTimes(1)
})

it('drills into intersecting topics, appends pages using raw offsets, and opens the exact item', async () => {
  const route = { url: 'orbit://task/route', reason: 'Shares the trail planning workflow.' }
  const markers = { url: 'orbit://task/markers', reason: 'Shares the map editor workflow.' }
  const missing = { url: 'orbit://task/missing', reason: 'Unavailable item evidence.' }
  const topics = vi.fn<NonNullable<LinkAPI['topics']>>(async (_url, path, offset) => {
    if (!path.length) return page([product])
    if (path.length === 2) return page([], [markers])
    if (offset === 0) return page([area], [route, missing], true)
    return page([], [route, markers])
  })
  const { bridge, api, navigate } = setup(topics)
  await api.address('task', 'route')
  await api.address('task', 'markers')
  const allSites = vi.spyOn(bridge.sites, 'list')
  const dialog = await open()
  fireEvent.click(await dialog.findByRole('button', { name: product.name }))
  expect(await dialog.findByRole('button', { name: 'Sketch a route' })).toHaveAccessibleDescription(route.reason)
  expect(dialog.queryByText(missing.reason)).toBeNull()
  fireEvent.click(dialog.getByRole('button', { name: 'Load more' }))
  await dialog.findByRole('button', { name: 'Check trail markers' })
  expect(dialog.getAllByRole('button', { name: 'Sketch a route' })).toHaveLength(1)
  expect(dialog.queryByRole('button', { name: 'Load more' })).toBeNull()
  expect(api.task).toHaveBeenCalledTimes(2)
  fireEvent.click(dialog.getByRole('button', { name: area.name }))
  await dialog.findByRole('heading', { name: `${product.name} / ${area.name}` })
  await dialog.findByRole('button', { name: 'Check trail markers' })
  fireEvent.click(dialog.getByRole('button', { name: 'Back' }))
  fireEvent.click(await dialog.findByRole('button', { name: 'Sketch a route' }))
  await waitFor(() => expect(navigate).toHaveBeenCalledExactlyOnceWith({
    address: { kind: 'task', objectKey: 'route' }, name: 'Sketch a route',
  }))
  expect(topics.mock.calls).toEqual([
    [origin, [], 0], [origin, [product.id], 0], [origin, [product.id], 2],
    [origin, [product.id, area.id], 0], [origin, [product.id], 0],
  ])
  expect(allSites).not.toHaveBeenCalled()
})

it('keeps a topic separate only after confirmation from the bridge and leaves explicit edges alone', async () => {
  const saved = deferred()
  const dismiss = vi.fn<NonNullable<LinkAPI['dismissTopic']>>()
    .mockRejectedValueOnce(new Error('Unavailable'))
    .mockReturnValueOnce(saved.promise)
  const topics = vi.fn(async () => page([product, problem]))
  const { api } = setup(topics, dismiss)
  const change = vi.spyOn(api, 'change')
  const dialog = await open()
  const separate = await dialog.findByRole('button', { name: `Keep separate: ${product.name}` })
  fireEvent.click(separate)
  await dialog.findByRole('alert')
  expect(dialog.getByRole('button', { name: product.name })).toBeEnabled()
  fireEvent.click(separate)
  expect(separate).toBeDisabled()
  await act(async () => saved.resolve())
  expect(dialog.queryByRole('button', { name: product.name })).toBeNull()
  expect(dialog.getByRole('button', { name: problem.name })).toBeEnabled()
  expect(dismiss.mock.calls).toEqual([[origin, product.id], [origin, product.id]])
  expect(change).not.toHaveBeenCalled()
  expect(topics).toHaveBeenCalledTimes(1)
})

it('ignores a deeper response after Back and stops resolving old items when the origin changes', async () => {
  const deeper = deferred<WorkTopics>()
  const target = deferred<string>()
  const nextOrigin = 'orbit://session/codex/new-trail'
  const topics = vi.fn<NonNullable<LinkAPI['topics']>>()
    .mockResolvedValueOnce(page([product]))
    .mockReturnValueOnce(deeper.promise)
    .mockResolvedValueOnce(page([product]))
    .mockResolvedValueOnce(page([], [{ url: 'orbit://task/route', reason: 'Old topic evidence.' }]))
    .mockResolvedValueOnce(page([problem]))
  const { api } = setup(topics)
  const key = vi.spyOn(api, 'key').mockReturnValueOnce(target.promise)
  const dialog = await open()
  fireEvent.click(await dialog.findByRole('button', { name: product.name }))
  fireEvent.click(dialog.getByRole('button', { name: 'Back' }))
  await dialog.findByRole('button', { name: product.name })
  await act(async () => deeper.resolve(page([area], [{ url: 'orbit://task/stale', reason: 'Stale reason.' }])))
  expect(dialog.queryByRole('button', { name: area.name })).toBeNull()
  expect(key).not.toHaveBeenCalled()

  fireEvent.click(dialog.getByRole('button', { name: product.name }))
  await waitFor(() => expect(key).toHaveBeenCalledExactlyOnceWith('orbit://task/route'))
  const replacement = await open(nextOrigin)
  await replacement.findByRole('button', { name: problem.name })
  await act(async () => target.resolve('route'))
  expect(api.task).not.toHaveBeenCalled()
  expect(replacement.queryByText('Old topic evidence.')).toBeNull()
  expect(topics).toHaveBeenLastCalledWith(nextOrigin, [], 0)
})

it('retries the current page and drops a pending response when the site account changes', async () => {
  const pending = deferred<WorkTopics>()
  const topics = vi.fn<NonNullable<LinkAPI['topics']>>()
    .mockRejectedValueOnce(new Error('Unavailable'))
    .mockReturnValueOnce(pending.promise)
  const { api, emit } = setup(topics)
  const key = vi.spyOn(api, 'key')
  const dialog = await open()
  await dialog.findByRole('alert')
  fireEvent.click(dialog.getByRole('button', { name: 'Retry' }))
  await emit({ kind: 'sites', accountChanged: true })
  expect(screen.queryByRole('dialog')).toBeNull()
  await act(async () => pending.resolve(page([product], [{ url: 'orbit://site/old', reason: 'Old account evidence.' }])))
  expect(key).not.toHaveBeenCalled()
  expect(topics.mock.calls).toEqual([[origin, [], 0], [origin, [], 0]])
})
