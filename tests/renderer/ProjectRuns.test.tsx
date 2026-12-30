import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { ProjectRuns } from '../../src/renderer/thread/ProjectRuns'
import type { PanelProject } from '../../src/renderer/thread/useSessionProjects'
import type { WorkNeighbor } from '../../src/shared/linkedWork'
import type { AgentTriggers, ManagedAttempt } from '../../src/shared/managedRuns'
import { sessionLink } from '../../src/shared/orbitLinks'
import type { AgentDraft, DraftList } from '../../src/shared/portableAgents'
import type { SessionThread } from '../../src/shared/thread'
import type { PendingRequest } from '../../src/shared/types'
import { deferred } from '../deferred'

const stages = ['Evidence', 'Investigation', 'Strategy', 'Prototype', 'Independent review']
const ids = ['evidence', 'investigation', 'strategy', 'prototype', 'review']
const link = (name: string) => sessionLink('codex', 'session-' + name)
const projectId = 'local_aaaaaaaa-0000-4000-8000-000000000001'
const intake = link('intake')
const names = stages.map((name, i): AgentDraft => ({
  id: ids[i]!, revision: 1, definition: { schemaVersion: 2, name, instructions: '' }, updatedAt: '2030-01-01',
}))
const attempt = (stage: string, at: number, outcome: ManagedAttempt['outcome'], id = stage): ManagedAttempt => ({
  id, at, outcome, trigger: stage === 'evidence' ? 'manual' : 'event',
  runId: 'run-' + stage, sessionLink: link(stage),
})
type History = NonNullable<DraftList['portfolio']>[string]['history']
const history = (...rows: ManagedAttempt[]): History => rows.map(row => ({ ...row, costUsd: null, activeMs: null }))

function fixture() {
  const times = [1, 2, 3, 4, 5].map(minute => Date.UTC(2030, 0, 1, 0, minute))
  const histories: Record<string, History> = Object.fromEntries(ids.map((id, i) => [id, history(attempt(id, times[i]!, 'completed'))]))
  const completedRetry = attempt('investigation', times[2]!, 'completed', 'retry-investigation')
  const failure = attempt('investigation', times[1]!, 'failed')
  histories.investigation = history(failure, completedRetry, failure, completedRetry,
    attempt('outside-project', times[4]!, 'failed'))
  const projects = vi.fn(async (_member: string, _id: string) => ({ projects: [], urls: ids.map(link), more: false }))
  const neighbors = vi.fn(async (url: string): Promise<WorkNeighbor[]> => {
    const id = ids.find(id => url === link(id))
    return id ? [
      { url: 'orbit://agent/' + id, label: 'Managed by' },
      { url: 'orbit://agent/' + id, label: 'Managed by' },
      { url: 'orbit://agent/inferred', label: 'Possible match' },
      { url: 'orbit://agent/mention', source: 'manual' },
    ] : []
  })
  const key = vi.fn(async (url: string) => url.split('/').at(-1) ?? null)
  const list = vi.fn(async (agents: string[]): Promise<DraftList> => ({
    drafts: names.filter(draft => agents.includes(draft.id)), problems: [], model: null,
    portfolio: Object.fromEntries(agents.map(id => [id, {
      folder: '/tmp/example-customer-discovery', provider: 'codex', history: histories[id] ?? [],
    }])),
  }))
  const eventTriggers = vi.fn(async (): Promise<AgentTriggers> => ({
    sources: [{ id: 'evidence', name: 'Evidence', revision: 1, enabled: true }],
    history: [{ source: 'evidence', state: 'claimed', reason: null }],
  }))
  const write = vi.fn()
  const thread = vi.fn<PanelProject['bridge']['sessions']['thread']>()
  const onChange = vi.fn<PanelProject['bridge']['onChange']>(() => () => {})
  const bridge = {
    onChange,
    links: { key, list: neighbors, projects, change: write, editProject: write },
    portable: { list, managed: { eventTriggers, runNow: write, setEventTrigger: write, answer: write } },
    sessions: { thread, start: write }, pending: { answer: write, respondBlocker: write },
  } as unknown as PanelProject['bridge']
  const native = { id: projectId, name: 'Customer discovery', url: 'orbit://project/' + projectId }
  const project = {
    active: true, tab: 'Context', selected: { id: projectId, native, name: native.name, context: [], url: intake }, bridge,
  } as unknown as PanelProject
  const onSession = vi.fn()
  return { project, onSession, onChange, histories, write, list, projects, neighbors, key, eventTriggers, thread }
}

