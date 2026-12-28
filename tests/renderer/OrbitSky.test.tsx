import { fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Covered } from '../../src/renderer/state/covered'
import { OrbitSky } from '../../src/renderer/OrbitSky'

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const local = (hour: number, minute = 0) => new Date(2026, 4, 1, hour, minute).getTime()

it('uses local time for the glow and keeps a still, decorative eclipse in every phase', () => {
  const { container, rerender } = render(<OrbitSky clockAt={local(0)} />)
  const sky = container.querySelector('svg')!
  expect(sky).toHaveAttribute('aria-hidden', 'true')
  expect(container.querySelector('canvas, animate, animateTransform')).toBeNull()
  const artwork = sky.innerHTML
  for (const [hour, color] of [
    [0, 'var(--night)'], [6, 'var(--night), var(--morning) 50%'], [7, 'var(--morning)'],
    [10, 'var(--morning), var(--day) 50%'], [14, 'var(--day)'], [17, 'var(--day), var(--dusk) 50%'],
    [18, 'var(--dusk)'], [20, 'var(--dusk), var(--night) 50%'], [23, 'var(--night)'],
  ] as const) {
    rerender(<OrbitSky clockAt={local(hour)} />)
    expect(sky.style.getPropertyValue('--glow')).toContain(color)
    expect(sky.innerHTML).toBe(artwork)
  }
})

it.each(['hidden', 'covered'])('shares the board clock and writes only a changed glow after the page is %s', (pause) => {
  vi.useFakeTimers()
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  const view = (clockAt: number, covered = false) => (
    <Covered.Provider value={covered}><OrbitSky clockAt={clockAt} /></Covered.Provider>
  )
  const { container, rerender, unmount } = render(view(local(12)))
  const sky = container.querySelector('svg')!
  const changes = new MutationObserver(() => {})
  changes.observe(sky, { attributes: true, attributeFilter: ['style'] })
  const tick = (clockAt: number, paused = false) => {
    if (pause === 'hidden') {
      visibility.mockReturnValue(paused ? 'hidden' : 'visible')
      fireEvent(document, new Event('visibilitychange'))
    }
    rerender(view(clockAt, pause === 'covered' && paused))
  }
  tick(local(12, 1))
  tick(local(12, 1), true)
  tick(local(13), true)
  tick(local(13))
  expect(changes.takeRecords()).toHaveLength(0)
  tick(local(16, 30))
  expect(changes.takeRecords()).toHaveLength(1)
  tick(local(17), true)
  tick(local(18), true)
  expect(changes.takeRecords()).toHaveLength(0)
  tick(local(18))
  expect(changes.takeRecords()).toHaveLength(1)
  expect(sky.style.getPropertyValue('--glow')).toBe('var(--dusk)')
  expect(vi.getTimerCount()).toBe(0)
  changes.disconnect()
  unmount()
  expect(vi.getTimerCount()).toBe(0)
})
