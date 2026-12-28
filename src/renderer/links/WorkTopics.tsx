import { ArrowLeft, ArrowUpRight, ChevronRight } from 'lucide-react'
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { WorkTopics } from '../../shared/linkedWork'
import { addressOf, keyOf, lookup, type Directory, type LinkAPI } from './directory'
import type { Address } from './LinkActions'
import styles from './Links.module.css'

type Topic = WorkTopics['topics'][number]
type TopicItem = WorkTopics['items'][number] & { id: string; name: string }
type Page = { topics: Topic[]; items: TopicItem[]; offset: number; more: boolean }
type View = {
  path: Topic[]
  page?: Page
  pending?: 'read' | 'dismiss'
  error?: 'read' | 'dismiss'
}

export function WorkTopicBrowser({ api, data, url, origin, busy, open, empty }: {
  empty: ReactNode
  api: LinkAPI
  data: Directory
  url: string
  origin: Address
  busy: boolean
  open(url: string): void
}) {
  const latest = useRef(data)
  latest.current = data
  const generation = useRef(0)
  const heading = useRef<HTMLHeadingElement>(null)
  const headingId = useId()
  const [view, setView] = useState<View>({ path: [], pending: 'read' })
  const originId = keyOf(origin)

  async function read(path: Topic[], previous?: Page) {
    const ticket = ++generation.current
    const current = () => ticket === generation.current
    setView({ path, page: previous, pending: 'read' })
    try {
      const offset = previous?.offset ?? 0
      const result = await api.topics?.(url, path.map(topic => topic.id), offset)
      if (!current() || !result) return

      const resolve = lookup(latest.current)
      const seenUrls = new Set(previous?.items.map(item => item.url))
      seenUrls.add(url)
      const rows = await Promise.all(result.items.map(async row => {
        if (seenUrls.has(row.url)) return
        seenUrls.add(row.url)
        try {
          const address = await addressOf(api, row.url)
          if (!address || !current()) return
          const item = await resolve(address)
          if (item) return { ...row, id: keyOf(item.address), name: item.name }
        } catch { /* An unavailable destination does not hide its neighbors. */ }
      }))
      if (!current()) return

      const items = new Map(previous?.items.map(item => [item.id, item]))
      for (const row of rows) if (row && row.id !== originId && !items.has(row.id)) items.set(row.id, row)
      const topics = new Map(previous?.topics.map(topic => [topic.id, topic]))
      for (const topic of result.topics) topics.set(topic.id, topic)
      for (const topic of path) topics.delete(topic.id)
      setView({ path, page: {
        topics: [...topics.values()], items: [...items.values()], offset: offset + result.items.length,
        more: result.more && result.items.length > 0,
      } })
    } catch {
      if (current()) setView({ path, page: previous, error: 'read' })
    }
  }

  useLayoutEffect(() => {
    const ticket = ++generation.current
    // Wait for the mounted dialog so the development remount does not repeat the read.
    queueMicrotask(() => { if (ticket === generation.current) void read([]) })
    return () => { generation.current++ }
  }, [api, url, originId])

  const { path, page, pending, error } = view
  async function dismiss(id: string) {
    if (!api.dismissTopic || !page || pending || busy) return
    heading.current?.focus()
    const ticket = ++generation.current
    setView({ path, page, pending: 'dismiss' })
    try {
      await api.dismissTopic(url, id)
      if (ticket === generation.current) {
        setView({ path, page: { ...page, topics: page.topics.filter(topic => topic.id !== id) } })
      }
    } catch {
      if (ticket === generation.current) setView({ path, page, error: 'dismiss' })
    }
  }

  const move = (next: Topic[]) => {
    heading.current?.focus()
    void read(next)
  }
  if (!path.length && page && !page.topics.length && !page.items.length && !page.more && !error) return empty
  const currentTopic = path.at(-1)
  return <section aria-labelledby={headingId} className={styles.workTopics}>
    {currentTopic && <button type="button" disabled={busy || pending === 'dismiss'} onClick={() => move(path.slice(0, -1))}>
      <ArrowLeft size={14} aria-hidden /> Back
    </button>}
    <h3 ref={heading} id={headingId} tabIndex={-1}>{currentTopic ? path.map(topic => topic.name).join(' / ') : 'Topics'}</h3>
    {currentTopic && <p className={styles.hint}>{currentTopic.reason}</p>}
    {page?.items.map((row, index) => {
      const reasonId = `${headingId}-item-reason-${index}`
      return <div className={styles.bar} key={row.id}>
        <button type="button" aria-describedby={reasonId} disabled={busy} onClick={() => open(row.url)}>
          <ArrowUpRight size={14} aria-hidden />{row.name}
        </button>
        <small className={styles.topicReason} id={reasonId}>{row.reason}</small>
      </div>
    })}
    {currentTopic && page && !page.items.length && !page.more && <p className={styles.hint}>No related items found.</p>}
    {currentTopic && !!page?.topics.length && <h4>Narrow by topic</h4>}
    {page?.topics.map((topic, index) => {
      const reasonId = `${headingId}-reason-${index}`
      return <div className={styles.bar} key={topic.id}>
        <div>
          <button type="button" aria-describedby={reasonId} disabled={busy || pending === 'dismiss'}
            onClick={() => move([...path, topic])}>{topic.name}<ChevronRight size={14} aria-hidden /></button>
          <small className={styles.topicWhy} id={reasonId}><span>{topic.kind}</span> · {topic.reason}</small>
        </div>
        {!path.length && api.dismissTopic && <button type="button" aria-label={'Keep separate: ' + topic.name} disabled={busy || !!pending}
          onClick={() => void dismiss(topic.id)}>Keep separate</button>}
      </div>
    })}
    {error === 'read' && <div className={styles.bar}>
      <small role="alert">Couldn’t load related work by topic.</small>
      <button type="button" disabled={busy} onClick={() => void read(path, page)}>Retry</button>
    </div>}
    {error === 'dismiss' && <small role="alert">Couldn’t keep this topic separate. Try again.</small>}
    {pending === 'read' && <p className={styles.hint} role="status">Loading related work by topic…</p>}
    {page?.more && error !== 'read' && <button type="button" disabled={busy || !!pending} onClick={() => void read(path, page)}>Load more</button>}
  </section>
}
