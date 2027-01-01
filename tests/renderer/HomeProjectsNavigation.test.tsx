import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/App'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { everyAgent } from '../../src/shared/agents'
import { sessionLink } from '../../src/shared/orbitLinks'
import { outsideRow, todo } from './helpers'

const parent = outsideRow({ id: 'trail-import', title: 'Build the trail map importer' })
const child = outsideRow({ id: 'trail-import-checks', title: 'Check trail map markers', parentId: parent.id })
const task = todo({ id: 'check-trail-legend', text: 'Verify the trail legend' })
const projectId = 'local_aaaaaaaa-0000-4000-8000-000000000001'
const project = {
  id: projectId,
  name: 'Trail Map',
  url: `orbit://project/${projectId}`,
  sessions: [sessionLink(parent.provider, parent.id), sessionLink(child.provider, child.id)],
  taskIds: [task.id],
}

function homeBridge(folded: boolean) {
  const bridge = createFixtureBridge({
    agents: everyAgent('installed'),
    outside: [parent, child],
    settings: {
      'agent.preferred': 'claude',
      'ui.selected': 'board',
      'ui.board.previousCollapsed': folded ? '1' : '0',
    },
    todos: [task],
  })
  bridge.links!.homeProjects = vi.fn(async (ids?: string[]) =>
    ids === undefined || ids.includes(project.id) ? [project] : [],
  )
  return bridge
}

const projects = () => within(screen.getByRole('region', { name: 'Projects' }))
const homeBox = () => within(screen.getByRole('main')).getByRole('combobox', { name: 'Message' })

async function openProject() {
  fireEvent.click(await projects().findByRole('button', { name: /Trail Map/ }))
  await projects().findByRole('button', { name: 'Back to projects' })
}

describe('Home Projects navigation', () => {
  it('opens Projects from the folded drawer and returns from the project detail to the list', async () => {
    render(<App bridge={homeBridge(true)} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Expand Projects' }))
    await openProject()
    expect(projects().getByRole('button', { name: 'Related work' })).toBeVisible()

    fireEvent.click(projects().getByRole('button', { name: 'Back to projects' }))
    expect(await projects().findByRole('button', { name: /Trail Map/ })).toBeVisible()
  })

  it('opens the exact child, restores the project on Back, and uses its task without sending the Home draft', async () => {
    const bridge = homeBridge(false)
    const start = vi.spyOn(bridge.sessions, 'start')
    render(<App bridge={bridge} />)
    await within(screen.getByRole('main')).findByRole('button', { name: /^Folder: / })
    const draft = 'Review the map together'
    fireEvent.change(homeBox(), { target: { value: draft } })

    fireEvent.click(await screen.findByRole('button', { name: 'Show Projects' }))
    await openProject()
    fireEvent.click(await projects().findByRole('button', { name: /Check trail map markers/ }))
    expect(await screen.findByRole('heading', { name: child.title!, level: 1 })).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: 'Navigate back' }))
    const restored = within(await screen.findByRole('region', { name: 'Projects' }))
    expect(await restored.findByRole('button', { name: 'Back to projects' })).toBeVisible()
    expect(restored.getByRole('button', { name: /Check trail map markers/ })).toHaveFocus()
    expect(homeBox()).toHaveValue(draft)

    fireEvent.click(await restored.findByRole('button', { name: `Start a session on ${task.text}` }))
    const draftedTask = `${draft}\n\n${task.text}`
    expect(homeBox()).toHaveValue(draftedTask)
    fireEvent.click(restored.getByRole('button', { name: `Open task ${task.text}` }))
    expect(await screen.findByRole('listitem', { name: task.text })).toHaveAttribute('data-flash')

    fireEvent.click(screen.getByRole('tab', { name: 'Home' }))
    await screen.findByRole('region', { name: 'Projects' })
    expect(homeBox()).toHaveValue(draftedTask)
    expect(start).not.toHaveBeenCalled()
  })
})

it('keeps the selected project when reopening a session older than Previous work through Forward', async () => {
  const old = outsideRow({ id: 'past', title: 'First trail plan', lastActivityAt: '2020-01-01T00:00:00Z' })
  const bridge = createFixtureBridge({ agents: everyAgent('installed'), outside: [old],
    settings: { 'agent.preferred': 'claude', 'ui.selected': 'board' } })
  const firstId = 'local_aaaaaaaa-0000-4000-8000-000000000002'
  const first = { id: firstId, name: 'Related initiative', url: 'orbit://project/' + firstId }
  const saved = { ...project, taskIds: [], sessions: [sessionLink(old.provider, old.id)] }
  bridge.links!.homeProjects = async () => [saved]
  bridge.links!.projects = async (_, id) => ({
    projects: id ? [] : [first, saved].map(native => ({ ...native, native, context: [] })), urls: [], more: false,
  })
  render(<App bridge={bridge} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Show Projects' }))
  fireEvent.click(await projects().findByRole('button', { name: /Other projects/ }))
  await openProject()
  fireEvent.click(projects().getByRole('button', { name: /First trail plan/ }))
  expect(await screen.findByRole('combobox', { name: 'Project' })).toHaveValue(projectId)
  fireEvent.click(screen.getByRole('button', { name: 'Navigate back' }))
  await screen.findByRole('button', { name: 'Back to projects' })
  fireEvent.click(screen.getByRole('button', { name: 'Navigate forward' }))
  expect(await screen.findByRole('combobox', { name: 'Project' })).toHaveValue(projectId)
})
