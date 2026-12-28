import { Button, Text } from '@orbit/design-system'
import { ChevronRight, X } from 'lucide-react'
import { useContext, useState } from 'react'
import { keptNoticeNumber, type SessionNotification } from '../../shared/notifications'
import { parseOrbitUrl } from '../../shared/orbitLinks'
import { SessionNames } from '../sessionNames'
import { UNTITLED_SESSION } from '../../shared/runs'
import { useAction } from '../state/useAction'
import { openSessionNotice, type NoticeBridge } from '../state/useNotifications'
import shared from '../shared.module.css'
import styles from './FooterAlerts.module.css'

/** Show the newest arrival first. Paging never acknowledges a message. */
export function FooterAlerts({ bridge, alerts }: { bridge: NoticeBridge; alerts: SessionNotification[] }) {
  const [selection, select] = useState<{ newest: string; id: string }>()
  const newest = alerts[0]!.id
  const index = selection?.newest === newest ? Math.max(0, alerts.findIndex(n => n.id === selection.id)) : 0
  const notice = alerts[index]!
  return (
    <section className={styles.alerts} aria-label="Session alerts" aria-live="polite" aria-atomic="true">
      <div className={styles.header}>
        <Text variant="body-emphasis-sm" tone={notice.needsYou ? 'system-warning' : 'secondary'}>{notice.title}</Text>
        {alerts.length > 1 && (
          <Button size="xs" hierarchy="ghost" endIcon={<ChevronRight />} aria-label={`Next alert, ${index + 1} of ${alerts.length}`}
            onClick={() => select({ newest, id: alerts[(index + 1) % alerts.length]!.id })}>
            {index + 1}/{alerts.length}
          </Button>
        )}
        <Dismiss key={notice.id} bridge={bridge} notice={notice} />
      </div>
      <Detail key={notice.id} bridge={bridge} notice={notice} />
    </section>
  )
}

type AlertProps = { bridge: NoticeBridge; notice: SessionNotification }

function Dismiss({ bridge, notice }: AlertProps) {
  const action = useAction()
  return <>
    <Button size="xs" hierarchy="ghost" iconOnly startIcon={<X />} aria-label="Dismiss footer alert"
      disabled={action.busy} onClick={() => void action.run(() => bridge.notifications.dismissFooter(keptNoticeNumber(notice)))} />
    {action.error && <Text variant="body-xs" tone="system-destructive" role="alert">{action.error}</Text>}
  </>
}

function Detail({ bridge, notice }: AlertProps) {
  const action = useAction()
  const open = () => void action.run(() => openSessionNotice(bridge, notice))
  // Needs you can name a group in the menu. Link the waiting member by its own name when available.
  const sessionName = useContext(SessionNames)
  const link = parseOrbitUrl(notice.link)
  const title = (link && sessionName(link)) || notice.session.trim() || UNTITLED_SESSION
  return <>
    <Text variant="body-emphasis-sm" tone="accent-blue" className={styles.title} title={title}>
      {notice.link.startsWith('run:')
        ? <button className={shared.link} type="button" onClick={open}>{title}</button>
        : <a className={shared.link} href={notice.link} onClick={event => { event.preventDefault(); open() }}>{title}</a>}
    </Text>
    {notice.body && <Text variant="body-xs" tone="secondary" className={styles.body} title={notice.body}>{notice.body}</Text>}
    {action.error && <Text variant="body-xs" tone="system-destructive" role="alert">{action.error}</Text>}
  </>
}
