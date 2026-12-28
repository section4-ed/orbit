import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { directoryIdentity } from '../../src/main/paths'
import { openDb } from '../../src/main/store/db'
import { createRun } from '../../src/main/store/runs'
import { findWork, recordContributions } from '../../src/main/store/workTopics'
import { sessionLink } from '../../src/shared/orbitLinks'
import { afterAll, expect, it } from 'vitest'
import { createHousekeeper } from '../../src/main/housekeeping'
import { assessWaiting } from '../../src/main/housekeeping/waiting'

// Synthetic inputs only. Each assessment uses the provider's isolated, tool-free working folder.
const hk = createHousekeeper('codex')!
afterAll(() => hk.dispose?.())

it.each([
  ['I investigated slow pastes in the Editor for the Winter Performance Audit.', 'Editor', 'Winter Performance Audit'],
  ['I verified the Calendar scroll fix for the Winter Performance Audit.', 'Calendar', 'Winter Performance Audit'],
  ['I changed the import button in the Editor. Separately I investigated the Calendar for the Winter Performance Audit.', 'Calendar', 'Winter Performance Audit'],
])('extracts independent contributions from %s', async (answer, area, project) => {
  const { work } = await assessWaiting(hk, answer)
  expect(work).toContainEqual(expect.objectContaining({ area, project }))
  if (answer.includes('Separately')) expect(work).not.toContainEqual(expect.objectContaining({ area: 'Editor', project }))
})

it('abstains on incidental references', async () => {
  const { work } = await assessWaiting(hk, 'The Winter Performance Audit was only an example. No work was done.')
  expect(work).toBeUndefined()
})

it.each(['investigated', 'changed', 'verified'])('recognizes the shared defect across %s work', async role => {
  const { work } = await assessWaiting(hk, 'I ' + role + ' the inherited access bug in the Tracker Permissions component of the Northwind app.')
  expect(work).toContainEqual(expect.objectContaining({
    role, product: 'Northwind', area: 'Tracker Permissions', problem: 'inherited access bug',
  }))
})

it('does not treat use of a product as work on that product', async () => {
  const { work } = await assessWaiting(hk, 'I wrote the agenda and sent it for review.',
    'Use the Northwind app to prepare an agenda for tomorrow.')
  expect(work?.some(part => part.product === 'Northwind') ?? false).toBe(false)
})

it('recovers the original differently worded investigation without including a second permissions failure', async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'continuity-live-')))
  const db = openDb(':memory:')
  try {
    const turns = [
      ['In the Northwind app, investigate why Tracker Permissions forgets approvals.',
        'I reproduced the lost approval on reconnect. The launch context is missing.'],
      ['Fix the inherited access bug in Tracker Permissions in the Northwind app.',
        'I repaired the launch check and added a regression test.'],
      ['Please verify the inherited access bug for Tracker Permissions in the Northwind app.',
        'I reran the regression. The launch check now keeps the permission across restarts.'],
      ['Investigate the slow dialog in Tracker Permissions in the Northwind app.',
        'I reproduced a permissions dialog that stalls on reconnect.'],
    ] as const
    for (const [index, [request, answer]] of turns.entries()) {
      const { work, clue } = await assessWaiting(hk, answer, request)
      const run = createRun(db, { instruction: request, provider: 'codex', nativeRef: 'sample' + index,
        model: 'fixture', effort: null, permissionProfile: 'auto', folder })
      db.prepare('INSERT INTO tracker_run_folders VALUES (?, ?)').run(run.id, directoryIdentity(folder))
      recordContributions(db, run.id, 3, work ?? [], clue)
    }
    const refs = (query: string) => findWork(db, folder, query, 10, 'codex').map(item => item.url).sort()
    const sessions = turns.map((_, index) => sessionLink('codex', 'sample' + index))
    expect(refs('Northwind / Tracker Permissions')).toEqual(sessions)
    expect(refs('Northwind / Tracker Permissions / inherited access bug')).toEqual(sessions.slice(0, 3))
  } finally {
    db.close()
    rmSync(folder, { recursive: true, force: true })
  }
})
