// @vitest-environment node
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { directoryIdentity } from '../../../src/main/paths'
import type { DeliveryGuard } from '../../../src/main/providers/types'
import { directedChildGuard } from '../../../src/main/sessionTools/directedChild'
import {
  claimRetry, digest, failedLaunch, launchItems, lookupLaunch, observeLaunch, priorLaunch, reserveLaunch,
} from '../../../src/main/sessionTools/receipts'
import { openDb, stmt } from '../../../src/main/store/db'
import { createRun, parentOf, setNativeRef, type NewRun } from '../../../src/main/store/runs'
import { recordTrackerRefusal, REFUSAL, trackerBlock } from '../../../src/main/tickets/policy'
import { sessionRefKey } from '../../../src/shared/board'
import type { CliProvider } from '../../../src/shared/types'

let root: string
let file: string
let db: DatabaseSync

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-launch-receipts-')))
  file = join(root, 'orbit.db')
  db = openDb(file)
})

afterEach(() => {
  if (db?.isOpen) db.close()
  rmSync(root, { recursive: true, force: true })
})

function run(overrides: Partial<NewRun> = {}) {
  return createRun(db, {
    instruction: 'Review the sample project', provider: 'claude', model: 'fixture-model',
    effort: null, permissionProfile: 'auto', folder: root, ...overrides,
  })
}

function session(nativeRef: string, provider: CliProvider = 'claude', parentRef?: string) {
  return { ...run({ provider, nativeRef, parentRef }), provider, nativeRef }
}

const newGuard = (): DeliveryGuard => () => {}

it('preserves the original batch and retry boundaries after reopening an interrupted launch', async () => {
  const caller = session('source')
  const tasks = [
    { folder: root, prompt: 'Review the sample parser' },
    { folder: root, prompt: 'Review the sample importer' },
    { folder: root, prompt: 'Review the sample exporter' },
  ]
  const hash = digest(tasks)
  const requestId = reserveLaunch(db, caller, 7, 'parent', hash, 'parent', tasks)
  const [sent, creating, pending] = launchItems(db, requestId)
  const sentRun = run()
  const sentGuard = newGuard()
  observeLaunch(db, sent.id, sentRun, sentGuard)
  sentGuard.onNativeCreate!()
  setNativeRef(db, sentRun.id, 'sample-parser')
  sentGuard.onNativeRef!('sample-parser')
  sentGuard.onDispatch!(sentRun.id, 1)

  const creatingRun = run()
  const creatingGuard = newGuard()
  observeLaunch(db, creating.id, creatingRun, creatingGuard)
  creatingGuard.onNativeCreate!()
  const prepared = run()
  observeLaunch(db, pending.id, prepared, newGuard())
  expect(claimRetry(db, pending.id)).toBe(false)

  db.close()
  db = openDb(file)
  // The receipt module's instance token changes when a new Orbit process starts.
  vi.resetModules()
  const restarted = await import('../../../src/main/sessionTools/receipts')

  expect(restarted.priorLaunch(db, caller, 7, 'parent')).toMatchObject({ id: requestId, digest: hash, revision: 1 })
  expect(() => restarted.reserveLaunch(db, caller, 7, 'parent', hash, 'parent', tasks)).toThrow(/UNIQUE constraint/)
  expect(restarted.launchItems(db, requestId)).toMatchObject([
    { id: sent.id, phase: 'dispatched', target: sentRun.id, payload: null },
    { id: creating.id, phase: 'creating', target: creatingRun.id, payload: null },
    { id: pending.id, phase: 'pending', target: prepared.id, payload: JSON.stringify(tasks[2]) },
  ])
  const result = await restarted.lookupLaunch(db, caller, {})
  expect(JSON.parse(result)).toMatchObject({
    requestId, revision: 1, cursor: null,
    items: [
      { itemId: sent.id, status: 'uncertain', link: 'orbit://session/claude/sample-parser', retryable: false },
      { itemId: creating.id, status: 'uncertain', link: null, retryable: false },
      { itemId: pending.id, status: 'failed', retryable: true },
    ],
  })
  for (const task of tasks) expect(result).not.toContain(task.prompt)
  expect(restarted.claimRetry(db, sent.id)).toBe(false)
  expect(restarted.claimRetry(db, creating.id)).toBe(false)
  expect(restarted.claimRetry(db, pending.id)).toBe(true)
  expect(restarted.claimRetry(db, pending.id)).toBe(false)
})

