import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { HIDDEN_KEY } from '../../shared/agents'
import { compareBoardRows, rowUrl, sessionCardKey } from '../../shared/board'
import type { SessionProjects } from '../../shared/linkedWork'
import { parseOrbitUrl } from '../../shared/orbitLinks'
import type { SessionFamily } from '../../shared/outside'
import type { OrbitBridge, OutsideRow } from '../../shared/types'
import type { createBoardProjection } from '../board/boardProjection'
import { useDocumentVisible } from '../state/attended'
import { useCovered } from '../state/covered'

export type ProjectBoard = Pick<ReturnType<typeof createBoardProjection>, 'byCard' | 'familyOf' | 'subscribe' | 'revision'>
type Project = SessionProjects['projects'][number] & { url: string }
type Page = { url: string; id?: string; result: SessionProjects; failed?: boolean }
const empty: SessionProjects = { projects: [], urls: [], more: false }

// A root read only discovers names. Fetch members of the chosen project while the panel is open.
function usePage(bridge: OrbitBridge, visible: boolean, url?: string | null, id?: string) {
  const read = bridge.links?.projects
  const [page, setPage] = useState<Page>()
  const [request, setRequest] = useState<{ more(): void }>()
  useEffect(() => {
    if (!visible || !read || !url) return
    let version = 0
    let live = true
    async function load(source: string, previous?: SessionProjects) {
      const token = ++version
      setRequest(undefined)
      try {
        const next = await read!(source, id, previous?.urls.length ?? 0)
        if (!live || token !== version) return
        const result = previous ? { ...next, urls: [...previous.urls, ...next.urls] } : next
        setPage({ url: source, id, result })
        if (next.more && next.urls.length) setRequest({ more: () => void load(source, result) })
      } catch {
        if (live && token === version) {
          setPage({ url: source, id, result: previous ?? empty, failed: true })
          setRequest({ more: () => void load(source, previous) })
        }
      }
    }
    const refresh = () => { if (live) void load(url) }
    queueMicrotask(refresh)
    const unsubscribe = bridge.onChange(event => {
      if (event.kind === 'sessionProjects' && (id ? event.projectIds.includes(id) : event.url === url)) refresh()
      if (event.kind === 'settings' && event.key === HIDDEN_KEY) {
        setPage(undefined)
        refresh()
      }
    })
    return () => { live = false; unsubscribe() }
  }, [bridge, read, visible, url, id])
  return page && page.url === url && page.id === id ? { ...page, more: request?.more } : undefined
}

const none: SessionFamily[] = []
const noop = () => () => {}

// Resolve just this page's board keys. A worker is never another independent project session.
// An unrelated board publication returns the very same snapshot, so the panel need not render.
function usePeers(board: ProjectBoard | undefined, urls: string[], currentId?: string) {
  const snapshot = useMemo(() => {
    const keys = new Set<string>()
    for (const url of urls) {
      const link = parseOrbitUrl(url)
      if (link) keys.add(sessionCardKey(link.provider, link.ref))
    }
    let last = none
    let revision = -1
    return () => {
      if (!board || revision === board.revision()) return last
      revision = board.revision()
      const found = new Set<SessionFamily>()
      for (const key of keys) {
        const row = board.byCard.get(key)
        const family = row && board.familyOf(row.id)
        if (family && family.row.id !== currentId) found.add(family)
      }
      const families = [...found]
      families.sort((a, b) => compareBoardRows(a.row, b.row))
      if (families.length !== last.length || families.some((f, i) => f !== last[i])) last = families
      return last
    }
  }, [board, urls, currentId])
  return useSyncExternalStore(board && urls.length ? board.subscribe : noop, snapshot)
}

export function useSessionProjects(bridge: OrbitBridge, board: ProjectBoard | undefined,
  parent: OutsideRow | undefined, side: OutsideRow | undefined, expanded: boolean) {
  const shown = useDocumentVisible()
  const covered = useCovered()
  const visible = shown && !covered && !!board
  const top = usePage(bridge, visible, parent && rowUrl(parent))
  const child = usePage(bridge, visible, side && rowUrl(side))
  const [choice, choose] = useState<string>()
  const projects: Project[] = []
  for (const page of [top, child]) {
    for (const project of page?.result.projects ?? []) {
      if (page && !projects.some(p => p.id === project.id)) projects.push({ ...project, url: page.url })
    }
  }
  const selected = projects.find(p => p.id === choice) ?? projects[0]
  const active = visible && expanded
  const page = usePage(bridge, active, selected?.url, selected?.id)
  const peers = usePeers(active ? board : undefined, page?.result.urls ?? empty.urls, parent?.id)
  const [folds, setFolds] = useState(new Map<string, boolean>())
  const id = selected?.id
  const root = parent?.id
  const isOpen = (row: string) => folds.get(id + ':' + row) ?? (row === root)
  const toggle = useCallback((row: string) => {
    const key = id + ':' + row
    setFolds(last => new Map(last).set(key, !(last.get(key) ?? (row === root))))
  }, [id, root])
  return { isOpen, toggle, projects, selected, choose, peers, more: page?.more, failed: page?.failed }
}

export type PanelProject = ReturnType<typeof useSessionProjects>
