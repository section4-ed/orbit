import type { DatabaseSync } from 'node:sqlite'
import { patchOrder } from '../shared/ordered'
import { markHolds } from '../shared/outside'
import { compareBoardRows } from '../shared/board'
import type { ChangeEvent, OutsideRow } from '../shared/types'
import { boardRowsByRef, outsideRows, parentKeyOf, parentRows, runRows, type BoardRowOptions } from './outside/file'
import { boardReader } from './rowChanges'
import { boardLayout, boardRevision, pinKey, pinnedKeys } from './store/board'
import { externalSessionsOfRuns, listExternalSessions, type ExternalSession } from './store/external'
import { listBoardRuns, type BoardRun } from './store/runs'

type Desktop = Pick<BoardRowOptions, 'approvalFor' | 'dot' | 'dotTaskIds'>
type HomeEntry = Pick<BoardRun, 'run' | 'parentRef' | 'instruction' | 'waitingReason' | 'doneAt' | 'doneRevision'> & { row: OutsideRow; own: ExternalSession | null }

const byRow = (a: HomeEntry, b: HomeEntry) => compareBoardRows(a.row, b.row)
type HomeList = { entries: HomeEntry[]; change?: { base: HomeEntry[]; removed: HomeEntry[]; added: HomeEntry[] } }

const homeCandidate = ({ run }: BoardRun) => run.origin === 'orbit' && run.nativeRef !== null

/** One lazy read per batch, whoever asks first. Only display data lives here. */
export function boardProjection(db: DatabaseSync, desktop: () => Desktop) {
  const candidates = new Map<string, HomeEntry>()
  const completed = new Map<string, HomeEntry>()
  // Home never included desktop hook approvals or the dot's connected room.
  // Share the common rows and keep a plain version only where those inputs differ.
  const plain = new WeakMap<OutsideRow, OutsideRow>()
  const homeRow = (row: OutsideRow) => plain.get(row) ?? row
  // Desktop and alert reads can run long after the phone disconnected. Collect the
  // original values by id and only patch a sorted list when that list is requested.
  function homeList(includeDone: boolean) {
    let list: HomeList | undefined
    const pending = new Map<string, HomeEntry | undefined>()
    const get = (id: string) => candidates.get(id) ?? (includeDone ? completed.get(id) : undefined)
    return {
      invalidate(ids?: string[]) {
        if (!ids) {
          pending.clear()
          list = undefined
        } else if (list) {
          for (const id of ids) {
            if (!pending.has(id)) pending.set(id, get(id))
            // Bound retained changes when the phone stays away through a broad refresh.
            if (pending.size > 64) {
              pending.clear()
              list = undefined
              break
            }
          }
        }
      },
      read() {
        if (!list) {
          const entries = [...candidates.values()]
          if (includeDone) for (const item of completed.values()) entries.push(item)
          list = { entries: entries.sort(byRow) }
        } else if (pending.size) {
          const removed: HomeEntry[] = []
          const added: HomeEntry[] = []
          for (const [id, before] of pending) {
            if (before) removed.push(before)
            const after = get(id)
            if (after) added.push(after)
          }
          pending.clear()
          // Retain one step only. Consumers that skipped a revision use the full snapshot.
          const base = list.entries
          if (removed.length || added.length) {
            list = { entries: patchOrder(base, new Set(removed), added, byRow), change: { base, removed, added } }
          }
        }
        return list
      },
    }
  }
  const ordered = homeList(false)
  const orderedWithDone = homeList(true)
  let pinned = new Map<string, string>()
  let revision: string | undefined
  let layout: ReturnType<typeof boardLayout> | undefined

  const reader = boardReader((only, ids) => {
    const options = desktop()
    const sessions = only === 'runs' ? [] : listExternalSessions(db, 'new', ids)
    const runs = only === 'outside' ? [] : listBoardRuns(db, ids)
    const rowByRef = ids ? parentRows(db, [
      ...sessions.map(s => s.parentRef && parentKeyOf(s.provider, s.parentRef)),
      ...runs.map(r => r.parentRef),
    ], options.dot) : boardRowsByRef(db)
    const base = { placementOnly: true, rowByRef }
    const opts = { ...base, ...options }
    const outside = outsideRows(db, '', [], opts, sessions)
    const rows = runRows(db, '', [], opts, runs)
    // An existing standalone pin can become a child pin when a listing discovers its parent,
    // including through a filed outside record. No layout write accompanies that discovery.
    const patch = outside.concat(rows)
    if (ids && layout && patch.some(({ cardKey }) => pinned.has(cardKey) && pinned.get(cardKey) !== pinKey(db, cardKey))) {
      layout = undefined
    }
    if (only !== 'outside') {
      ordered.invalidate(ids)
      orderedWithDone.invalidate(ids)
    }
    if (!ids) {
      candidates.clear()
      completed.clear()
      layout = undefined
    } else if (only === 'runs') {
      for (const id of ids) {
        candidates.delete(id)
        completed.delete(id)
      }
    }
    for (const [i, row] of outside.entries()) {
      const session = sessions[i]!
      if (row.dotTask || row.waitingReason === 'approval') plain.set(row, outsideRows(db, '', [], base, [session])[0]!)
    }
    const available = runs.filter(homeCandidate)
    const own = available.length ? externalSessionsOfRuns(db, available.map(r => r.run.id)) : undefined
    for (const [i, row] of rows.entries()) {
      const entry = runs[i]!
      const { run, parentRef, instruction, waitingReason, doneAt, doneRevision } = entry
      const session = own?.get(run.id) ?? null
      if (row.dotTask || row.provider === 'dot' || row.waitingReason === 'approval') {
        plain.set(row, runRows(db, '', [], base, [entry])[0]!)
      }
      if (homeCandidate(entry)) {
        const into = markHolds(doneAt, row) ? completed : candidates
        into.set(run.id, { run, parentRef, instruction, waitingReason, doneAt, doneRevision, own: session, row: homeRow(row) })
      }
    }
    return patch
  })

  return {
    changed(event: ChangeEvent) {
      reader.changed(event)
      if (event.kind === 'board') layout = undefined
    },
    read: reader.read,
    readChanges: reader.readChanges,
    layout() {
      const current = boardRevision(db)
      if (!layout || revision !== current) {
        const pins = pinnedKeys(db)
        layout = boardLayout(db, pins)
        pinned = new Map([...pins].map(([resolved, stored]) => [stored, resolved]))
        revision = current
      }
      return layout
    },
    homeRuns(ids: string[]) {
      reader.named('runs', ids, true)
      return ids.flatMap(id => candidates.get(id) ?? [])
    },
    home(includeDone = false) {
      const rows = reader.read()
      return {
        ...(includeDone ? orderedWithDone : ordered).read(), sourceRows: rows,
        allRows: () => rows.map(homeRow),
      }
    },
  }
}

export type BoardProjection = ReturnType<typeof boardProjection>
