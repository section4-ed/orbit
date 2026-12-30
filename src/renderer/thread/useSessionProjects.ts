import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { HIDDEN_KEY } from '../../shared/agents'
import { compareBoardRows, rowUrl, sessionCardKey } from '../../shared/board'
import type { SessionProjects } from '../../shared/linkedWork'
import { parseOrbitUrl } from '../../shared/orbitLinks'
import { rowTitle, type SessionFamily } from '../../shared/outside'
import type { OrbitBridge, OutsideRow } from '../../shared/types'
import type { createBoardProjection } from '../board/boardProjection'
import { useDocumentVisible } from '../state/attended'
import { useCovered } from '../state/covered'

export type ProjectBoard = Pick<ReturnType<typeof createBoardProjection>, 'byCard' | 'familyOf' | 'subscribe' | 'revision'>
export const projectTabs = ['Sessions', 'Tickets', 'Context'] as const
type ProjectTab = typeof projectTabs[number]
type Project = SessionProjects['projects'][number] & { url: string }
type Page = { url: string; id?: string; result: SessionProjects; failed?: boolean }
const empty: SessionProjects = { projects: [], urls: [], more: false }

// A root read only discovers names. Fetch members of the chosen project while the panel is open.
function usePage(bridge: OrbitBridge, visible: boolean, url?: string | null, id?: string, paused = false) {
  // Retain loaded pages on a tab switch. Coalesce any membership changes into one catch-up.
  const deferred = useRef<(() => void) | undefined>(undefined)
  const asleep = useRef(paused)
  useEffect(() => {
    asleep.current = paused
    if (!paused) deferred.current?.()
  }, [paused])
  const read = bridge.links?.projects
  const [page, setPage] = useState<Page>()
  const [request, setRequest] = useState<{ more(): void }>()
  useEffect(() => {
    if (!visible || !read || !url) return
    let version = 0
    let live = true
    let nativeIds = new Set<string>()
    async function load(source: string, previous?: SessionProjects) {
      const token = ++version
      setRequest(undefined)
      try {
        const next = await read!(source, id, previous?.urls.length ?? 0)
        if (!live || token !== version) return
        const result = previous ? { ...next, urls: [...previous.urls, ...next.urls] } : next
        if (!id) nativeIds = new Set(next.projects.filter(project => project.native).map(project => project.id))
        setPage({ url: source, id, result })
        if (next.more && next.urls.length) setRequest({ more: () => void load(source, result) })
      } catch {
        if (live && token === version) {
          setPage({ url: source, id, result: previous ?? empty, failed: true })
          setRequest({ more: () => void load(source, previous) })
        }
      }
    }
    const refresh = () => {
      if (!live) return
      if (asleep.current) {
        deferred.current = refresh
        return
      }
      deferred.current = undefined
      void load(url)
    }
    queueMicrotask(refresh)
    const unsubscribe = bridge.onChange(event => {
      if (event.kind === 'sessionLinksMoved' && (id
        ? event.neighbors.includes('orbit://project/' + id)
        : event.previous === url || event.replacement === url)) refresh()
      if (event.kind === 'sessionProjects' && (event.members || event.metadataChanged)) {
        // A Linear association changes metadata for all existing members, with no change to the member page.
        const affected = id
          ? !event.metadataChanged && event.projectIds.includes(id)
          : event.url === url || (event.metadataChanged && event.projectIds.some(projectId => nativeIds.has(projectId)))
        if (affected) refresh()
      }
      if (event.kind === 'settings' && event.key === HIDDEN_KEY) {
        setPage(undefined)
        refresh()
      }
    })
    return () => { live = false; deferred.current = undefined; unsubscribe() }
  }, [bridge, read, visible, url, id])
  return page && page.url === url && page.id === id ? { ...page, more: request?.more } : undefined
}

const none: SessionFamily[] = []
const noop = () => () => {}

