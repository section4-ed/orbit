// @vitest-environment node
import { mkdtempSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createEventBus } from '../../../packages/events'
import { publicTopic } from '../../../src/shared/automation'
import { folderIdentity } from '../../../src/main/automation/sources'
import { afterCommit, transaction } from '../../../src/main/store/sqlite'

// Proposed local notices only. Exercise the storage contract without registering runtime topics or grants.
it.each([
  ['task.group.completed', 'group:one', 'last-member-close-receipt'],
  ['shift.failed', 'shift:two', 'settlement-receipt'],
  ['shift.schedule.missed', 'schedule:three', 'revision-and-slot'],
])('keeps %s scoped to one transition and one reviewed local destination', (topic, source, receipt) => {
  expect(publicTopic(topic)).toBe(false)
  const root = mkdtempSync(join(tmpdir(), 'orbit-receipts-'))
  const folder = join(root, 'project')
  mkdirSync(folder)
  const scope = folderIdentity(folder)!
  const wake = vi.fn()
  const connect = () => {
    const db = new DatabaseSync(join(root, 'events.sqlite'))
    return { db, bus: createEventBus({ db, transaction, afterCommit, wake }) }
  }
  let { db, bus } = connect()
  onTestFinished(() => { db.close(); rmSync(root, { recursive: true, force: true }) })
  const edge = { id: 'review', topic, scope, source, target: 'bell:owner' }
  const evidence = { id: JSON.stringify([scope, topic, source, receipt]), scope, source, topic, resultRef: receipt }
  bus.subscribe(edge)
  expect(bus.publish(evidence, [edge])).toBe(1)
  db.close()
  ;({ db, bus } = connect())
  expect(bus.publish(evidence, [edge])).toBe(0)
  const [queued] = bus.pending()
  expect(queued).toMatchObject({ scope, resultRef: receipt, target: 'bell:owner' })

  bus.unsubscribe(edge.id)
  bus.subscribe({ ...edge, id: 'replacement' })
  expect(transaction(db, () => bus.claim(queued!, 'notice'))).toBe(false)
  expect(bus.publish(evidence)).toBe(0)
  expect(bus.publish({ ...evidence, id: 'in-flight' }, [edge])).toBe(0)
  renameSync(folder, folder + '-old')
  mkdirSync(folder)
  const replacement = folderIdentity(folder)!
  expect(replacement).not.toBe(scope)
  expect(bus.publish({ ...evidence, scope: replacement, id: 'new-project' })).toBe(0)
  expect(bus.pending()).toEqual([])
  expect(wake).toHaveBeenCalledTimes(1)
})
