import { Text } from '@orbit/design-system'
import { ArrowUpRight, ChevronDown, ChevronRight, Globe, MessageSquare } from 'lucide-react'
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import { HIDDEN_KEY } from '../../shared/agents'
import { rowUrl } from '../../shared/board'
import type { SessionFamily } from '../../shared/outside'
import { siteMessageLinks, type SiteMessageLink } from '../../shared/siteMessageLinks'
import type { SessionSite } from '../../shared/sites'
import type { SessionRef, ThreadItem } from '../../shared/thread'
import type { OrbitBridge, OutsideRow, SessionHit } from '../../shared/types'
import { useDocumentVisible } from '../state/attended'
import { useCovered } from '../state/covered'
import { sameData } from '../state/shareRows'
import styles from './ConversationPanel.module.css'

type VisibleLinks = { source: string; links: SiteMessageLink[] }
export const SessionSiteMessages = createContext<((value: VisibleLinks) => void) | undefined>(undefined)
const parsed = new WeakMap<ThreadItem, SiteMessageLink[]>()

// Use only messages already in the open thread. Unchanged items retain their parsed destinations.
export function useSiteMessages(source: string | null, items: ThreadItem[] | undefined, visible: boolean) {
  const publish = useContext(SessionSiteMessages)
  useEffect(() => {
    if (!publish || !visible || !source || !items) return
    const links = new Map<string, SiteMessageLink>()
    for (let i = items.length - 1; i >= Math.max(0, items.length - 64); i--) {
      const item = items[i]!
      if (item.kind !== 'assistant') continue
      let found = parsed.get(item)
      if (!found) {
        found = siteMessageLinks(item.text.slice(-32768))
        parsed.set(item, found)
      }
      for (const entry of found) {
        if (links.size < 64 || links.has(entry.url)) links.set(entry.url, entry)
      }
    }
    publish({ source, links: [...links.values()] })
  }, [source, items, visible, publish])
}

type Navigate = (ref: SessionRef, message?: SessionHit['message']) => void
const noLinks: SiteMessageLink[] = []

export function useSessionSites(bridge: OrbitBridge, top: OutsideRow | undefined,
  paused: boolean, sides: SessionFamily['children'], current: string | null, navigate?: Navigate) {
  const [messages, setMessages] = useState<VisibleLinks>()
  const publish = useCallback((next: VisibleLinks) => {
    setMessages(old => sameData(old, next) ? old : next)
  }, [])
  const visible = useDocumentVisible()
  const covered = useCovered()
  const read = bridge.sites?.outputs
  const members = useMemo(() => {
    const byUrl = new Map<string, OutsideRow>()
    function add(row?: OutsideRow) {
      const url = row && rowUrl(row)
      if (row && url) byUrl.set(url, row)
    }
    if (current) add(sides.find(member => member.row.id === current)?.row)
    add(top)
    for (const member of sides) {
      if (byUrl.size >= 24) break
      add(member.row)
    }
    return byUrl
  }, [top, sides, current])
  const source = members.keys().next().value
  const links = source && messages?.source === source ? messages.links : noLinks
  // A completed child can publish without the parent being revisited. Streaming steps
  // and unrelated board changes do not trigger a new index read.
  const scope = JSON.stringify([...members].map(([url, row]) => [url, row.lastTurn]))
  const [snapshot, setSnapshot] = useState<{ scope: string; sites: SessionSite[] }>()
  useEffect(() => {
    if (paused || !visible || covered || !source || !read) return
    const urls = (JSON.parse(scope) as [string, string][]).map(([url]) => url)
    let live = true
    let generation = 0
    const refresh = () => {
      if (!live) return
      const ticket = ++generation
      void read(urls, links).then(sites => {
        if (live && generation === ticket) setSnapshot({ scope, sites })
      }, () => { if (live && generation === ticket) setSnapshot(undefined) })
    }
    queueMicrotask(refresh)
    const off = bridge.onChange(event => {
      if (event.kind === 'sites' || (event.kind === 'settings' && event.key === HIDDEN_KEY)) {
        setSnapshot(undefined)
        refresh()
      }
    })
    return () => { live = false; off() }
  }, [bridge, scope, source, read, visible, covered, links, paused])
  const sites = snapshot?.scope === scope ? snapshot.sites : []
  const jump = (site: SessionSite) => {
    const row = members.get(site.source)
    if (!row || !navigate) return
    navigate({ type: row.kind, id: row.id }, site.snippet ? {
      role: 'assistant', snippet: site.snippet, siteUrl: site.url,
    } : undefined)
  }
  return {
    publish: read && !paused ? publish : undefined,
    section: sites.length ? <SessionSites key={top?.id} bridge={bridge} sites={sites} jump={jump} /> : null,
  }
}

function SessionSites({ bridge, sites, jump }: {
  bridge: OrbitBridge; sites: SessionSite[]; jump(site: SessionSite): void
}) {
  const [open, setOpen] = useState(true)
  const [failed, setFailed] = useState<string>()
  const Chevron = open ? ChevronDown : ChevronRight
  async function launch(site: SessionSite) {
    setFailed(undefined)
    try {
      if (site.key) await bridge.sites.open(site.key)
      else await bridge.openExternal(site.url)
    } catch { setFailed(site.url) }
  }
  return (
    <section aria-label="Sites and artifacts" className={styles.outputs}>
      <button type="button" className={styles.heading} aria-expanded={open} onClick={() => setOpen(!open)}>
        <Text variant="body-emphasis-sm" as="span" tone="inherit">Sites &amp; artifacts</Text>
        <Text variant="body-xs" as="span" tone="tertiary" className={styles.grow}>{sites.length}</Text>
        <Chevron size={14} aria-hidden />
      </button>
      {open && sites.map(site => {
        const label = (site.snippet ? 'Go to message for ' : 'Open source session for ') + site.title
        return (
          <div key={site.url}>
            <div className={styles.output}>
              <button type="button" className={styles.row} title={site.url} aria-label={`Open ${site.title} in browser`} onClick={() => void launch(site)}>
                <Globe size={14} aria-hidden />
                <Text variant="body-sm" as="span" tone="inherit" className={styles.title}>{site.title}</Text>
                <ArrowUpRight size={13} aria-hidden />
              </button>
              <button type="button" className={styles.jump} aria-label={label} title={label} onClick={() => jump(site)}>
                <MessageSquare size={14} aria-hidden />
              </button>
            </div>
            {failed === site.url && <span role="alert">Couldn’t open this site.</span>}
          </div>
        )
      })}
    </section>
  )
}
