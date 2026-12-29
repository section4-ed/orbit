// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { turnNotices } from '../../src/main/attention'
import { DeepLinks, resolveLink } from '../../src/main/deepLink'
import { keeperNotices } from '../../src/main/keeper/notify'
import { desktopNoticeSender, listedNotices, type NativeNotice, nativeNotices, SHOW_WAIT_MS } from '../../src/main/notices'
import { dbPath } from '../../src/main/paths'
import { openDb } from '../../src/main/store/db'
import { createRun, reportsToAgent } from '../../src/main/store/runs'
import { setSetting } from '../../src/main/store/settings'
import { NAVIGATE_CHANNEL } from '../../src/shared/navigate'

it('a detached notification reads the saved preference at delivery and uses the existing defaults when unset', () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-notices-'))
  vi.stubEnv('ORBIT_HOME', root)
  const db = openDb(dbPath())
  try {
    const show = vi.fn()
    const log = vi.fn()
    const send = keeperNotices(log, show)
    const title = vi.fn(() => 'Finished')
    send('Orbit', title, 'notices.finished')
    send('Orbit', 'Question', 'notices.blocked')
    send('Orbit', 'Approval', 'notices.approval')
    expect(show.mock.calls).toEqual([['Orbit', 'Question'], ['Orbit', 'Approval']])

    expect(title).not.toHaveBeenCalled()
    setSetting(db, 'notices.approval', 'off')
    setSetting(db, 'notices.finished', 'on')
    send('Orbit', title, 'notices.finished')
    send('Orbit', 'Approval', 'notices.approval')
    expect(title).toHaveBeenCalledTimes(1)
    setSetting(db, 'notices.blocked', 'off')
    send('Orbit', 'Error', 'notices.blocked')
    expect(show.mock.calls).toEqual([['Orbit', 'Question'], ['Orbit', 'Approval'], ['Orbit', 'Finished']])
    expect(log).not.toHaveBeenCalled()
  } finally {
    db.close()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  }
})

/** A listener as the fake calls it: every event gets Electron's event object and, for `failed`, the error. */
type Listener = (event: unknown, error: string) => void

function fakeNotice(id: string, reply: string) {
  const listeners = new Map<string, Listener>()
  const fire = (event: string, error = '') => listeners.get(event)?.({}, error)
  const notice = {
    id,
    on: (event: string, listener: Listener) => listeners.set(event, listener),
    show: vi.fn(() => {
      if (reply === 'throw') throw new Error('native failure')
      if (reply === 'show') fire('show')
      else if (reply !== 'silent') fire('failed', reply)
    }),
  }
  return { notice, fire }
}

/**
 * Native notifications that record what each was made with, and let a test click, close or show one. On show() macOS
 * answers `reply`: 'show' shows it, 'silent' says nothing (it is asking the user), 'throw' throws, and any other text
 * refuses it with that error. `held` is the set nativeNotices keeps them in.
 */
function fakeNotices(reply = 'show', open = vi.fn<(link: string) => void>(), history?: () => Promise<NativeNotice[]>) {
  const made: (ReturnType<typeof fakeNotice> & { options: { id: string; title: string; subtitle: string; body: string } })[] = []
  const held = new Map<string, NativeNotice>()
  const { deliver, restore } = nativeNotices(
    {
      create: (options) => {
        const native = fakeNotice(options.id, reply)
        made.push({ options, ...native })
        return native.notice
      },
      open,
      history,
    },
    held,
  )
  return { made, held, open, show: desktopNoticeSender(deliver), deliver, restore }
}

const NOTICE = { title: 'Build finished', body: 'All tests pass.', session: 'Fix the build', link: 'orbit://session/claude/abc' }

const noticeRun = (db: ReturnType<typeof openDb>, nativeRef: string) => createRun(db, {
  instruction: 'A synthetic task', provider: 'claude', model: 'synthetic-model', effort: null,
  permissionProfile: 'auto', folder: '/synthetic', nativeRef,
})

