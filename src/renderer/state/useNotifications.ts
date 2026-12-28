import { createContext, createElement, useCallback, useContext, type ReactNode } from 'react'
import { errorMessage } from '../../shared/errors'
import { keptNoticeNumber, type OrbitNotification, type SessionNotification } from '../../shared/notifications'
import type { ChangeEvent, OrbitBridge } from '../../shared/types'
import { useBridgeRead } from './useBridgeRead'

const isNotifications = (e: ChangeEvent) => e.kind === 'notifications'

export interface NotificationsRead {
  list: OrbitNotification[]
  alerts: SessionNotification[]
  /** Why the newest read failed, or null; a failed read shows no list rather than an empty one that looks like none. */
  error: string | null
}

const NONE: NotificationsRead = { list: [], alerts: [], error: null }

const Context = createContext(NONE)
export const useNotifications = () => useContext(Context)

export type NoticeBridge = Pick<OrbitBridge, 'notifications' | 'openLink'>

export function openSessionNotice(bridge: NoticeBridge, n: SessionNotification) {
  return n.link.startsWith('run:') ? bridge.notifications.openRun(keptNoticeNumber(n)) : bridge.openLink(n.link, null)
}

/** The bell and footer share one bounded read, including one catch-up when the window returns. */
export function NotificationsProvider({ bridge, children }: { bridge: Pick<OrbitBridge, 'notifications' | 'onChange'>; children: ReactNode }) {
  const read = useCallback(
    () =>
      bridge.notifications.list().then(
        (items): NotificationsRead => ({
          list: items.filter(n => n.kind !== 'session' || n.footer !== 'only'),
          alerts: items.filter((n): n is SessionNotification => n.kind === 'session' && !!n.footer),
          error: null,
        }),
        (err: unknown): NotificationsRead => ({ ...NONE, error: errorMessage(err) }),
      ),
    [bridge],
  )
  const value = useBridgeRead(bridge.onChange, read, isNotifications) ?? NONE
  return createElement(Context.Provider, { value }, children)
}
