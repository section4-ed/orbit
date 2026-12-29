import { randomUUID } from 'node:crypto'
import { trimmedText } from '../shared/guards'
import { errorMessage } from '../shared/errors'
import { settingsSectionOf } from '../shared/navigate'
import { parseOrbitUrl, SESSION_ID } from '../shared/orbitLinks'

/** A desktop notice, with the session as its subtitle and a local route for a click. */
export interface SessionNotice {
  title: string
  body: string
  /** The session's title, as its card shows it. */
  session: string
  link: string
  /** True only for Orbit's own notice of a session entering Needs you; what a session sends never is. */
  needsYou?: boolean
}

/**
 * How a notification Orbit sent stands when the notify call answers: shown, or `waiting` when macOS neither showed nor
 * refused it within SHOW_WAIT_MS (most often it is asking the user to allow Orbit's notifications).
 */
export type NoticeOutcome = 'shown' | 'waiting'

/** Shows a session's notification and says how it stands; rejects with why when it cannot (none in this launch, or macOS refused it). */
export type ShowNotice = (notice: SessionNotice) => Promise<NoticeOutcome>

/**
 * Each notice listed by `keep` (Orbit's bell) first, then shown by `show`: so one macOS does not show is still listed,
 * and the refusal says so, so the agent does not send it again. A failure to list it is logged and never stops it
 * showing. Without `show` (this Mac shows no notifications from Orbit), the call says Orbit cannot show them.
 */
export function listedNotices(keep: (notice: SessionNotice) => void, show?: ShowNotice): ShowNotice {
  return async (notice) => {
    let listed = true
    try {
      keep(notice)
    } catch (err) {
      listed = false
      console.error('[orbit] a notification could not be listed in the bell:', err)
    }
    try {
      if (!show) throw new Error('Orbit cannot show notifications in this launch.')
      return await show(notice)
    } catch (err) {
      if (!listed) throw err
      throw new Error(`${errorMessage(err)} It is listed in Orbit's notifications (the bell) all the same, so do not send it again.`)
    }
  }
}

const GRAPHEMES = new Intl.Segmenter()
export const NOTICE_TITLE_CHARS = 100
export const NOTICE_BODY_CHARS = 500

/** A notification field as text: trimmed, '' when absent (or null) or blank, refused when not text or past `max` characters (graphemes, as the user sees them). */
export function noticeText(value: unknown, name: string, max: number): string {
  if (value != null && typeof value !== 'string') throw new Error(`${name} must be text`)
  const text = trimmedText(value) ?? ''
  // Text never has more graphemes than UTF-16 units, so only longer text is counted, and only up to one past `max`.
  if (text.length > max) {
    let count = 0
    for (const _ of GRAPHEMES.segment(text)) if (++count > max) throw new Error(`${name} is longer than ${max} characters; shorten it`)
  }
  return text
}

/** The part of Electron's Notification Orbit uses, so tests can pass a fake. */
export interface NativeNotice {
  readonly id: string
  on(event: 'show' | 'click' | 'close', listener: () => void): unknown
  on(event: 'failed', listener: (event: unknown, error: string) => void): unknown
  show(): void
}

export interface NoticeDeps {
  create(options: { id: string; title: string; subtitle: string; body: string }): NativeNotice
  /** macOS notifications still in Notification Center, checked at launch and after batches of deliveries. */
  history?(): Promise<NativeNotice[]>
  /** Opens the session, Settings page or window identified by the notice. */
  open(link: string): void
}

const ROUTE_ID = /^orbit-notice-v1:[a-f0-9-]{36}:(.*)$/

/** Only local navigation targets go in Notification Center's identifier. */
function isNoticeRoute(link: string): boolean {
  if (link !== link.trim()) return false
  if (link === '' || parseOrbitUrl(link)) return true
  if (link.startsWith('run:')) return SESSION_ID.test(link.slice(4))
  const section = settingsSectionOf(link)
  return section !== null && /^[a-z-]{1,40}$/.test(section)
}

