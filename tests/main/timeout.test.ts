import { afterEach, describe, expect, it, vi } from 'vitest'
import { unlessAborted, waitAtMost } from '../../src/main/timeout'

it('handles the failure of a promise whose signal had already aborted', async () => {
  const unhandled = vi.fn()
  process.on('unhandledRejection', unhandled)
  try {
    const onAbort = vi.fn()
    const work = Promise.reject(new Error('Too late'))
    await expect(unlessAborted(work, AbortSignal.abort(new Error('Stopped')), onAbort)).rejects.toThrow('Stopped')
    await new Promise(resolve => setImmediate(resolve))
    expect(unhandled).not.toHaveBeenCalled()
    expect(onAbort).toHaveBeenCalledTimes(1)
  } finally {
    process.off('unhandledRejection', unhandled)
  }
})

describe('waitAtMost', () => {
  afterEach(() => vi.useRealTimers())

  it('is true when the promise settles in time, either way, and false once the time passes', async () => {
    expect(await waitAtMost(Promise.resolve('done'), 1_000)).toBe(true)
    expect(await waitAtMost(Promise.reject(new Error('refused')), 1_000)).toBe(true)
    vi.useFakeTimers()
    const waited = waitAtMost(new Promise(() => {}), 1_000)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await waited).toBe(false)
  })

  it('clears its timer once the promise settles', async () => {
    vi.useFakeTimers()
    expect(await waitAtMost(Promise.resolve(), 1_000)).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })
})
