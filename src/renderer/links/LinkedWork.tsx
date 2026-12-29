import * as Dialog from '@radix-ui/react-dialog'
import { ArrowUpRight, Copy, Link2Off, Plus, X } from 'lucide-react'
import { memo, useEffect, useRef, useState, type Ref } from 'react'
import { sessionCardKey } from '../../shared/board'
import { sessionMenuId } from '../board/boardCards'
import { desktopTarget, objectLabels, orbitUrl, parseOrbitUrl } from '../../shared/orbitLinks'
import { changeLink, changeLinks } from './changeLink'
import type { WorkNeighbor } from '../../shared/linkedWork'
import { readEdges, resolveEdges, type Entry } from './related'
import { DialogPortal } from '../DialogPortal'
import { useDocumentVisible } from '../state/attended'
import { useCopy } from '../state/useCopy'
import { visibleReads } from '../state/visibleReads'
import { CANCEL_LINK, OPEN_LINK, SHOW_LINKS, type Address, type LinkRequest } from './LinkActions'
import { addressOf, directory, keyOf, lookup, projectUrl, urlOf, type Directory, type Choice, type LinkAPI } from './directory'
import { useProjectSearch } from './useProjectSearch'
import { WorkTopicBrowser } from './WorkTopics'
import styles from './Links.module.css'

export { LINKS_CHANGED } from './changeLink'

type Snapshot = { request: LinkRequest; url: string; item: Choice; entries: Entry[]; suggestions: Choice[] }
const missing = 'This item is unavailable on this Mac.'
const kindOf = (a: Address) => 'url' in a ? 'session' : a.kind

async function snapshot(api: LinkAPI, data: Directory, request: LinkRequest, current: () => boolean): Promise<Snapshot | undefined> {
  const { address, title, candidates } = request
  const resolve = lookup(data)
  const item = title && 'url' in address ? { address, name: title } : await resolve(address)
  if (!current()) return
  if (!item) throw new Error(missing)
  const url = await urlOf(api, item.address)
  const urls = [url, ...await Promise.all((item.aliases ?? []).map(id => api.address('meeting', id)))]
  if (!current()) return
  const entries = await readEdges(api, urls, item.address, resolve, current)
  const suggestions: Choice[] = []
  if (candidates?.length) {
    const seen = new Set([keyOf(item.address), ...entries.map(e => e.item && keyOf(e.item.address))])
    for (const candidate of candidates) {
      if (!current()) return
      if (candidate === url) continue
      const key = await addressOf(api, candidate)
      const choice = key && await resolve(key)
      if (!choice || seen.has(keyOf(choice.address))) continue
      seen.add(keyOf(choice.address))
      suggestions.push(choice)
    }
  }
  return { request, url, item, entries, suggestions }
}

