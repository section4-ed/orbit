import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { sessionRefKey } from '../../shared/board'
import { sessionLink } from '../../shared/orbitLinks'
import type { Run } from '../../shared/types'
import type { DeliveryGuard } from '../providers/types'
import { realOrSelf } from '../paths'
import { stmt, transaction } from '../store/db'
import { getRun } from '../store/runs'
import { currentComposerRequest } from './directedChild'

// Only a new Orbit process can prove an unfinished reservation has lost its executor.
const instance = randomUUID()
const watchers = new Map<string, Set<() => void>>()
function changed(id: string) {
  for (const notify of watchers.get(id) ?? []) notify()
}

type Caller = Run & { nativeRef: string }
type Kind = 'parent' | 'worker' | 'side' | 'send'
export interface LaunchItem {
  id: string
  request: string
  payload: string | null
  folder: string | null
  requested: string | null
  identity: string | null
  phase: string
  target: string | null
}
export interface LaunchRequest {
  id: string
  source: string
  seq: number
  scope: string | null
  binding: string
  digest: string
  revision: number
}
export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const launchBinding = (run: Run) => digest([run.folder, run.permissionProfile, run.model, run.effort, run.fast])
const owner = (caller: Caller) => sessionRefKey(caller.provider, caller.nativeRef)
export const PARENT_DENIED_ACTION = 'parent_provider_denied'
const RECEIPT_SOURCE = `(action <> '${PARENT_DENIED_ACTION}' OR source=?)`

export function priorLaunch(db: DatabaseSync, caller: Caller, seq: number, action: string) {
  return stmt(db, 'SELECT * FROM launch_requests WHERE source=? AND seq=? AND action=? AND owner=?')
    .get(caller.id, seq, action, owner(caller)) as unknown as LaunchRequest | undefined
}

export function reserveLaunch(db: DatabaseSync, caller: Caller, seq: number, action: string, hash: string,
  kind: Kind, tasks: { folder?: string; prompt?: string; provider?: string; model?: string; effort?: string }[], scope?: string) {
  return transaction(db, () => {
    const id = randomUUID()
    stmt(db, 'INSERT INTO launch_requests(id,owner,source,seq,action,digest,scope,binding) VALUES(?,?,?,?,?,?,?,?)')
      .run(id, owner(caller), caller.id, seq, action, hash, scope ?? null, launchBinding(caller))
    tasks.forEach((task, index) => {
      stmt(db, 'INSERT INTO launch_items(id,request,position,kind,payload,requested,instance) VALUES(?,?,?,?,?,?,?)')
        .run(randomUUID(), id, index, kind, kind === 'parent' ? JSON.stringify(task) : null, task.folder ?? null, instance)
    })
    return id
  })
}

export function launchItems(db: DatabaseSync, request: string) {
  return stmt(db, 'SELECT * FROM launch_items WHERE request=? ORDER BY position').all(request) as unknown as LaunchItem[]
}

/** Claude reports the denial before completing the active provider turn. */
export function recordClaudeParentLaunchDenial(db: DatabaseSync, runId: string, nativeRef: string): void {
  if (!db.isOpen) return
  const caller = getRun(db, runId)
  if (!caller || caller.provider !== 'claude' || caller.nativeRef !== nativeRef) return
  const request = currentComposerRequest(db, caller, 'evidence')
  if (!request) return
  transaction(db, () => {
    const id = randomUUID()
    // Leave the real launch's reservation key available to any already-dispatched Orbit tool call.
    const inserted = stmt(db, `INSERT INTO launch_requests(id,owner,source,seq,action,digest,binding)
      SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM launch_requests WHERE source=? AND seq=? AND action='parent')
      ON CONFLICT(source,seq,action) DO NOTHING`).run(id, sessionRefKey('claude', nativeRef), runId, request.seq,
      PARENT_DENIED_ACTION, digest(PARENT_DENIED_ACTION), launchBinding(caller), runId, request.seq)
    if (inserted.changes) {
      stmt(db, `INSERT INTO launch_items(id,request,position,kind,provider,phase,reason)
        VALUES(?,?,0,'parent','claude','provider_denied','claude_permission_denied')`).run(randomUUID(), id)
    }
  })
}

export function ownedRequest(db: DatabaseSync, caller: Caller, id: string) {
  const row = stmt(db, `SELECT * FROM launch_requests WHERE owner=? AND id=? AND ${RECEIPT_SOURCE}`).get(owner(caller), id, caller.id)
  if (!row) throw new Error('Launch request unavailable.')
  return row as unknown as LaunchRequest
}

