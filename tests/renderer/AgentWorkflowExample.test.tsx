import { act, fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { AgentWorkflowExample } from '../../src/renderer/composer/AgentWorkflowExample'
import { agentWorkflowExamples } from '../../src/renderer/composer/agentWorkflowExamples'
import { Covered } from '../../src/renderer/state/covered'

it('keeps one agent example timer only while visible and idle', () => {
  vi.useFakeTimers()
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  const motion = Object.assign(new EventTarget(), { matches: false })
  vi.stubGlobal('matchMedia', () => motion)
  const preview = (visible = true, paused = false, covered = false) => (
    <Covered.Provider value={covered}><AgentWorkflowExample visible={visible} paused={paused} /></Covered.Provider>
  )
  const { rerender, unmount } = render(preview())
  const example = () => screen.getByText(/^For example,/)
  const next = () => act(() => { vi.advanceTimersToNextTimer() })
  const motionChanged = () => act(() => { motion.dispatchEvent(new Event('change')) })

  try {
    expect(vi.getTimerCount()).toBe(0)
    expect(example()).toHaveTextContent(agentWorkflowExamples[0])
    visibility.mockReturnValue('visible')
    fireEvent(document, new Event('visibilitychange'))
    fireEvent(document, new Event('visibilitychange'))
    expect(vi.getTimerCount()).toBe(1)

    expect(agentWorkflowExamples).toHaveLength(15)
    expect(new Set(agentWorkflowExamples).size).toBe(15)
    for (const request of agentWorkflowExamples.slice(1)) {
      next()
      expect(example()).toHaveTextContent(request)
      expect(vi.getTimerCount()).toBe(1)
    }
    next()
    expect(example()).toHaveTextContent(agentWorkflowExamples[0])

    visibility.mockReturnValue('hidden')
    fireEvent(document, new Event('visibilitychange'))
    expect(vi.getTimerCount()).toBe(0)
    visibility.mockReturnValue('visible')
    fireEvent(document, new Event('visibilitychange'))
    expect(vi.getTimerCount()).toBe(1)
    expect(example()).toHaveTextContent(agentWorkflowExamples[0])

    motion.matches = true
    motionChanged()
    expect(vi.getTimerCount()).toBe(0)
    rerender(preview(true, false, true))
    rerender(preview())
    expect(vi.getTimerCount()).toBe(0)
    motion.matches = false
    motionChanged()
    expect(vi.getTimerCount()).toBe(1)

    rerender(preview(true, false, true))
    expect(vi.getTimerCount()).toBe(0)
    rerender(preview(true, true))
    expect(vi.getTimerCount()).toBe(0)
    rerender(preview(false))
    expect(vi.getTimerCount()).toBe(0)
    expect(screen.queryByText(/^For example,/)).toBeNull()
    rerender(preview())
    expect(vi.getTimerCount()).toBe(1)
    unmount()
    fireEvent(document, new Event('visibilitychange'))
    motionChanged()
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})