export function LinkHost({ data, navigate }: { data: Directory; navigate(item: Choice): void }) {
  const latest = useRef({ data, navigate })
  latest.current = { data, navigate }
  const [panel, setPanel] = useState<Snapshot>()
  const updates = useRef<ReturnType<typeof visibleReads>>()
  const [request, setRequest] = useState<LinkRequest>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const version = useRef(0)
  const search = useRef<HTMLInputElement>(null)
  const opener = useRef<{ button: HTMLElement; parentMenu?: string; replacementMenu?: string } | null>(null)
  const close = () => { version.current++; setPanel(undefined); setRequest(undefined); setError(''); setBusy(false) }

  async function run(action: (api: LinkAPI, context: Directory, current: () => boolean) => Promise<(() => void) | undefined>) {
    const ticket = ++version.current
    setBusy(true)
    setError('')
    try {
      const context = latest.current.data
      if (!context.bridge.links) throw new Error(missing)
      const apply = await action(context.bridge.links, context, () => ticket === version.current)
      if (version.current === ticket) apply?.()
    } catch {
      if (version.current === ticket) setError(missing)
    } finally {
      if (version.current === ticket) setBusy(false)
    }
  }

  const show = (request: LinkRequest) => {
    const target = 'url' in request.address && desktopTarget(request.address.url)
    if (target && target.kind === 'project') request = { ...request, address: { kind: 'project', objectKey: target.id } }
    setRequest(request)
    return run(async (api, context, current) => {
      const next = await snapshot(api, context, request, current)
      if (next) return () => setPanel(next)
    })
  }
  const open = (url: string) => {
    const target = desktopTarget(url)
    if (target?.kind === 'project') return show({ address: { kind: 'project', objectKey: target.id } })
    return run(async (api, context, current) => {
      const address = await addressOf(api, url)
      if (!current()) return
      if (!address) throw new Error(missing)
      if ('url' in address) {
        await context.bridge.openLink(address.url, null)
        return close
      }
      const item = await lookup(context)(address)
      if (!item) throw new Error(missing)
      return () => { close(); latest.current.navigate(item) }
    })
  }
  useEffect(() => {
    const captureOpener = () => {
      // Capture before loading. A session can change columns while its links are read.
      const button = document.activeElement
      opener.current = button instanceof HTMLElement && button !== document.body
        ? { button, parentMenu: button.closest<HTMLElement>('[data-parent-menu]')?.dataset.parentMenu }
        : null
    }
    const follow = (e: Event) => {
      const url = (e as CustomEvent<string>).detail
      if (!opener.current && desktopTarget(url)?.kind === 'project') captureOpener()
      void open(url)
    }
    const inspect = (e: Event) => {
      captureOpener()
      void show((e as CustomEvent<LinkRequest>).detail)
    }
    window.addEventListener(CANCEL_LINK, close)
    window.addEventListener(OPEN_LINK, follow)
    window.addEventListener(SHOW_LINKS, inspect)
    return () => {
      version.current++
      window.removeEventListener(CANCEL_LINK, close)
      window.removeEventListener(OPEN_LINK, follow)
      window.removeEventListener(SHOW_LINKS, inspect)
    }
  }, [])

  useEffect(() => {
    if (!request) return
    const reads = visibleReads()
    updates.current = reads
    let generation = 0
    const pending = new Map<string, WorkNeighbor | null>()
    const refresh = () => { ++generation; pending.clear(); void show(request) }
    // Background updates must never cancel an edit or disable unrelated controls.
    const patch = () => {
      const { address } = request
      const api = data.bridge.links
      if (!api || 'url' in address || address.kind !== 'project') return
      const from = projectUrl(address.objectKey)!
      const ticket = generation
      const current = () => ticket === generation
      const links = [...pending.values()].filter((link): link is WorkNeighbor => !!link)
      void resolveEdges(api, [{ from, links }], address, lookup(latest.current.data), current).then(entries => {
        if (!current()) return
        const changed = new Set(pending.keys())
        pending.clear()
        setPanel(old => old?.request === request
          ? { ...old, entries: [...old.entries.filter(entry => !changed.has(entry.url)), ...entries] }
          : old)
      }, () => { if (current()) setError(missing) })
    }
    const off = data.bridge.onChange(event => {
      if (event.kind !== 'sessionProjects' || event.metadataChanged) return
      const { address } = request
      if ('url' in address) {
        if ((address.url === event.url || event.members?.some(m => m.url === address.url)) &&
            event.projectIds.some(projectUrl)) reads.request(refresh)
        return
      }
      if (address.kind !== 'project' || !event.projectIds.includes(address.objectKey)) return
      if (!event.members) return reads.request(refresh)
      // Invalidate any earlier in-flight resolution even if an edit or a hidden
      // window defers applying this change. Keep all unresolved keys together.
      ++generation
      for (const { url, role, source } of event.members) {
        pending.set(url, role === 'removed' ? null : role === 'worker'
          ? { url, label: 'Delegated work' } : { url, source: source ?? 'manual' })
      }
      reads.request(patch)
    })
    return () => { ++generation; updates.current = undefined; off(); reads.dispose() }
  }, [data.bridge, request])
  useEffect(() => { updates.current?.setActive(!busy) }, [busy, request, data.bridge])

  // An address can arrive before its board row. A delegated worker can even
  // join directly in the gap. Resolve missing sessions on name changes only.
  const projection = data.orbit.projection
  useEffect(() => {
    if (!panel || kindOf(panel.item.address) !== 'project') return
    const waiting = panel.entries.filter(e => !e.item && parseOrbitUrl(e.url))
    if (!waiting.length) return
    const reads = visibleReads()
    const resolve = () => {
      const ready = new Map<Entry, Entry>()
      for (const entry of waiting) {
        const session = parseOrbitUrl(entry.url)
        const name = session && projection.sessionName(session)
        if (name) ready.set(entry, { ...entry, item: { name, address: { url: entry.url } } })
      }
      if (ready.size) setPanel(old => old?.request === panel.request
        ? { ...old, entries: old.entries.map(entry => ready.get(entry) ?? entry) } : old)
    }
    let revision = projection.nameRevision
    const off = projection.subscribe(() => {
      if (revision === projection.nameRevision) return
      revision = projection.nameRevision
      reads.request(resolve)
    })
    reads.request(resolve)
    return () => { off(); reads.dispose() }
  }, [panel, projection])

  // A panel is an editable snapshot. Discard it before a stale pair can be changed.
  useEffect(() => {
    if (!panel && !busy) return
    return data.bridge.onChange(event => {
      if (event.kind === 'sites' && event.accountChanged) return close()
      if (event.kind !== 'sessionLinksMoved') return
      const origin = opener.current
      if (origin && panel?.url === event.previous) {
        const before = parseOrbitUrl(event.previous)
        const after = parseOrbitUrl(event.replacement)
        if (before && after && origin.button.id === sessionMenuId(sessionCardKey(before.provider, before.ref))) {
          origin.replacementMenu = sessionMenuId(sessionCardKey(after.provider, after.ref))
        }
      }
      if (busy || !panel || panel.url === event.previous || panel.url === event.replacement ||
          event.neighbors.includes(panel.url) || panel.entries.some(e => e.url === event.previous) ||
          panel.request.candidates?.includes(event.previous)) close()
    })
  }, [data.bridge, panel, busy])

  const change = (address: Address, action: 'link' | 'unlink') => run(async (api, context, current) => {
    if (!panel?.item) throw new Error(missing)
    if (action === 'link') {
      const key = 'url' in address ? await addressOf(api, address.url) : address
      const resolved = key && await lookup(context)(key)
      if (!resolved) throw new Error(missing)
      const id = keyOf(resolved.address)
      if (keyOf(panel.item.address) === id || panel.entries.some(e => e.edges.length && e.item && keyOf(e.item.address) === id)) return
      const dest = await urlOf(api, resolved.address)
      if (!current()) return
      const changed = await changeLink(api, panel.url, dest, action)
      if (changed && kindOf(panel.item.address) === 'project' && parseOrbitUrl(dest)) return
    } else {
      const entry = panel.entries.find(e => 'url' in address && e.url === address.url)
      if (!entry) throw new Error(missing)
      const changed = await changeLinks(api, entry.edges, action)
      if (changed && kindOf(panel.item.address) === 'project' && parseOrbitUrl(entry.url)) return
    }
    if (!current()) return
    const next = await snapshot(api, context, panel.request, current)
    if (next) return () => setPanel(next)
  })
  const shown = error && panel?.request !== request ? undefined : panel
  const shownProject = shown && kindOf(shown.item.address) === 'project' ? shown.url : undefined
  useEffect(() => {
    if (shownProject) search.current?.focus()
  }, [shownProject])
  if (!panel && !error) return null
  return <Dialog.Root open onOpenChange={v => { if (!v) close() }}>
    <DialogPortal>
      <Dialog.Overlay className={styles.overlay} />
      <Dialog.Content className={styles.panel}
        onOpenAutoFocus={event => {
          if (!search.current) return
          event.preventDefault()
          search.current.focus()
        }}
        onCloseAutoFocus={() => {
          const origin = opener.current
          opener.current = null
          if (!origin || document.activeElement !== document.body) return
          const { button, parentMenu, replacementMenu } = origin
          // The retiring button can still be mounted before the board patch arrives.
          if (replacementMenu) {
            const target = document.getElementById(replacementMenu) ?? (parentMenu && document.getElementById(parentMenu))
            if (target) target.focus()
            else document.querySelector('main')?.focus({ preventScroll: true })
            return
          }
          // A side session may be folded away on the new card. Return to the parent menu then.
          const target = button.isConnected ? button : document.getElementById(button.id)
          if (target) target.focus()
          else if (parentMenu) document.getElementById(parentMenu)?.focus()
        }}
      >
        <div className={styles.bar}>
          <Dialog.Title>Related work</Dialog.Title>
          <Dialog.Close aria-label="Close related work"><X size={16}/></Dialog.Close>
        </div>
        {error && (shown ? <p role="alert">{error}</p> : <Dialog.Description role="alert">{error}</Dialog.Description>)}
        {shown && <Picker search={search} load={() => directory(latest.current.data)} key={shown.url}
          panel={shown} busy={busy} change={change} open={open} context={shown.request === request ? data : undefined} />}
      </Dialog.Content>
    </DialogPortal>
  </Dialog.Root>
}

