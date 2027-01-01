import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BackgroundJobs, backgroundRows } from '../../src/renderer/thread/BackgroundJobs'
import { TaskList } from '../../src/renderer/thread/TaskList'
import type { TaskStep } from '../../src/shared/taskList'
import type { SessionTasks } from '../../src/shared/thread'
import type { BackgroundJob } from '../../src/shared/types'

const STEPS: TaskStep[] = [
  { text: 'Read the record', status: 'completed' },
  { text: 'Parse the plan calls', status: 'completed' },
  { text: 'Show the list', status: 'in_progress' },
  { text: 'Write the report', status: 'pending' },
]
const tasks = (over: Partial<SessionTasks> = {}): SessionTasks => ({ steps: STEPS, turnOpen: true, jobs: [], ...over })

const NOW = Date.parse('2026-12-01T12:00:00.000Z')
const ago = (ms: number) => new Date(NOW - ms).toISOString()
/** An agent mid-step and a shell, as the main process stores them. */
const AGENT: BackgroundJob = {
  id: 'a1',
  kind: 'agent',
  name: 'Build approval box',
  startedAt: ago(7 * 60_000 + 5_000),
  activity: { tool: { name: 'Edit', summary: 'src/renderer/thread/TaskList.tsx' }, text: null, at: ago(20_000) },
}
const SHELL: BackgroundJob = { id: 'b1', kind: 'shell', name: 'codex review', startedAt: ago(40_000), activity: null }
const jobsList = () => screen.getByRole('list', { name: /running in background/ })
const jobRows = () => within(jobsList()).getAllByRole('listitem')

const rows = () => within(screen.getByRole('list', { name: 'Task list' })).getAllByRole('listitem')

afterEach(() => vi.useRealTimers())

describe('TaskList', () => {
  it('lists every step with its mark: done, in progress, to do', () => {
    render(<TaskList tasks={tasks()} />)
    expect(screen.getByRole('region', { name: 'Tasks' })).toBeInTheDocument()
    // Each row reads its mark, then its step.
    expect(rows().map((r) => r.textContent)).toEqual(['DoneRead the record', 'DoneParse the plan calls', 'In progressShow the list', 'To doWrite the report'])
    expect(rows().map((r) => r.getAttribute('data-status'))).toEqual(['completed', 'completed', 'in_progress', 'pending'])
    // Each mark is read out, not left to its icon.
    expect(within(rows()[0]!).getByText('Done', { selector: 'span' })).toBeInTheDocument()
    expect(within(rows()[2]!).getByText('In progress', { selector: 'span' })).toBeInTheDocument()
    expect(within(rows()[3]!).getByText('To do', { selector: 'span' })).toBeInTheDocument()
  })

  it('collapses to one line naming the count and the current step, and opens again', () => {
    render(<TaskList tasks={tasks()} />)
    const toggle = screen.getByRole('button', { name: /2 of 4 done/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('list', { name: 'Task list' })).not.toBeInTheDocument()
    expect(toggle).toHaveTextContent('2 of 4 done: Show the list')
    fireEvent.click(toggle)
    expect(rows()).toHaveLength(4)
  })

  it('keeps jobs out of task steps and the composer with or without a plan', () => {
    const { rerender } = render(<TaskList tasks={tasks({ jobs: [AGENT, SHELL] })} />)
    expect(rows()).toHaveLength(4)
    expect(screen.queryByText('Build approval box')).toBeNull()
    expect(screen.queryByText('codex review')).toBeNull()
    rerender(<TaskList tasks={tasks({ steps: [], jobs: [AGENT] })} />)
    expect(screen.queryByRole('region')).toBeNull()
  })

  it('a fully done list stays while the turn runs, hides once it ends, and shows again when Chad expands it', () => {
    const done = STEPS.map((s) => ({ ...s, status: 'completed' as const }))
    const { rerender } = render(<TaskList tasks={tasks({ steps: done, turnOpen: true })} />)
    expect(screen.getByRole('region', { name: 'Tasks' })).toBeInTheDocument()
    // Jobs have their own panel and no longer keep a settled list on screen.
    rerender(<TaskList tasks={tasks({ steps: done, turnOpen: false, jobs: [SHELL] })} />)
    expect(screen.queryByRole('region', { name: 'Tasks' })).toBeNull()
    rerender(<TaskList tasks={tasks({ steps: done, turnOpen: false })} />)
    expect(screen.queryByRole('region', { name: 'Tasks' })).not.toBeInTheDocument()
  })

  it('a list Chad expanded himself stays shown after it settles', () => {
    const { rerender } = render(<TaskList tasks={tasks()} />)
    const toggle = screen.getByRole('button', { name: /2 of 4 done/ })
    fireEvent.click(toggle)
    fireEvent.click(toggle)
    const done = STEPS.map((s) => ({ ...s, status: 'completed' as const }))
    rerender(<TaskList tasks={tasks({ steps: done, turnOpen: false })} />)
    expect(rows()).toHaveLength(4)
    expect(screen.getByRole('button', { name: /4 of 4 done/ })).toBeInTheDocument()
  })
})

describe('BackgroundJobs', () => {
  const list = (...jobs: BackgroundJob[]) =>
    <BackgroundJobs rows={backgroundRows(jobs, null)} selected={null} onOpen={vi.fn()} />

  it('shows one line per job with kind, name and elapsed time, omitting tools and paths', () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setInterval', 'clearInterval'] })
    const { rerender } = render(list(AGENT, SHELL))
    expect(jobsList()).toHaveAccessibleName('2 jobs running in background')
    const [agent, shell] = jobRows()
    expect(agent).toHaveTextContent(/^AgentBuild approval box7m$/)
    expect(shell).toHaveTextContent(/^Commandcodex review40s$/)
    expect(within(jobsList()).queryByRole('button')).toBeNull()
    act(() => void vi.advanceTimersByTime(25_000))
    expect(shell).toHaveTextContent(/^Commandcodex review1m$/)
    rerender(list(SHELL))
    expect(jobsList()).toHaveAccessibleName('1 job running in background')
    expect(screen.queryByText('Build approval box')).toBeNull()
  })

  it('uses fallback names, skips unknown times and never adds the latest message', () => {
    render(list({ ...AGENT, name: null, startedAt: null, activity: { tool: null, text: 'Reading', at: ago(1000) } },
      { ...SHELL, name: null, startedAt: null }))
    expect(jobRows().map(r => r.textContent)).toEqual(['AgentBackground agent', 'CommandBackground command'])
  })

  it('names a loop by its prompt when known', () => {
    const loop: BackgroundJob = { id: 'loop', kind: 'loop', name: 'Check tests', startedAt: null, activity: null }
    render(list(loop, { ...loop, id: 'c3', name: null }))
    expect(jobRows().map(r => r.textContent)).toEqual(['LoopCheck tests', 'LoopScheduled loop'])
  })
})
