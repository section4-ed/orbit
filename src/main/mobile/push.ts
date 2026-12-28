import type { DatabaseSync } from 'node:sqlite'
import { stmt } from '../store/db'
import { type Push, validPushRegistration } from './apns'

type Item = { key: string; event: string; state: string }
type Delivery = 'pending' | 'sent' | 'local'

/** One authenticated Home connection. Polls and pushes compete for the same receipt. */
export function attentionPush(db: DatabaseSync, send: Push) {
  let registration: { token: string; subscription: string; controller: AbortController } | undefined
  let expires = 0
  let timer: NodeJS.Timeout | undefined
  let failed = false
  const events = new Map<string, Delivery>()

  function stop() {
    clearTimeout(timer)
    registration?.controller.abort()
    registration = undefined
    events.clear()
    failed = false
  }

  function active() {
    if (registration && Date.now() >= expires) stop()
    return registration !== undefined
  }

  function record(event: string, status: Delivery) {
    events.set(event, status)
    if (events.size > 8192) events.delete(events.keys().next().value!)
  }

  // A dismissed notification disappears from iOS before the next poll. Preserve only its
  // peer-scoped digest across Mac restarts. Revoke clears these with the other mobile receipts.
  function accepted(event: string) {
    return !!stmt(db, "SELECT 1 FROM mobile_receipts WHERE id=? AND status='sent'").get('push:' + event)
  }

  return {
    stop, active,
    register(token: unknown, subscription: unknown, lease: number) {
      if (typeof token !== 'string' || typeof subscription !== 'string' || !validPushRegistration(token, subscription)) {
        if (registration) stop()
        return
      }
      if (!active() || registration?.token !== token || registration.subscription !== subscription) {
        stop()
        registration = { token, subscription, controller: new AbortController() }
      }
      expires = Date.now() + lease
      clearTimeout(timer)
      timer = setTimeout(stop, lease)
      timer.unref()
    },
    // A poll that got here first already owns delivery (including the quiet initial baseline).
    sample(items: Item[]) {
      const registeredDevice = active()
      for (const item of items) {
        if (item.state === 'needsYou' && !events.has(item.event)) {
          record(item.event, accepted(item.event) ? 'sent' : 'local')
        }
      }
      return {
        registeredDevice, failedPush: failed,
        items: items.map(item => {
          const push = events.get(item.event)
          return push && push !== 'local' ? { ...item, push } : item
        }),
      }
    },
    async notify({ key, event }: Item) {
      if (!active() || !registration || events.has(event)) return
      try {
        if (accepted(event)) return record(event, 'sent')
      } catch { return }
      const current = registration
      record(event, 'pending')
      const { token, subscription, controller } = current
      let status = 0
      try { status = await send({ token, subscription, key, event }, controller.signal) } catch { /* Fall back to polling. */ }
      if (registration !== current) return
      failed = status !== 200
      record(event, failed ? 'local' : 'sent')
      if (status === 200) {
        try {
          stmt(db, "INSERT OR IGNORE INTO mobile_receipts(id,hash,status) VALUES(?,?,'sent')").run('push:' + event, event)
        } catch { /* The in-memory receipt still protects this connection. */ }
      }
      if (status === 410) stop()
    },
  }
}