function Picker({ panel, busy, change, open, load, search, context }: {
  search: Ref<HTMLInputElement>
  load(): Promise<Map<string, Choice>>
  panel: Snapshot; busy: boolean
  change(address: Address, action: 'link' | 'unlink'): void
  open(url: string): void
  context?: Directory
}) {
  const { item, entries, url } = panel
  const actions = useRef({ open, change })
  actions.current = { open, change }
  const session = 'url' in item.address
  const [choices, setChoices] = useState<Map<string, Choice>>()
  const [searchError, setSearchError] = useState(false)
  const loading = useRef(false)
  const { copied, copy } = useCopy(url, 2000)
  const [query, setQuery] = useState('')
  const q = query.trim()
  const target = desktopTarget(q)
  const pasted = target && orbitUrl(target)
  const nameQuery = !/^orbit:/i.test(q) ? q : ''
  const api = context?.bridge.links
  const visible = useDocumentVisible()
  const projectSearch = useProjectSearch(visible ? api?.projectList : undefined, nameQuery)
  const existing = new Set(entries.flatMap(e => e.edges.length && e.item ? [keyOf(e.item.address)] : []))
  existing.add(keyOf(item.address))
  const matches: Choice[] = []
  for (const project of projectSearch.projects ?? []) {
    const address = { kind: 'project', objectKey: project.id } as const
    if (!existing.has(keyOf(address))) matches.push({ address, name: project.name })
    if (matches.length === 12) break
  }
  if (choices && nameQuery) for (const [key, row] of choices) {
    if (matches.length === 12) break
    if (!existing.has(key) && (kindOf(row.address) + ' ' + row.name).toLowerCase().includes(q.toLowerCase())) matches.push(row)
  }
  const add = (address: Address) => { change(address, 'link'); setQuery('') }
  const searching = !!nameQuery && ((!choices && !searchError) || projectSearch.pending)
  const empty = !q && !entries.length && !panel.suggestions.length && <>
    <h3>Nothing connected yet</h3>
    <p className={styles.hint}>{session
      ? 'Try connecting the session where you first discussed this idea.'
      : 'Try connecting a session with notes or decisions you’ll want to revisit.'}</p>
  </>
  return <>
    <strong>{item.name}</strong>
    {item.detail && <p>{item.detail}</p>}
    <Dialog.Description className={styles.description}>
      {session
        ? 'Connect this session to other sessions, tasks, meetings, or sites so you can jump between them.'
        : 'Connect related sessions, tasks, meetings, or sites so you can jump between them.'}
    </Dialog.Description>
    <input ref={search} aria-label="Find work" placeholder="Search for related work or paste an Orbit link" value={query}
      onChange={e => {
        const value = e.currentTarget.value
        setQuery(value)
        if (choices || loading.current || !value.trim() || /^orbit:/i.test(value.trim())) return
        loading.current = true
        setSearchError(false)
        void load().then(setChoices, () => setSearchError(true)).finally(() => { loading.current = false })
      }}
      onKeyDown={e => {
        if (e.key !== 'Enter' || busy) return
        if (pasted && pasted !== url) add({ url: pasted })
        else if (!searching && matches.length === 1) add(matches[0].address)
      }}/>
    {pasted ? <button disabled={busy || pasted === url || entries.some(e => e.edges.length && e.url === pasted)}
      onClick={() => add({ url: pasted })}><Plus size={14}/> Link {target!.kind}</button> :
      <>
        {matches.map(m => <button key={keyOf(m.address)} className={styles.result} disabled={busy} onClick={() => add(m.address)}>
          <Plus size={14}/><small>{kindOf(m.address)}</small>{m.name}
        </button>)}
        {q && searchError && <p>Couldn’t read the work list.</p>}
        {projectSearch.failed && <p>Couldn’t search projects.</p>}
        {!matches.length && (searching ? <p>Searching…</p> : q && !searchError && !projectSearch.failed && <p>No matching work</p>)}
      </>}
    {!q && panel.suggestions.length > 0 && <>
      <h3>From the latest reply</h3>
      {panel.suggestions.map(m => <button key={keyOf(m.address)} className={styles.result} disabled={busy}
        onClick={() => add(m.address)}><Plus size={14}/> Link {kindOf(m.address)} · {m.name}</button>)}
    </>}
    {Array.from(groupEntries(entries), ([label, rows]) => <section key={label}>
      <h3>{label} · {rows.length}</h3>
      {rows.map(e => <RelatedRow key={e.url} e={e} busy={busy} actions={actions} />)}
    </section>)}
    {context && api?.topics && kindOf(item.address) !== 'project' ? <WorkTopicBrowser api={api} data={context} url={url}
      origin={item.address} busy={busy} open={open} empty={empty} /> : empty}
    <div className={styles.footer}>
      <button onClick={copy}><Copy size={14}/>{copied === 'yes' ? 'Copied' : copied === 'failed' ? 'Copy failed' : 'Copy Orbit Link'}</button>
    </div>
  </>
}