const agent = (name: string) => within(screen.getByRole('region', { name }))

it('follows confirmed customer discovery attempts and deduplicates delayed records without merging retries', async () => {
  const { project, onSession, write, list, projects, neighbors, key, eventTriggers, thread } = fixture()
  render(<ProjectRuns project={project} onSession={onSession} />)
  await screen.findByRole('region', { name: 'Independent review' })
  for (const name of stages) expect(agent(name).getByText(/Latest recorded · Parent turn completed/)).toBeVisible()
  expect(agent('Investigation').getAllByRole('listitem')).toHaveLength(2)
  expect(agent('Investigation').getAllByRole('listitem')[0]).toHaveTextContent('Parent turn completed')
  expect(agent('Investigation').getByText('Failed')).toBeVisible()
  expect(screen.queryByText('outside-project')).toBeNull()
  expect(projects).toHaveBeenCalledExactlyOnceWith(intake, projectId, 0)
  expect(neighbors).toHaveBeenCalledTimes(6)
  expect(key).toHaveBeenCalledTimes(5)
  expect(list).toHaveBeenCalledExactlyOnceWith(ids, 'status')
  expect(thread).not.toHaveBeenCalled()

  fireEvent.click(agent('Prototype').getByRole('button', { name: /Open session for Prototype/ }))
  expect(onSession).toHaveBeenCalledExactlyOnceWith({ type: 'run', id: 'run-prototype' })
  expect(eventTriggers).not.toHaveBeenCalled()
  fireEvent.click(agent('Investigation').getByRole('button', { name: 'Saved dependencies' }))
  expect(await agent('Investigation').findByText('Evidence')).toBeVisible()
  expect(eventTriggers).toHaveBeenCalledExactlyOnceWith({ id: 'investigation', revision: 1 })
  expect(write).not.toHaveBeenCalled()
})

function question(id: string, prompt: string, labels: string[]): PendingRequest {
  return {
    id, providerRequestId: id, kind: 'question', runId: 'run-review', state: 'open',
    prompt: { method: 'item/tool/requestUserInput', params: { questions: [
      { id, question: prompt, options: labels.map(label => ({ label, description: '' })) },
    ] } },
  }
}

it.each(['Pursue', 'Defer', 'Decline'])('shows the exact pending disposition and never infers %s from its disappearance', async branch => {
  const { project, onSession, thread, write } = fixture()
  const disposition = question('disposition', 'Which direction should discovery take?', ['Pursue', 'Defer', 'Decline'])
  const trial = question('trial', 'Should we begin a customer trial?', ['Begin trial', 'Hold trial'])
  const open = (pending: PendingRequest[], reply?: string) => ({
    ref: { type: 'run', id: 'run-review' }, sessionLink: link('review'), pending, approvals: [],
    ...(reply && { thread: { items: [{ kind: 'user', id: 'ordinary-reply', text: reply, at: null }] } }),
  }) as unknown as SessionThread
  thread.mockResolvedValueOnce(open([disposition, disposition]))
    .mockResolvedValueOnce(open(branch === 'Pursue' ? [trial] : [], branch))
  render(<ProjectRuns project={project} onSession={onSession} />)
  const review = await screen.findByRole('region', { name: 'Independent review' })
  const inspect = within(review).getByRole('button', { name: 'Needs You' })
  fireEvent.click(inspect)
  expect(await within(review).findByText(/Which direction should discovery take.*Pursue \/ Defer \/ Decline/)).toBeVisible()
  expect(within(review).getAllByText('Question')).toHaveLength(1)
  expect(thread).toHaveBeenCalledExactlyOnceWith({ type: 'run', id: 'run-review' }, { preview: true })

  fireEvent.click(inspect)
  fireEvent.click(inspect)
  if (branch === 'Pursue') expect(await within(review).findByText(/Should we begin a customer trial/)).toBeVisible()
  else expect(await within(review).findByText('No open requests found.')).toBeVisible()
  expect(within(review).queryByText(/Which direction/)).toBeNull()
  expect(within(review).queryByText(branch)).toBeNull()
  expect(within(review).getByText(/Recorded answers and customer trial outcomes are unavailable here/)).toBeVisible()
  expect(write).not.toHaveBeenCalled()
})