/**
 * How long a notification waits for macOS to show or refuse it before the call answers waiting. macOS holds the first
 * one until the user answers its "Allow notifications?" prompt, which can take any time, and the agent must not stall on it.
 */
export const SHOW_WAIT_MS = 5_000

export type DesktopNoticeOutcome =
  | { state: 'shown' | 'deferred' }
  | { state: 'refused'; reason: string }

/** Compatibility with the existing notice callers, including the notify tool. */
export function desktopNoticeSender(deliver: (notice: SessionNotice) => Promise<DesktopNoticeOutcome>): ShowNotice {
  return async (notice) => {
    const result = await deliver(notice)
    if (result.state === 'refused') {
      throw new Error(`macOS did not show the notification (${result.reason}). Notifications from Orbit may be off: the user can turn them on in System Settings > Notifications > Orbit.`)
    }
    return result.state === 'shown' ? 'shown' : 'waiting'
  }
}

export function nativeNotices(deps: NoticeDeps, held = new Map<string, NativeNotice>()) {
  // Electron drops the click handler when the wrapper is collected, and can also withdraw a new notice from the OS.
  // Keep each known live wrapper until a terminal event. A count limit would remove notices macOS still has.
  // macOS may remove delivered notifications without sending close. Reconcile
  // only older deliveries, never a pending permission prompt or a newer notice.
  let delivered = 0
  let reconciling = false
  const shown = new Set<string>()
  async function reconcile() {
    if (!deps.history || reconciling || ++delivered < 50) return
    delivered = 0
    reconciling = true
    const previous = new Set(shown)
    try {
      for (const notice of await deps.history()) previous.delete(notice.id)
      for (const id of previous) {
        held.delete(id)
        shown.delete(id)
      }
    } catch (err) {
      console.warn('[orbit] could not reconcile desktop notifications:', errorMessage(err))
    } finally {
      reconciling = false
    }
  }

  function hold(n: NativeNotice, link: string): () => boolean {
    const id = n.id
    const release = () => {
      if (held.get(id) !== n) return false
      shown.delete(id)
      return held.delete(id)
    }
    held.set(id, n)
    n.on('close', release)
    n.on('click', () => {
      if (release()) deps.open(link)
    })
    return release
  }

  async function restore(): Promise<void> {
    if (!deps.history) return
    try {
      for (const n of await deps.history()) {
        const link = ROUTE_ID.exec(n.id)?.[1]
        if (link !== undefined && isNoticeRoute(link) && !held.has(n.id)) {
          hold(n, link)
          shown.add(n.id)
        }
      }
    } catch (err) {
      console.warn('[orbit] could not restore desktop notification clicks:', errorMessage(err))
    }
  }

  async function deliver(notice: SessionNotice): Promise<DesktopNoticeOutcome> {
    const uuid = randomUUID()
    const id = isNoticeRoute(notice.link) ? `orbit-notice-v1:${uuid}:${notice.link}` : uuid
    let n: NativeNotice
    try {
      n = deps.create({ id, title: notice.title, subtitle: notice.session, body: notice.body })
    } catch (err) {
      return { state: 'refused', reason: errorMessage(err) }
    }
    return new Promise((resolve) => {
      const release = hold(n, notice.link)
      let outcome: DesktopNoticeOutcome | undefined
      const finish = (result: DesktopNoticeOutcome) => {
        if (outcome) return
        outcome = result
        clearTimeout(waited)
        resolve(result)
      }
      const waited = setTimeout(() => finish({ state: 'deferred' }), SHOW_WAIT_MS)
      const refuse = (reason: string) => {
        if (!release()) return
        if (outcome?.state === 'deferred') console.warn(`[orbit] macOS refused a deferred notification: ${reason}`)
        finish({ state: 'refused', reason })
      }
      n.on('show', () => {
        if (held.get(id) === n && !shown.has(id)) {
          void reconcile()
          shown.add(id)
        }
        finish({ state: 'shown' })
      })
      n.on('failed', (_event, error) => refuse(error))
      try {
        n.show()
      } catch (err) {
        refuse(errorMessage(err))
      }
    })
  }

  return { deliver, restore }
}
