import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { LINKS_CHANGED } from '../../src/renderer/links/changeLink'
import { OPEN_LINK } from '../../src/renderer/links/LinkActions'
import { ProjectContext } from '../../src/renderer/thread/ProjectContext'
import type { PanelProject } from '../../src/renderer/thread/useSessionProjects'
import type { WorkNeighbor } from '../../src/shared/linkedWork'
import { sessionLink } from '../../src/shared/orbitLinks'
import type { ChangeEvent, OrbitBridge } from '../../src/shared/types'
import { outsideRow } from './helpers'

const projectUrl = (suffix: number) => 'orbit://project/local_aaaaaaaa-0000-4000-8000-00000000000' + suffix
const siteA = 'orbit://site/local_aaaaaaaa-0000-4000-8000-000000000001'
const siteB = 'orbit://site/local_aaaaaaaa-0000-4000-8000-000000000002'
const agent = 'orbit://agent/reviewer'
const reminder = 'orbit://reminder/due'
const top: Parameters<typeof ProjectContext>[0]['top'] = {
  row: outsideRow({ id: 'origin', provider: 'claude', title: 'Session origin', folder: '/example/studio' }),
  ownPlacement: { column: 'recent', unseen: false, done: false, background: 0 },
}
const shared = () => within(screen.getByRole('region', { name: 'Shared project sources' }))