it('refreshes attempts and leaves conflicting records and changed session requests unverified', async () => {
  const { project, onSession, thread, write, histories } = fixture()
  const saved = histories.review![0]!
  histories.review = history({ ...saved, outcome: 'handed_off' })
  thread.mockResolvedValueOnce({
    ref: { type: 'run', id: 'run-review' }, sessionLink: link('different'),
    pending: [question('disposition', 'Unverified question', ['Pursue'])], approvals: [],
  } as unknown as SessionThread)
  render(<ProjectRuns project={project} onSession={onSession} />)
  const review = await screen.findByRole('region', { name: 'Independent review' })
  expect(within(review).getByText(/Latest recorded · Handed off/)).toBeVisible()
  fireEvent.click(within(review).getByRole('button', { name: 'Needs You' }))
  expect(await within(review).findByText('Session requests could not be verified.')).toBeVisible()
  expect(within(review).queryByText(/Unverified question/)).toBeNull()

  histories.review = history(saved, { ...saved, outcome: 'failed' })
  fireEvent.click(screen.getByRole('button', { name: 'Refresh managed workflow activity' }))
  expect(await screen.findByText('Some links or attempt records could not be verified.')).toBeVisible()
  expect(agent('Independent review').queryByRole('button', { name: /Open session/ })).toBeNull()
  expect(write).not.toHaveBeenCalled()
})

it('drops invalidated managed evidence without reloading unrelated links or scanning on removal', async () => {
  const f = fixture()
  render(<ProjectRuns project={f.project} onSession={f.onSession} />)
  const review = await screen.findByRole('region', { name: 'Independent review' })
  const notify = f.onChange.mock.calls.at(-1)![0]
  const change = { kind: 'sessionProjects', url: intake, members: [{ url: intake, role: 'removed' }] } as const
  act(() => notify({ ...change, members: [...change.members], projectIds: ['other'] }))
  expect(review).toBeVisible()
  act(() => notify({ ...change, members: [...change.members], projectIds: [projectId] }))
  expect(review).not.toBeInTheDocument()
  expect(f.projects).toHaveBeenCalledTimes(1)
  expect(f.list).toHaveBeenCalledTimes(1)
})

it('reads only while visible and drops a delayed read when the selected project changes', async () => {
  const f = fixture()
  const first = deferred<Awaited<ReturnType<typeof f.projects>>>()
  f.projects.mockReturnValueOnce(first.promise).mockResolvedValue({ projects: [], urls: [], more: false })
  const second = { ...f.project.selected!, id: 'local_aaaaaaaa-0000-4000-8000-000000000002', url: link('second-intake') }
  const { rerender } = render(<ProjectRuns project={{ ...f.project, tab: 'Tickets' }} onSession={f.onSession} />)
  expect(f.projects).not.toHaveBeenCalled()
  rerender(<ProjectRuns project={f.project} onSession={f.onSession} />)
  await waitFor(() => expect(f.projects).toHaveBeenCalledTimes(1))
  rerender(<ProjectRuns project={{ ...f.project, selected: second }} onSession={f.onSession} />)
  expect(await screen.findByText(/No managed agents found/)).toBeVisible()
  await act(async () => first.resolve({ projects: [], urls: ids.map(link), more: false }))
  expect(f.neighbors).toHaveBeenCalledExactlyOnceWith(second.url)
  expect(f.list).not.toHaveBeenCalled()
  expect(f.write).not.toHaveBeenCalled()
})