describe('session notifications', () => {
  it('shows the notice with the session as its subtitle, settled once macOS shows it', async () => {
    const { made, deliver } = fakeNotices()
    expect(await deliver(NOTICE)).toEqual({ state: 'shown' })
    expect(made.map((m) => m.options)).toEqual([{
      id: expect.any(String), title: 'Build finished', subtitle: 'Fix the build', body: 'All tests pass.',
    }])
  })

  it('a click opens the session it is from', async () => {
    const { made, open, show } = fakeNotices()
    await show(NOTICE)
    made[0]!.fire('click')
    expect(open).toHaveBeenCalledWith('orbit://session/claude/abc')
  })

  it('keeps the oldest of 51 notices routable and processes duplicate native clicks once', async () => {
    const { made, held, open, show, restore } = fakeNotices()
    await restore()
    for (let i = 0; i < 51; i++) await show({ ...NOTICE, link: `orbit://session/claude/s${i}` })
    expect([...held.values()]).toEqual(made.map((m) => m.notice))
    made[0]!.fire('click')
    made[0]!.fire('click')
    expect(open).toHaveBeenCalledExactlyOnceWith('orbit://session/claude/s0')
    expect(held.size).toBe(50)
  })

  it('releases dismissed wrappers without a close event and preserves visible notification routes', async () => {
    const history = vi.fn(async (): Promise<NativeNotice[]> => [])
    const { show, held, made, open } = fakeNotices('show', vi.fn(), history)
    await show(NOTICE)
    history.mockResolvedValue([made[0]!.notice])
    for (let i = 1; i < 50; i++) await show(NOTICE)
    expect(history).toHaveBeenCalledOnce()
    expect([...held.values()]).toEqual([made[0]!.notice, made[49]!.notice])
    made[0]!.fire('click')
    expect(open).toHaveBeenCalledExactlyOnceWith(NOTICE.link)
  })

  it('on restart restores 51 routes once and opens the exact oldest session with the window closed', async () => {
    const first = fakeNotices()
    for (let i = 0; i < 51; i++) await first.show({ ...NOTICE, link: `orbit://session/claude/s${i}` })
    // OS history is independent of the first launch's JS objects and contains other, unrelated IDs.
    const restored = first.made.map(({ options }) => fakeNotice(options.id, 'show'))
    const duplicate = fakeNotice(restored[0]!.notice.id, 'show')
    const unrelated = fakeNotice('some-other-notice', 'show')
    const history = vi.fn(async () => [...restored, duplicate, unrelated].map(({ notice }) => notice))
    const db = openDb(':memory:')
    try {
      const run = noticeRun(db, 's0')
      const links = new DeepLinks()
      const send = vi.fn()
      const focus = vi.fn()
      const createWindow = vi.fn(() => ({ isMinimized: () => false, restore: vi.fn(), focus, webContents: { send } }))
      links.ready({ resolve: (link) => resolveLink(db, link), window: () => null, createWindow, log: vi.fn() })
      const second = fakeNotices('show', vi.fn(link => links.open(link)), history)
      await second.restore()
      expect(history).toHaveBeenCalledOnce()
      expect(second.held.size).toBe(51)
      expect(restored.every(({ notice }) => notice.show.mock.calls.length === 0)).toBe(true)
      unrelated.fire('click')
      duplicate.fire('click')
      restored[0]!.fire('click')
      restored[0]!.fire('click')
      expect(createWindow).toHaveBeenCalledOnce()
      expect(focus).toHaveBeenCalledOnce()
      expect(send).toHaveBeenCalledExactlyOnceWith(NAVIGATE_CHANNEL)
      expect(links.take()).toBe(`run:${run.id}`)
      expect(history).toHaveBeenCalledOnce()
    } finally {
      db.close()
    }
  })

  it('uses distinct IDs for two intentional notices routing to the same session', async () => {
    const { made, show } = fakeNotices()
    await show(NOTICE)
    await show(NOTICE)
    expect(made[0]!.options.id).not.toBe(made[1]!.options.id)
  })

  it.each(['run:synthetic', 'settings:plugins', ''])('restores the local desktop route %j without resending', async (link) => {
    const first = fakeNotices()
    await first.show({ ...NOTICE, link })
    const restored = fakeNotice(first.made[0]!.options.id, 'show')
    const second = fakeNotices('show', vi.fn(), async () => [restored.notice])
    await second.restore()
    restored.fire('click')
    expect(second.open).toHaveBeenCalledExactlyOnceWith(link)
    expect(restored.notice.show).not.toHaveBeenCalled()
  })

  it('keeps routine child completions quiet and sends a child failure subject to focus suppression', () => {
    const db = openDb(':memory:')
    try {
      const run = noticeRun(db, 'child')
      db.prepare('UPDATE runs SET agent_started = 1 WHERE id = ?').run(run.id)
      const { made, show } = fakeNotices()
      const focused = vi.fn(() => false)
      const end = turnNotices({
        show, focused, viewing: () => true, enabled: () => true, log: vi.fn(),
        busy: (child) => reportsToAgent(db, child.id),
        endEvent: (_run, seq) => seq === 1 ? { type: 'turn.completed' } : { type: 'run.failed', message: 'Synthetic error' },
      })
      end({ ...run, status: 'idle', hasOutput: true }, 1)
      expect(made).toHaveLength(0)
      end({ ...run, status: 'failed' }, 2)
      expect(made.map(({ options }) => options.title)).toEqual(['Session failed'])
      focused.mockReturnValue(true)
      end({ ...run, status: 'failed' }, 3)
      expect(made).toHaveLength(1)
    } finally {
      db.close()
    }
  })

  it('lets a notification go once it is clicked, closed or refused', async () => {
    const shown = fakeNotices()
    await shown.show(NOTICE)
    await shown.show(NOTICE)
    shown.made[0]!.fire('click')
    shown.made[1]!.fire('close')
    expect(shown.held.size).toBe(0)
    const refused = fakeNotices('UNErrorDomain error 1')
    await expect(refused.show(NOTICE)).rejects.toThrow()
    expect(refused.held.size).toBe(0)
  })

  it('one macOS refuses rejects with why and where the user turns Orbit\'s notifications on', async () => {
    const { deliver, show } = fakeNotices('UNErrorDomain error 1')
    expect(await deliver(NOTICE)).toEqual({ state: 'refused', reason: 'UNErrorDomain error 1' })
    await expect(show(NOTICE)).rejects.toThrow('macOS did not show the notification (UNErrorDomain error 1)')
    await expect(show(NOTICE)).rejects.toThrow('System Settings > Notifications > Orbit')
  })

  it('answers waiting when macOS says nothing (asking the user to allow notifications), and a later click still opens the session', async () => {
    vi.useFakeTimers()
    try {
      const { made, open, deliver } = fakeNotices('silent')
      const outcome = deliver(NOTICE)
      await vi.advanceTimersByTimeAsync(SHOW_WAIT_MS)
      expect(await outcome).toEqual({ state: 'deferred' })
      made[0]!.fire('show')
      made[0]!.fire('click')
      expect(open).toHaveBeenCalledWith('orbit://session/claude/abc')
    } finally {
      vi.useRealTimers()
    }
  })

  it('logs a refusal that comes after the call answered waiting (the user chose Don\'t Allow), letting it go', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { made, held, show } = fakeNotices('silent')
      const outcome = show(NOTICE)
      await vi.advanceTimersByTimeAsync(SHOW_WAIT_MS)
      expect(await outcome).toBe('waiting')
      made[0]!.fire('failed', 'UNErrorDomain error 1')
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('UNErrorDomain error 1'))
      expect(warn.mock.calls.flat().join(' ')).not.toContain(NOTICE.title)
      expect(held.size).toBe(0)
    } finally {
      warn.mockRestore()
      vi.useRealTimers()
    }
  })

  it('one whose show() throws rejects with why and is let go', async () => {
    const { held, show } = fakeNotices('throw')
    await expect(show(NOTICE)).rejects.toThrow('native failure')
    expect(held.size).toBe(0)
  })
})