// Hooks travel only with this launch. A late callback may never bind a replacement attempt.
export function observeLaunch(db: DatabaseSync, id: string, run: Run, guard: DeliveryGuard) {
  if (!stmt(db, "UPDATE launch_items SET target=?, folder=?, configured=?, provider=?, native_ref=?, instance=? WHERE id=? AND phase='pending' AND target IS NULL")
    .run(run.id, realOrSelf(run.folder), run.model, run.provider, run.nativeRef, instance, id).changes) throw new Error('Launch already claimed.')
  const request = String(stmt(db, 'SELECT request FROM launch_items WHERE id=?').get(id)!.request)
  const mark = (phase: string) => {
    if (!stmt(db, "UPDATE launch_items SET phase=?,payload=NULL WHERE id=? AND target=? AND phase IN ('pending','creating')")
      .run(phase, id, run.id).changes) throw new Error('Launch no longer pending.')
    changed(request)
  }
  const before = guard.onNativeCreate
  guard.onNativeCreate = () => { before?.(); mark('creating') }
  guard.onDispatch = () => mark('dispatched')
  guard.onNativeRef = ref => {
    stmt(db, 'UPDATE launch_items SET native_ref=? WHERE id=? AND target=? AND native_ref IS NULL').run(ref, id, run.id)
    changed(request)
  }
  guard.onLaunchEvidence = e => {
    if (!db.isOpen) return
    if (e.accepted === false) {
      stmt(db, "UPDATE launch_items SET phase='uncertain',reason='delivery_unconfirmed' WHERE id=? AND target=? AND accepted=0")
        .run(id, run.id)
      changed(request)
      return
    }
    stmt(db, `UPDATE launch_items SET cwd=coalesce(?,cwd),evidence=coalesce(?,evidence),
      model=coalesce(?,model),accepted=max(accepted,?) WHERE id=? AND target=?`)
      .run(e.actualCwd ? realOrSelf(e.actualCwd) : null, e.cwdEvidence ?? null, e.model ?? null, Number(!!e.accepted), id, run.id)
    changed(request)
  }
}

export function settleSend(db: DatabaseSync, request: string, accepted: boolean) {
  stmt(db, `UPDATE launch_items SET phase=?, accepted=?, reason=? WHERE request=? AND phase='dispatched'`)
    .run(accepted ? 'accepted' : 'uncertain', Number(accepted), accepted ? null : 'delivery_unconfirmed', request)
  changed(request)
}

export function failedLaunch(db: DatabaseSync, id: string, reason: string, cancelled = false) {
  stmt(db, `UPDATE launch_items SET phase=CASE WHEN phase IN ('failed','pending') AND target IS NULL THEN ? ELSE 'uncertain' END,
    reason=?,payload=CASE WHEN target IS NULL AND ?=0 THEN payload END WHERE id=? AND accepted=0`)
    .run(cancelled ? 'cancelled' : 'failed', reason, Number(cancelled), id)
  const item = stmt(db, 'SELECT request FROM launch_items WHERE id=?').get(id)
  if (item) changed(String(item.request))
}