it('scopes lookups and cursors to the owner and leaves a tombstone when a target is deleted', async () => {
  const caller = session('source')
  const other = session('source', 'codex')
  const target = session('target', 'claude', sessionRefKey(caller.provider, caller.nativeRef))
  const tasks = [{ prompt: 'Review the sample project' }]
  const hash = digest(tasks)
  const older = reserveLaunch(db, caller, 1, 'parent', hash, 'parent', tasks)
  const foreign = reserveLaunch(db, other, 1, 'parent', hash, 'parent', tasks)
  const requestId = reserveLaunch(db, caller, 2, 'parent', hash, 'parent', tasks)
  const [item] = launchItems(db, requestId)
  const guard = newGuard()
  observeLaunch(db, item.id, target, guard)
  guard.onNativeCreate!()
  guard.onDispatch!(target.id, 1)

  expect(JSON.parse(await lookupLaunch(db, caller, {}))).toMatchObject({ requestId, cursor: older })
  expect(JSON.parse(await lookupLaunch(db, caller, { cursor: older }))).toMatchObject({ requestId: older, cursor: null })
  expect(JSON.parse(await lookupLaunch(db, other, {}))).toMatchObject({ requestId: foreign, cursor: null })
  expect(priorLaunch(db, other, 2, 'parent')).toBeUndefined()
  await expect(lookupLaunch(db, other, { requestId })).rejects.toThrow('Launch request unavailable.')
  await expect(lookupLaunch(db, other, { cursor: older })).rejects.toThrow('Launch request unavailable.')
  await expect(lookupLaunch(db, target, { requestId })).rejects.toThrow('Launch request unavailable.')

  stmt(db, 'DELETE FROM runs WHERE id = ?').run(target.id)
  const replacement = session(target.nativeRef)
  expect(JSON.parse(await lookupLaunch(db, caller, { requestId })).items).toEqual([
    { itemId: item.id, kind: 'parent', status: 'removed', retryable: false },
  ])
  expect(priorLaunch(db, caller, 2, 'parent')).toMatchObject({ id: requestId })
  expect(() => observeLaunch(db, item.id, replacement, newGuard())).toThrow('Launch already claimed.')

  stmt(db, 'DELETE FROM runs WHERE id = ?').run(caller.id)
  expect(launchItems(db, requestId)).toEqual([])
  expect(launchItems(db, older)).toEqual([])
  await expect(lookupLaunch(db, caller, { requestId })).rejects.toThrow('Launch request unavailable.')
  expect(JSON.parse(await lookupLaunch(db, other, {}))).toMatchObject({ requestId: foreign })
})