function fixture() {
  let edges: WorkNeighbor[] = [
    { url: siteA, source: 'manual' }, { url: siteB, source: 'agent' }, { url: agent, source: 'manual' },
    { url: sessionLink('claude', 'outside'), source: 'manual' },
    { url: 'file:///example/studio/brief.md', source: 'manual' },
  ]
  const list = vi.fn(async (url: string) => url === projectUrl(1) ? edges : [])
  const key = vi.fn(async (url: string) => url.split('/').at(-1)!)
  const site = vi.fn(async (key: string) => ({ key, title: 'brief.md' }) as { key: string; title: string } | null)
  const agents = vi.fn(async () => ({
    drafts: [{ id: 'reviewer', revision: 2, updatedAt: '2026-12-20T12:00:00Z',
      definition: { schemaVersion: 2, name: 'Draft reviewer', instructions: 'Check labels in the sample.' } }],
  }))
  const reminders = vi.fn(async () => [{ id: 'due', message: 'Review due', dueAt: Date.parse('2026-12-31T15:00:00Z') }])
  const files = vi.fn()
  const listeners = new Set<(event: ChangeEvent) => void>()
  const bridge = {
    links: { list, key, site, reminders }, portable: { list: agents }, files: { list: files },
    onChange(listener: (event: ChangeEvent) => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  } as unknown as OrbitBridge
  const emit = (event: ChangeEvent) => act(() => { for (const listener of listeners) listener(event) })
  const change = (...urls: string[]) => act(() => { window.dispatchEvent(new CustomEvent(LINKS_CHANGED, { detail: urls })) })
  const sourceAction = vi.fn()
  function View({ id = 1, active = true, tab = 'Context', linked = false }: {
    id?: number; active?: boolean; tab?: PanelProject['tab']; linked?: boolean
  }) {
    const url = projectUrl(id)
    const native = { id: url.split('/').at(-1)!, url, name: 'Bundle ' + id,
      ...(linked && { linearUrl: 'https://tracker.example.test/project/sample' }) }
    const project = { active, tab, bridge, selected: { ...native, url: sessionLink('claude', 'origin'), native, context: [] } } as unknown as PanelProject
    return <ProjectContext project={project} top={top} outputs={
      <button onClick={sourceAction}>Go to message for worker artifact</button>
    } />
  }
  return { View, emit, change, list, key, site, files, agents, reminders, sourceAction, setEdges: (next: WorkNeighbor[]) => { edges = next } }
}

it('groups duplicate names from verified destinations and keeps the worker artifact action with family outputs', async () => {
  const { View, list, key, files, sourceAction } = fixture()
  render(<View linked />)
  expect(screen.getByRole('region', { name: 'Parent session' })).toHaveTextContent('Session origin · Claude')
  expect(screen.getByText('/example/studio')).toBeVisible()
  const human = within(await shared().findByRole('region', { name: 'Added by a person' }))
  const agent = within(await shared().findByRole('region', { name: 'Added by a session' }))
  const first = await within(human.getByRole('region', { name: 'Sites' })).findByRole('button', { name: 'brief.md' })
  const second = await within(agent.getByRole('region', { name: 'Sites' })).findByRole('button', { name: 'brief.md' })
  const targets: string[] = []
  const open = (event: Event) => { targets.push((event as CustomEvent<string>).detail) }
  window.addEventListener(OPEN_LINK, open)
  try {
    fireEvent.click(first)
    fireEvent.click(second)
  } finally {
    window.removeEventListener(OPEN_LINK, open)
  }
  expect(targets).toEqual([siteA, siteB])
  const owningAgent = within(await human.findByRole('region', { name: 'Agents' }))
  expect(owningAgent.getByRole('button', { name: 'Draft reviewer' })).toBeVisible()
  expect(owningAgent.getByText(/Updated/)).toBeVisible()
  fireEvent.click(owningAgent.getByText('Saved instructions'))
  expect(owningAgent.getByText('Check labels in the sample.')).toBeVisible()
  expect(shared().getByText('No linked schedules available.')).toBeVisible()
  expect(shared().getByText('Tracker project linked · Account access unverified')).toBeVisible()
  expect(shared().getByText(/delivery to sessions are unverified/)).toBeVisible()
  const outputs = within(screen.getByRole('region', { name: 'Session family outputs' }))
  fireEvent.click(outputs.getByRole('button', { name: 'Go to message for worker artifact' }))
  expect(sourceAction).toHaveBeenCalledTimes(1)
  expect(shared().queryByText(/worker artifact/)).toBeNull()
  expect(list).toHaveBeenCalledExactlyOnceWith(projectUrl(1))
  expect(key.mock.calls.flat()).toEqual([siteA, siteB, 'orbit://agent/reviewer'])
  expect(files).not.toHaveBeenCalled()
})

it('removes a revoked link and an inaccessible destination while preserving the other owner rows', async () => {
  const { View, setEdges, change, emit, list, site, agents, reminders } = fixture()
  setEdges([{ url: siteA, source: 'manual' }, { url: siteB, source: 'agent' }, { url: reminder, source: 'manual' }])
  render(<View />)
  await waitFor(() => expect(shared().getAllByRole('button', { name: 'brief.md' })).toHaveLength(2))
  const schedule = await shared().findByRole('button', { name: 'Review due' })
  expect(shared().getByText(new Date('2026-12-31T15:00:00Z').toLocaleString())).toBeVisible()
  expect(reminders).toHaveBeenCalledExactlyOnceWith(['due'])
  emit({ kind: 'reminders', ids: ['elsewhere'] })
  expect(reminders).toHaveBeenCalledTimes(1)
  change(projectUrl(2), siteA)
  expect(list).toHaveBeenCalledTimes(1)
  setEdges([{ url: siteB, source: 'agent' }, { url: reminder, source: 'manual' }])
  change(projectUrl(1), siteA)
  expect(shared().getAllByRole('button', { name: 'brief.md' })).toHaveLength(1)
  await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
  expect(site).toHaveBeenCalledTimes(2)
  site.mockResolvedValueOnce(null)
  emit({ kind: 'sites', accountChanged: true })
  expect(shared().queryByRole('button', { name: 'brief.md' })).toBeNull()
  await waitFor(() => expect(site).toHaveBeenCalledTimes(3))
  expect(shared().getByRole('button', { name: 'Review due' })).toBe(schedule)
  expect(agents).not.toHaveBeenCalled()
  expect(reminders).toHaveBeenCalledTimes(1)
})

it('reads only the visible project and drops results from a project that finished after navigation', async () => {
  const { View, emit, list, site, change } = fixture()
  const { rerender } = render(<View active={false} />)
  emit({ kind: 'sites', accountChanged: true })
  change(projectUrl(1), siteA)
  expect(list).not.toHaveBeenCalled()
  let finish!: (value: WorkNeighbor[]) => void
  list.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  rerender(<View />)
  await waitFor(() => expect(list).toHaveBeenCalledExactlyOnceWith(projectUrl(1)))
  rerender(<View id={2} />)
  await shared().findByText('No accessible sources linked to this project.')
  await act(async () => finish([{ url: siteA, source: 'manual' }]))
  expect(site).not.toHaveBeenCalled()
  rerender(<View id={2} tab="Tickets" />)
  change(projectUrl(2), siteB)
  emit({ kind: 'sites' })
  expect(list).toHaveBeenCalledTimes(2)
  rerender(<View id={2} />)
  await shared().findByText('No linked schedules available.')
  expect(list.mock.calls).toEqual([[projectUrl(1)], [projectUrl(2)], [projectUrl(2)]])
})

it('does not restore shared context from an in-flight lookup after the session leaves', async () => {
  const { View, emit, list, setEdges, site, change } = fixture()
  setEdges([{ url: siteA, source: 'manual' }, { url: siteB, source: 'agent' }])
  let finish!: (result: { key: string; title: string }) => void
  site.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  render(<View />)
  await waitFor(() => expect(site).toHaveBeenCalledTimes(2))
  const url = sessionLink('claude', 'origin')
  emit({ kind: 'sessionProjects', url, projectIds: [projectUrl(1).split('/').at(-1)!],
    members: [{ role: 'removed', url }] })
  expect(shared().getByText('Linked sources unavailable.')).toBeVisible()
  await act(async () => finish({ key: siteA.split('/').at(-1)!, title: 'Revoked brief' }))
  change(projectUrl(1), siteA)
  expect(list).toHaveBeenCalledTimes(1)
  expect(shared().queryByRole('button')).toBeNull()
})