export function receipt(db: DatabaseSync, caller: Caller, id: string, message?: string) {
  const request = ownedRequest(db, caller, id)
  const items = stmt(db, `SELECT i.id,i.kind,i.requested,i.folder,i.identity,i.phase,i.reason,i.cwd,i.evidence,
    i.model AS reported,i.accepted,i.payload IS NOT NULL AS retained,i.target,i.instance,r.id AS run,i.native_ref,i.configured AS model,i.provider
    FROM launch_items i LEFT JOIN runs r ON r.id=i.target WHERE i.request=? ORDER BY i.position`).all(id).map(row => {
    if (row.phase === 'provider_denied') return {
      itemId: row.id, kind: row.kind, provider: row.provider, status: row.phase, accepted: false, retryable: false, reason: row.reason,
    }
    if (row.target && !row.run) return { itemId: row.id, kind: row.kind, status: 'removed', retryable: false }
    const link = row.native_ref && sessionLink(row.provider as Run['provider'], String(row.native_ref))
    const mismatch = (row.cwd && row.cwd !== row.folder) || (row.reported && row.reported !== row.model)
    const abandoned = row.instance !== instance && !row.accepted && ['pending','creating','dispatched'].includes(String(row.phase))
    const phase = abandoned ? (row.phase === 'pending' && !row.native_ref ? 'failed' : 'uncertain') : row.phase
    const verified = link && row.accepted && row.cwd && row.phase === 'dispatched' && !mismatch
    return {
      itemId: row.id, kind: row.kind, runId: row.run, sessionId: row.native_ref, link,
      projectId: row.identity && digest(row.identity), requestedFolder: row.requested, resolvedFolder: row.folder,
      actualCwd: row.cwd, cwdEvidence: row.evidence ?? 'unknown', provider: row.provider,
      model: row.reported ?? row.model, modelEvidence: row.reported ? 'reported' : 'configured',
      accepted: !!row.accepted,
      status: mismatch ? 'blocked' : verified ? 'verified' : row.accepted ? 'accepted' : phase === 'creating' && link ? 'created' : phase,
      retryable: phase === 'failed' && !!row.retained, reason: mismatch ? 'provider_mismatch' : row.reason,
    }
  })
  const older = stmt(db, `SELECT id FROM launch_requests WHERE owner=? AND ${RECEIPT_SOURCE}
    AND rowid < (SELECT rowid FROM launch_requests WHERE id=?) ORDER BY rowid DESC LIMIT 1`).get(owner(caller), caller.id, id)
  return JSON.stringify({ requestId: id, revision: request.revision, items, cursor: older?.id ?? null, message })
}

export function claimRetry(db: DatabaseSync, id: string) {
  return transaction(db, () => {
    // A process died between committing a new run and reaching its external creation hook.
    const stale = stmt(db, `SELECT target FROM launch_items WHERE id=? AND phase='pending' AND instance<>?
      AND native_ref IS NULL AND payload IS NOT NULL AND target IS NOT NULL`).get(id, instance)
    if (stale) {
      stmt(db, "DELETE FROM parent_session_starts WHERE run_id=? AND (item_key=? OR item_key='')").run(stale.target, id)
      stmt(db, 'UPDATE launch_items SET target=NULL WHERE id=?').run(id)
    }
    return !!stmt(db, `UPDATE launch_items SET phase='pending', reason=NULL, instance=? WHERE id=? AND target IS NULL
      AND payload IS NOT NULL AND (phase='failed' OR (phase='pending' AND instance<>?))`).run(instance, id, instance).changes
  })
}

export async function lookupLaunch(db: DatabaseSync, caller: Caller, args: Record<string, unknown>, signal?: AbortSignal) {
  const id = args.requestId ?? args.cursor ?? stmt(db, `SELECT id FROM launch_requests WHERE owner=? AND ${RECEIPT_SOURCE}
    ORDER BY rowid DESC LIMIT 1`).get(owner(caller), caller.id)?.id
  if (typeof id !== 'string') throw new Error('Launch request unavailable.')
  const current = receipt(db, caller, id)
  const waiting = (body: string) => JSON.parse(body).items.some((item: {status: string; kind: string}) =>
    ['pending','creating','created','dispatched'].includes(item.status) || (item.kind === 'parent' && item.status === 'accepted'))
  if (!args.waitMs || !waiting(current)) return current
  signal?.throwIfAborted()
  const listeners = watchers.get(id) ?? new Set()
  watchers.set(id, listeners)
  await new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timeout)
      signal?.removeEventListener('abort', done)
      listeners.delete(notify)
      if (!listeners.size) watchers.delete(id)
      resolve()
    }
    // Acceptance and directory evidence can arrive separately, in either order, for each sibling.
    // Recovery and the initial wait use the same rule. Sends and worker lookups still wake on any change.
    const notify = () => {
      if (db.isOpen && stmt(db, `SELECT 1 FROM launch_items WHERE request=? AND kind='parent'
        AND (target IS NULL OR EXISTS (SELECT 1 FROM runs WHERE id=launch_items.target))
        AND (phase IN ('pending','creating') OR (phase='dispatched' AND (accepted=0 OR cwd IS NULL OR native_ref IS NULL)))
        LIMIT 1`).get(id)) return
      done()
    }
    const timeout = setTimeout(done, Math.min(30_000, Number(args.waitMs)))
    signal?.addEventListener('abort', done, { once: true })
    listeners.add(notify)
  })
  signal?.throwIfAborted()
  return receipt(db, caller, id)
}