it('migrates legacy claim slots without losing independent handoff or directed child ancestry', () => {
  const source = session('source')
  const sourceKey = sessionRefKey(source.provider, source.nativeRef)
  const handoff = session('handoff', 'codex')
  const handoffKey = sessionRefKey(handoff.provider, handoff.nativeRef)
  const child = session('child', 'claude', handoffKey)
  const identity = directoryIdentity(root)!
  const parentClaim = [handoff.id, sourceKey, source.id, 3] as const
  const childClaim = [child.id, handoffKey, handoff.id, 4, child.provider, root, identity] as const

  db.exec(`
    DROP TABLE launch_items;
    DROP TABLE launch_requests;
    DROP TABLE parent_session_starts;
    DROP TABLE directed_child_projects;
    CREATE TABLE parent_session_starts (
      run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
      source_key TEXT NOT NULL,
      request_run_id TEXT NOT NULL,
      request_seq INTEGER NOT NULL,
      UNIQUE (request_run_id, request_seq)
    );
    CREATE TABLE directed_child_projects (
      run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
      parent_key TEXT NOT NULL,
      request_run_id TEXT NOT NULL,
      request_seq INTEGER NOT NULL,
      provider TEXT NOT NULL,
      folder TEXT NOT NULL,
      identity TEXT NOT NULL,
      UNIQUE (request_run_id, request_seq, provider, folder)
    );
  `)
  stmt(db, 'INSERT INTO parent_session_starts VALUES (?, ?, ?, ?)').run(...parentClaim)
  stmt(db, 'INSERT INTO directed_child_projects VALUES (?, ?, ?, ?, ?, ?, ?)').run(...childClaim)
  recordTrackerRefusal(db, 'claude', source.nativeRef)

  db.close()
  db = openDb(file)

  expect(stmt(db, 'SELECT * FROM parent_session_starts').all()).toEqual([{
    run_id: handoff.id, source_key: sourceKey, request_run_id: source.id, request_seq: 3, item_key: '',
  }])
  expect(stmt(db, 'SELECT * FROM directed_child_projects').all()).toEqual([{
    run_id: child.id, parent_key: handoffKey, request_run_id: handoff.id, request_seq: 4,
    provider: child.provider, folder: root, identity, item_key: '',
  }])
  expect(parentOf(db, handoffKey)).toBeNull()
  expect(parentOf(db, sessionRefKey(child.provider, child.nativeRef))).toBe(handoffKey)
  expect(trackerBlock(db, handoff, handoff.id)).toBe(REFUSAL)
  const resumed = session(handoff.nativeRef, handoff.provider)
  expect(trackerBlock(db, resumed, resumed.id)).toBe(REFUSAL)
  expect(trackerBlock(db, child, child.id)).toBe(REFUSAL)
  const childGuard = directedChildGuard(db, handoff, child)
  expect(childGuard).toBeTypeOf('function')
  expect(childGuard).not.toThrow()
  expect(directedChildGuard(db, source, child)).toBeUndefined()

  const newParent = run()
  const newChild = run()
  const addParent = stmt(db, 'INSERT INTO parent_session_starts VALUES (?, ?, ?, ?, ?)')
  const addChild = stmt(db, 'INSERT INTO directed_child_projects VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  expect(() => addParent.run(newParent.id, ...parentClaim.slice(1), '')).toThrow(/UNIQUE constraint/)
  expect(() => addChild.run(newChild.id, ...childClaim.slice(1), '')).toThrow(/UNIQUE constraint/)
  expect(addParent.run(newParent.id, ...parentClaim.slice(1), 'new-item').changes).toBe(1)
  expect(addChild.run(newChild.id, ...childClaim.slice(1), 'new-item').changes).toBe(1)

  db.close()
  db = openDb(file)
  expect(stmt(db, 'SELECT item_key FROM parent_session_starts ORDER BY item_key').all()).toEqual([
    { item_key: '' }, { item_key: 'new-item' },
  ])
  expect(stmt(db, 'SELECT item_key FROM directed_child_projects ORDER BY item_key').all()).toEqual([
    { item_key: '' }, { item_key: 'new-item' },
  ])
})

it('rejects late creation and dispatch callbacks and ignores stale evidence after replacing an attempt', async () => {
  const caller = session('source')
  const tasks = [{ folder: root, prompt: 'Review the sample project' }]
  const requestId = reserveLaunch(db, caller, 1, 'parent', digest(tasks), 'parent', tasks)
  const [item] = launchItems(db, requestId)
  const earlier = run()
  const stale = newGuard()
  observeLaunch(db, item.id, earlier, stale)

  // A pre-creation failure releases the target. Retrying moves the saved item back to pending.
  stmt(db, 'UPDATE launch_items SET target = NULL WHERE id = ?').run(item.id)
  failedLaunch(db, item.id, 'launch_failed')
  expect(claimRetry(db, item.id)).toBe(true)
  const replacement = run()
  const live = newGuard()
  observeLaunch(db, item.id, replacement, live)
  setNativeRef(db, replacement.id, 'replacement')
  live.onNativeRef!('replacement')
  setNativeRef(db, replacement.id, 'new-unrelated-session')
  const before = await lookupLaunch(db, caller, { requestId })
  expect(before).not.toContain('new-unrelated-session')

  expect(() => stale.onNativeCreate!()).toThrow('Launch no longer pending.')
  expect(() => stale.onDispatch!(earlier.id, 1)).toThrow('Launch no longer pending.')
  stale.onLaunchEvidence!({ actualCwd: join(root, 'stale'), model: 'stale-model', cwdEvidence: 'provider', accepted: true })
  expect(await lookupLaunch(db, caller, { requestId })).toBe(before)

  live.onNativeCreate!()
  live.onDispatch!(replacement.id, 1)
  live.onLaunchEvidence!({ actualCwd: root, model: replacement.model!, cwdEvidence: 'provider', accepted: true })
  failedLaunch(db, item.id, 'late_failure')
  const verified = await lookupLaunch(db, caller, { requestId })
  expect(JSON.parse(verified).items).toMatchObject([
    { itemId: item.id, runId: replacement.id, status: 'verified', actualCwd: root, retryable: false },
  ])

  db.close()
  expect(() => live.onLaunchEvidence!({ actualCwd: join(root, 'late') })).not.toThrow()
  db = openDb(file)
  expect(await lookupLaunch(db, caller, { requestId })).toBe(verified)
})

it.each([false, true])('wakes the batch when every surviving provider reports acceptance and directory (removed sibling %s)', async removed => {
  const caller = session('source')
  const requestId = reserveLaunch(db, caller, 7, 'parent', 'hash', 'parent', [{folder: root}, {folder: root}])
  const guards = launchItems(db, requestId).map((item, index) => {
    const child = session('child-' + index)
    const guard = newGuard()
    observeLaunch(db, item.id, child, guard)
    guard.onDispatch!(child.id, 1)
    return guard
  })
  const ready = vi.fn()
  const batch = lookupLaunch(db, caller, {requestId, waitMs: 15_000}).then(ready)
  if (removed) {
    stmt(db, 'DELETE FROM runs WHERE id=?').run(launchItems(db, requestId)[0]!.target)
  } else {
    guards[0]!.onLaunchEvidence!({actualCwd: root})
    guards[0]!.onLaunchEvidence!({accepted: true})
  }
  const recovered = vi.fn()
  const resumed = lookupLaunch(db, caller, {waitMs: 10_000}).then(recovered)
  guards[1]!.onLaunchEvidence!({accepted: true})
  await new Promise(resolve => setImmediate(resolve))
  expect(ready).not.toHaveBeenCalled()
  expect(recovered).not.toHaveBeenCalled()
  guards[1]!.onLaunchEvidence!({actualCwd: root})
  await Promise.all([batch, resumed])
  expect(recovered).toHaveBeenCalledExactlyOnceWith(ready.mock.calls[0]![0])
  expect(JSON.parse(ready.mock.calls[0]![0]).items.map((item: {status: string}) => item.status)).toEqual([removed ? 'removed' : 'verified', 'verified'])
})