// Resolve just this page's board keys. A worker is never another independent project session.
// An unrelated board publication returns the very same snapshot, so the panel need not render.
export function usePeers(board: ProjectBoard | undefined, urls: string[], currentId?: string, paused = false) {
  const snapshot = useMemo(() => {
    const keys = new Set<string>()
    for (const url of urls) {
      const link = parseOrbitUrl(url)
      if (link) keys.add(sessionCardKey(link.provider, link.ref))
    }
    let last = none
    let revision = -1
    return (freeze = false) => {
      if (freeze || !board || revision === board.revision()) return last
      revision = board.revision()
      const found = new Set<SessionFamily>()
      for (const key of keys) {
        const row = board.byCard.get(key)
        const family = row && board.familyOf(row.id)
        if (family && family.row.id !== currentId) found.add(family)
      }
      if (found.size === last.length && last.every(family => found.has(family))) return last
      const families = [...found]
      // Keep the first board order while rows in this page update under the pointer.
      const positions = new Map(last.map((family, index) => [family.row.cardKey, index]))
      families.sort((a, b) => (positions.get(a.row.cardKey) ?? last.length) - (positions.get(b.row.cardKey) ?? last.length)
        || compareBoardRows(a.row, b.row))
      last = families
      return last
    }
  }, [board, urls, currentId])
  return useSyncExternalStore(!paused && board && urls.length ? board.subscribe : noop, paused ? () => snapshot(true) : snapshot)
}

export function useSessionProjects(bridge: OrbitBridge, board: ProjectBoard | undefined,
  parent: OutsideRow | undefined, side: OutsideRow | undefined, current: OutsideRow | undefined, expanded: boolean) {
  const shown = useDocumentVisible()
  const covered = useCovered()
  const visible = shown && !covered && !!board
  const top = usePage(bridge, visible, parent && rowUrl(parent))
  const child = usePage(bridge, visible, side && rowUrl(side))
  const [choice, setChoice] = useState<{ root: string | undefined; id: string }>()
  const projects: Project[] = []
  for (const page of [top, child]) {
    for (const project of page?.result.projects ?? []) {
      if (page && project.native && !projects.some(p => p.id === project.id)) projects.push({ ...project, url: page.url })
    }
  }
  const root = parent?.id
  // Keep the parent’s project in view across workers unless the user chooses another saved project.
  const selected = projects.find(p => choice?.root === root && p.id === choice?.id) ?? projects[0]
  const [inspection, setInspection] = useState<{ projectId: string; root?: string; source?: string; tracker?: string; row: OutsideRow; trigger: HTMLButtonElement }>()
  const [view, setView] = useState<{ id: string; tab: ProjectTab }>()
  const tab = selected && view?.id === selected.id ? view.tab : 'Sessions'
  const selectTab = (tab: ProjectTab) => { if (selected) setView({ id: selected.id, tab }) }
  const choose = (id: string) => {
    setView(undefined)
    setChoice({ root, id })
  }
  const currentUrl = current ? rowUrl(current) ?? undefined : undefined
  const tracker = tab === 'Tickets' ? selected?.native?.linearUrl ?? undefined : undefined
  const inspecting = inspection && inspection.root === root && inspection.projectId === selected?.id &&
    inspection.source === currentUrl && inspection.tracker === tracker && expanded ? inspection : undefined
  if (inspection && !inspecting) setInspection(undefined)
  const inspect = useCallback((row: OutsideRow, trigger: HTMLButtonElement) => {
    if (selected) setInspection({ projectId: selected.id, root, source: currentUrl, tracker, row, trigger })
  }, [selected?.id, root, currentUrl, tracker])
  const target = current && currentUrl ? { url: currentUrl, title: rowTitle(current) } : undefined
  // The name reads identify direct memberships. The displayed family can include other sessions.
  const belongsToChild = child?.result.projects.some(p => p.id === selected?.id && p.native)
  const member = belongsToChild ? side : parent
  const memberUrl = belongsToChild ? child?.url : top?.url
  const membership = selected?.native && member && memberUrl
    ? { project: selected.native, url: memberUrl, title: rowTitle(member) } : undefined
  const active = visible && expanded
  const paused = tab !== 'Sessions' || !!inspecting
  const page = usePage(bridge, active, selected?.url, selected?.id, paused)
  const peers = usePeers(active ? board : undefined, page?.result.urls ?? empty.urls, parent?.id, paused)
  const [folds, setFolds] = useState(new Map<string, boolean>())
  const id = selected?.id
  const isOpen = (row: string) => folds.get(id + ':' + row) ?? (row === root)
  const toggle = useCallback((row: string) => {
    const key = id + ':' + row
    setFolds(last => new Map(last).set(key, !(last.get(key) ?? (row === root))))
  }, [id, root])
  const ticket = current && current.provider !== 'dot'
    ? current.tickets?.find(t => t.url)?.id : undefined
  return {
    active, tab, selectTab, board, bridge, ticket, isOpen, toggle, projects, selected, choose, target, membership,
    peers, more: page?.more, failed: page?.failed, memberPage: page?.result,
    inspecting, inspect, back: () => setInspection(undefined),
  }
}

export type PanelProject = ReturnType<typeof useSessionProjects>
