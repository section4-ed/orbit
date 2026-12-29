import { Button, Text, useHoverTooltip } from '@orbit/design-system'
import { Check, Copy, Play, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { CLI_CHECK_INTERVAL, type CliUpdate } from '../../shared/agents'
import type { OrbitBridge } from '../../shared/bridge'
import { useAction } from '../state/useAction'
import { useAgents } from '../state/useAgents'
import { useCopy } from '../state/useCopy'
import { usePollWhileShown } from '../state/usePollWhileShown'
import { useDocumentVisible } from '../state/attended'
import { useCovered } from '../state/covered'
import styles from './FooterAlerts.module.css'

type Api = OrbitBridge['agents']
const names = { claude: 'Claude Code', codex: 'ChatGPT', gemini: 'Antigravity', copilot: 'Copilot CLI' }
const key = (item: CliUpdate) => `orbit.cliUpdate.${item.provider}`

export function useCliUpdate(api: Api | undefined, slotFree: boolean) {
  const { detected, onboarded } = useAgents()
  const covered = useCovered()
  const visible = useDocumentVisible()
  const shown = slotFree && !covered && visible
  const [items, setItems] = useState<CliUpdate[]>([])
  // Keep a running action through notice reordering. A failure can outlive the offer.
  const [active, retain] = useState<CliUpdate | null>(null)
  const stopping = useRef(false)
  const { run, error } = useAction()
  const [failedName, failure] = useState<string | null>(null)
  const current = useRef(shown)
  current.current = shown
  const [refreshDue, deferRefresh] = useState(false)
  const generation = useRef(0)
  const read = useCallback(async () => {
    if (!api || !detected || !onboarded) return
    const id = ++generation.current
    const updates = await api.updates().catch(() => [])
    if (id !== generation.current) return
    deferRefresh(false)
    setItems(updates.filter(item => localStorage.getItem(key(item)) !== item.available))
  }, [api, detected, onboarded])
  const item = active ?? items.find(row => detected?.[row.provider] === 'installed')
  const pending = !!item || refreshDue
  // A pending notice gets one fresh read on reveal, including after a manual update in Settings.
  const poll = api && detected && onboarded && (!pending || shown) ? read : null
  usePollWhileShown(poll, CLI_CHECK_INTERVAL)
  useEffect(() => {
    if (!pending || !shown) return
    const focus = () => { if (document.visibilityState === 'visible') void read() }
    window.addEventListener('focus', focus)
    return () => window.removeEventListener('focus', focus)
  }, [pending, shown, read])
  const problem = failedName && error
  if (!api || (!item && !problem)) return null
  const dismiss = (offer: CliUpdate) => {
    localStorage.setItem(key(offer), offer.available)
    setItems(rows => rows.filter(row => row.provider !== offer.provider || row.available !== offer.available))
  }
  const apply = (offer: CliUpdate) => void run(async () => {
    stopping.current = false
    failure(names[offer.provider])
    retain(offer)
    try {
      await api.applyUpdate(offer.provider, offer.installed, offer.available)
      if (offer.action === 'native') {
        // Invalidate reads that began before verification. Never show the old offer
        // while a refresh deferred behind Settings is waiting to complete.
        generation.current++
        setItems(rows => rows.filter(row => row.provider !== offer.provider))
        if (!current.current) deferRefresh(true)
      }
    } finally {
      if (current.current && !stopping.current) await read()
      retain(null)
    }
  })
  if (!shown) return null
  return <>
    {problem && <div className={styles.alerts}>
      <Text role="alert" variant="body-xs" tone="system-destructive">{failedName} · {problem}</Text>
      <Button size="xs" hierarchy="ghost" iconOnly startIcon={<X />} aria-label="Dismiss update error" onClick={() => failure(null)} />
    </div>}
    {item && <CliUpdateNotice key={key(item) + item.available} item={item} dismiss={() => dismiss(item)}
      busy={!!active} apply={() => apply(item)} stop={() => {
        stopping.current = true
        void api.stop(item.provider, true).catch(() => {})
      }} />}
  </>
}

function CliUpdateNotice({ item, dismiss, busy, apply, stop }: {
  item: CliUpdate; busy: boolean; dismiss(): void; apply(): void; stop(): void
}) {
  const { provider, installed, available, command, action } = item
  const name = names[provider]
  const { copied, copy } = useCopy(command ?? '', 2500)
  const { trigger, tooltip } = useHoverTooltip<HTMLButtonElement>(command ?? '', { describes: false })
  return (
    <section className={styles.alerts} aria-label="Provider update" aria-live="polite">
      <Text variant="body-xs" tone="secondary">{busy ? (action === 'chatgpt' ? 'Opening ChatGPT…' : `Updating ${name}…`) : `${name} update available`}</Text>
      <Text variant="body-xs" tone="secondary" className={styles.versions}>{installed} → {available}</Text>
      {busy ? action === 'native' && <Button hierarchy="link" size="xs" onClick={stop}>Stop</Button>
        : action !== 'copy' && <Button hierarchy="link" size="xs" startIcon={<Play />} aria-label={action === 'chatgpt' ? 'Open ChatGPT to check for updates' : `Update ${name}`} onClick={apply}>
          {action === 'chatgpt' ? 'Open ChatGPT' : 'Update'}
        </Button>}
      {command && !busy && <Button size="xs" hierarchy="ghost" iconOnly={action !== 'copy'} startIcon={copied === 'yes' ? <Check /> : <Copy />}
        {...trigger} aria-description={command} aria-label={`Copy update command for ${name}`} onClick={copy}>{action === 'copy' ? (copied === 'yes' ? 'Copied' : 'Copy command') : undefined}</Button>}
      {tooltip}
      {!busy && <Button size="xs" hierarchy="ghost" iconOnly startIcon={<X />} aria-label={`Dismiss ${name} update`} onClick={dismiss} />}
      {copied === 'failed' && <Text role="alert" variant="body-xs" tone="system-destructive">{command}</Text>}
    </section>
  )
}
