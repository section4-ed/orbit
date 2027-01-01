// @vitest-environment node
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DeliveryFailure, EventDelivery, OUTPUT_READY } from '../../../src/main/agents/eventDelivery'
import { eventBus } from '../../../src/main/automation/dispatch'
import { openDb } from '../../../src/main/store/db'

const scope = 'test-folder'
let db: DatabaseSync
let delivery: EventDelivery

beforeEach(() => {
  db = openDb(':memory:')
})
afterEach(() => {
  delivery.stop()
  db.close()
})

it('records the reason a delivery failure carries and the general line for any other error', async () => {
  const changed = vi.fn()
  delivery = new EventDelivery(db, Date.now, () => false, async ({ target }) => {
    throw target === 'reviewer' ? new DeliveryFailure('Synthetic reason a run may show.') : new Error('Synthetic detail nobody reviewed.')
  }, vi.fn(), changed, vi.fn(), () => undefined)
  const bus = eventBus(db)
  bus.subscribe({ id: 'explained', scope, source: 'source', topic: OUTPUT_READY, target: 'reviewer' })
  bus.subscribe({ id: 'other', scope, source: 'source', topic: OUTPUT_READY, target: 'listener' })
  bus.publish({ id: 'report', scope, source: 'source', topic: OUTPUT_READY, resultRef: '{}' })

  delivery.start()
  await vi.waitFor(() => expect(bus.pending()).toEqual([]))

  expect(bus.history('reviewer')).toMatchObject([{ state: 'failed', reason: 'Synthetic reason a run may show.' }])
  expect(bus.history('listener')).toMatchObject([{ state: 'failed', reason: 'Check the agents, their project and the source result.' }])
  expect(changed.mock.calls.map(([target]) => target).sort()).toEqual(['listener', 'reviewer'])
})
