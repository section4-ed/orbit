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
