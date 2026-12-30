// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { projectFromTicket, readProject } from '../../../src/main/tickets/projectReader'

const url = 'https://linear.app/demo/project/winter-audit-abc123'
const project = { id: randomUUID(), url }
const user = { id: randomUUID(), organization: { id: randomUUID(), slug: 'demo', url: 'https://linear.app/demo' } }
const issue = (id: number) => ({ id: randomUUID(), identifier: 'WIN-' + id, title: 'Prepare the audit', project,
  status: 'Done', url: 'https://linear.app/demo/issue/WIN-' + id, secret: 'hidden' })

it('reads one exact project and all issue pages, retaining completed tickets and projecting only displayed fields', async () => {
  const parent = issue(1)
  const read = vi.fn().mockResolvedValueOnce({ user }).mockResolvedValueOnce({ entities: [project] })
    .mockResolvedValueOnce({ issues: [parent], page: { offset: 0, count: 1, hasMore: true } })
    .mockResolvedValueOnce({ issues: [{ ...issue(2), parentIssue: parent }], page: { offset: 1, count: 1, hasMore: false } })
    .mockResolvedValueOnce({ user })
  const tickets = await readProject(url, read)
  expect(tickets).toMatchObject([{ id: 'WIN-1', status: 'Done' }, { id: 'WIN-2', parent: parent.id }])
  expect(tickets[0]).not.toHaveProperty('secret')
  expect(read.mock.calls.map(([name]) => name)).toEqual(['GetCurrentUser', 'RetrieveEntities', 'ListIssues', 'ListIssues', 'GetCurrentUser'])
  expect(read.mock.calls[3]![1]).toMatchObject({ skip: 1, view: { type: 'Project', projectId: project.id } })
})

it('stops before listing on project mismatch and rejects foreign issues and account changes', async () => {
  const read = vi.fn().mockResolvedValueOnce({ user }).mockResolvedValueOnce({ entities: [{ ...project, url: url + '0' }] })
  await expect(readProject(url, read)).rejects.toThrow()
  expect(read).toHaveBeenCalledTimes(2)
  for (const change of [true, false]) {
    const item = issue(1)
    const list = vi.fn().mockResolvedValueOnce({ user }).mockResolvedValueOnce({ entities: [project] })
      .mockResolvedValueOnce({ issues: [change ? item : { ...item, project: {} }], page: { offset: 0, count: 1, hasMore: false } })
      .mockResolvedValueOnce({ user: { ...user, id: randomUUID() } })
    await expect(readProject(url, list)).rejects.toThrow()
    expect(list).toHaveBeenCalledTimes(change ? 4 : 3)
  }
})

it('suggests the project of the exact ticket and rejects a different workspace', async () => {
  const ticket = issue(1)
  const lookup = (url: string) => vi.fn().mockResolvedValueOnce({ user }).mockResolvedValueOnce({
    entities: [{ ...ticket, project: { name: 'Winter', url } }],
  }).mockResolvedValueOnce({ user })
  await expect(projectFromTicket(ticket.identifier, ticket.url, lookup(url))).resolves.toEqual({ name: 'Winter', url })
  await expect(projectFromTicket(ticket.identifier, ticket.url, lookup(url.replace('demo', 'other')))).rejects.toThrow()
})