const RelatedRow = memo(function RelatedRow({ e, busy, actions }: {
  e: Entry
  busy: boolean
  actions: { current: { open(url: string): void; change(address: Address, action: 'unlink'): void } }
}) {
  return <div className={styles.bar}>
    <button disabled={!e.item || busy} onClick={() => actions.current.open(e.url)}>
      <ArrowUpRight size={14}/>{e.item ? e.item.name : 'Unavailable item'}
    </button>
    <small>{[...e.labels, ...new Set(e.edges.map(pair => pair.source === 'agent' ? 'Agent' : 'Manual'))].join(' · ')}</small>
    {e.edges.length > 0 && <button aria-label={'Unlink ' + (e.item?.name ?? 'item')} disabled={busy}
      onClick={() => actions.current.change({ url: e.url }, 'unlink')}><Link2Off size={14}/></button>}
  </div>
})

function groupEntries(entries: Entry[]) {
  const groups = new Map<string, Entry[]>()
  for (const entry of entries) {
    const kind = entry.item && kindOf(entry.item.address)
    const label = kind === 'session' ? 'Sessions' : kind && objectLabels[kind] || 'Unavailable'
    const rows = groups.get(label) ?? []
    rows.push(entry)
    groups.set(label, rows)
  }
  return groups
}
