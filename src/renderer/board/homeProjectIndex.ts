import { useEffect, useState } from 'react'
import { HIDDEN_KEY } from '../../shared/agents'
import { sessionCardKey } from '../../shared/board'
import type { HomeProject } from '../../shared/linkedWork'
import { OPAQUE_ID, parseOrbitTarget, parseOrbitUrl } from '../../shared/orbitLinks'
import { indexMember } from '../../shared/ordered'
import { activityAt, markHolds, type Placement } from '../../shared/outside'
import type { OrbitBridge, OutsideRow } from '../../shared/types'
import { projectState } from '../thread/ProjectActivity'
import type { createBoardProjection } from './boardProjection'

export type ProjectBoard = ReturnType<typeof createBoardProjection>
export type ProjectSummary = HomeProject & {
  keys: Set<string>
  available: number
  attention: number
  working: number
  recent: number
  older: OutsideRow[]
  last: string
}

// A member older than Previous work can still open by its exact board key.
export function memberPlacement(board: ProjectBoard, row: OutsideRow): Placement {
  return board.placementOf(row.id)?.placement ??
    { column: 'previous', done: markHolds(row.markedDoneAt, row), unseen: false, background: 0 }
}

type State = 'attention' | 'working' | 'recent' | 'quiet'

function stateOf(board: ProjectBoard, row: OutsideRow): State {
  const placement = memberPlacement(board, row)
  if (projectState(row, placement).attention) return 'attention'
  if (placement.column === 'working') return 'working'
  return placement.column === 'recent' && !placement.done ? 'recent' : 'quiet'
}

// Keep per-card contributions private. React sees immutable totals and stable membership keys.
function track(board: ProjectBoard, project: HomeProject, keys: Set<string>) {
  const states = new Map<string, State>()
  const older = new Map<string, OutsideRow>()
  const counts = { attention: 0, working: 0, recent: 0, quiet: 0 }
  let last = ''
  function update(key: string) {
    const row = board.byCard.get(key)
    if (row && activityAt(row) > last) last = activityAt(row)
    const before = states.get(key)
    const after = row && stateOf(board, row)
    const archived = row && !board.placementOf(row.id) ? row : undefined
    const changed = archived !== older.get(key)
    if (changed) {
      if (archived) older.set(key, archived)
      else older.delete(key)
    }
    if (before === after) return changed
    if (before) counts[before]--
    if (after) {
      counts[after]++
      states.set(key, after)
    } else states.delete(key)
    return true
  }
  for (const key of keys) update(key)
  function snapshot(): ProjectSummary {
    return { ...project, keys, ...counts, available: states.size, last, older: [...older.values()] }
  }
  return { update, snapshot }
}

/** Only the open drawer keeps a reverse index. A board change never re-reads saved links. */
export function useHomeProjects(bridge: OrbitBridge, board: ProjectBoard, active: boolean) {
  const [projects, setProjects] = useState<Map<string, ProjectSummary> | null>()
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    if (!active) {
      // Settings can change provider visibility. Never expose the old snapshot during catch-up.
      setProjects(undefined)
      return
    }
    const read = bridge.links?.homeProjects
    let live = true, busy = false, all = true
    const pending = new Set<string>()
    const owners = new Map<string, Set<string>>()
    const entries = new Map<string, ProjectSummary>()
    const tracked = new Map<string, ReturnType<typeof track>>()
    const offCards = board.subscribeCards(keys => {
      const affected = new Set<string>()
      for (const key of keys) for (const id of owners.get(key) ?? []) {
        if (tracked.get(id)?.update(key)) affected.add(id)
      }
      for (const id of affected) entries.set(id, tracked.get(id)!.snapshot())
      if (affected.size && !busy) setProjects(new Map(entries))
    })
    async function flush() {
      if (!live || busy || (!all && !pending.size)) return
      busy = true
      const ids = all ? undefined : [...pending]
      all = false
      pending.clear()
      try {
        const rows = read ? await read(ids) : []
        if (!live || all) return
        if (!ids) {
          tracked.clear()
          owners.clear()
          entries.clear()
        } else for (const id of ids) {
          for (const key of entries.get(id)?.keys ?? []) indexMember(owners, key, id, false)
          tracked.delete(id)
          entries.delete(id)
        }
        for (const row of rows) {
          const keys = new Set<string>()
          for (const url of row.sessions) {
            const link = parseOrbitUrl(url)
            if (link) keys.add(sessionCardKey(link.provider, link.ref))
          }
          for (const key of keys) indexMember(owners, key, row.id, true)
          const item = track(board, row, keys)
          tracked.set(row.id, item)
          entries.set(row.id, item.snapshot())
        }
        if (!pending.size) setProjects(new Map(entries))
      } catch {
        if (live) {
          live = false
          offCards()
          setProjects(null)
        }
      } finally {
        busy = false
        if (live && (all || pending.size)) void flush()
      }
    }
    const off = bridge.onChange(event => {
      if (!live) return
      if (event.kind === 'sessionProjects') {
        for (const id of event.projectIds) if (OPAQUE_ID.test(id)) pending.add(id)
      } else if (event.kind === 'sessionLinksMoved') {
        for (const url of event.neighbors) {
          const target = parseOrbitTarget(url)
          if (target?.kind === 'project') pending.add(target.id)
        }
      } else if (event.kind === 'settings' && event.key === HIDDEN_KEY) {
        all = true
        owners.clear()
        entries.clear()
        setProjects(undefined)
      } else return
      queueMicrotask(flush)
    })
    queueMicrotask(flush)
    return () => { live = false; off(); offCards() }
  }, [active, board, bridge, retry])
  return { projects, retry: () => { setProjects(undefined); setRetry(n => n + 1) } }
}