describe('listedNotices', () => {
  it('lists each notice before showing it, and answers as the shower does', async () => {
    const order: string[] = []
    const show = listedNotices(
      (n) => order.push(`kept ${n.title}`),
      async (n) => (order.push(`shown ${n.title}`), 'shown'),
    )
    await expect(show(NOTICE)).resolves.toBe('shown')
    expect(order).toEqual([`kept ${NOTICE.title}`, `shown ${NOTICE.title}`])
  })

  it('a notice macOS refuses stays listed, and the refusal is passed on', async () => {
    const kept: string[] = []
    const show = listedNotices((n) => kept.push(n.title), () => Promise.reject(new Error('macOS did not show the notification.')))
    await expect(show(NOTICE)).rejects.toThrow(
      /^macOS did not show the notification\. It is listed in Orbit's notifications \(the bell\) all the same, so do not send it again\.$/,
    )
    expect(kept).toEqual([NOTICE.title])
  })

  it('a failure to list it is logged, and the notice still shows', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const shown: string[] = []
    const show = listedNotices(
      () => {
        throw new Error('database is locked')
      },
      async (n) => (shown.push(n.title), 'shown'),
    )
    await expect(show(NOTICE)).resolves.toBe('shown')
    expect(shown).toEqual([NOTICE.title])
    expect(error).toHaveBeenCalledWith('[orbit] a notification could not be listed in the bell:', expect.objectContaining({ message: 'database is locked' }))
    error.mockRestore()
  })

  it('a notice neither listed nor shown passes the refusal on as it is, claiming no bell', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const show = listedNotices(
      () => {
        throw new Error('database is locked')
      },
      () => Promise.reject(new Error('macOS did not show the notification.')),
    )
    await expect(show(NOTICE)).rejects.toThrow(/^macOS did not show the notification\.$/)
    error.mockRestore()
  })

  it('where this Mac shows none, it still lists the notice and says Orbit cannot show it', async () => {
    const kept: string[] = []
    await expect(listedNotices((n) => kept.push(n.title))(NOTICE)).rejects.toThrow(
      "Orbit cannot show notifications in this launch. It is listed in Orbit's notifications (the bell) all the same",
    )
    expect(kept).toEqual([NOTICE.title])
  })
})
