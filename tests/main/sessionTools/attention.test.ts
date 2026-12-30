import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { runRows } from '../../../src/main/outside/file'
import type { SessionsDeps } from '../../../src/main/sessions'
import { bindSessionTools } from '../../../src/main/sessionTools/bind'
import { answerMcp, ATTENTION_TOOL, exposedToolNames, LOCAL_TOOL_NAMES, type SessionToolHandlers } from '../../../src/main/sessionTools/mcp'
import { TurnWaits } from '../../../src/main/sessionTools/waits'
import { openDb } from '../../../src/main/store/db'
import { createRun, getRun, openPending, setRunStatus } from '../../../src/main/store/runs'
import { clearBlocker, sessionBlockers } from '../../../src/main/store/sessionBlockers'
import { sessionFamilies, sessionPlacement, PREVIOUS_MS } from '../../../src/shared/outside'

const request = { blocker: 'Access required', action: 'Sign in on the Mac', ticket: 'DEMO-42' }

function setup(db: ReturnType<typeof openDb>) {
  const start = (nativeRef: string, parentRef?: string) => createRun(db, {
    provider: 'codex', nativeRef, parentRef, instruction: 'Example', model: 'fixture', effort: null,
    permissionProfile: 'auto', folder: '/fixture', status: 'running',
  }).id
  const lead = start('lead')
  const child = start('child', 'codex:lead')
  const agentLive = vi.fn(() => true)
  const changed = vi.fn()
  const unexpected = () => { throw new Error('Unexpected dependency') }
  let tools!: SessionToolHandlers
  bindSessionTools({ db } as SessionsDeps, {
    ready: Promise.resolve(), server: { bind: handlers => { tools = handlers } },
    waits: new TurnWaits(db, () => false), readUsage: unexpected, supervisor: { agentLive, connectorSnapshot: unexpected },
    saveAgent: unexpected, conversation: { call: unexpected }, confirmProjectApproval: unexpected, attentionChanged: changed,
  })
  const call = (args: Record<string, unknown>, runId = lead) => answerMcp(runId, {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: ATTENTION_TOOL, arguments: args },
  }, tools, '1')
  return { lead, child, start, call, changed, agentLive, tools }
}

it('patches only the flagged session once per distinct blocker while its family continues working', async () => {
  using db = openDb(':memory:')
  const { lead, child, call, changed, tools } = setup(db)
  expect(exposedToolNames(tools)).toContain(ATTENTION_TOOL)
  expect(LOCAL_TOOL_NAMES).not.toContain(ATTENTION_TOOL)
  db.prepare('UPDATE runs SET agent_started = 1 WHERE id = ?').run(child)
  const args = { ...request, session: 'orbit://session/codex/child' }
  for (let i = 0; i < 10; i++) await call(args)
  expect(changed).toHaveBeenCalledExactlyOnceWith(child)
  await call({ ...args, action: 'Review the proposed permission' })
  expect(changed.mock.calls).toEqual([[child], [child]])
  const [one, two] = sessionBlockers(db, child)
  expect(one).toMatchObject(request)
  const waits = new TurnWaits(db, () => false)
  expect(waits.held(getRun(db, child)!)).toBe('working')
  setRunStatus(db, child, 'idle')
  expect(waits.held(getRun(db, child)!)).toBeNull()
  expect(sessionBlockers(db, lead)).toEqual([])
  const family = () => sessionFamilies(runRows(db, '/fixture', []), Date.now())[0]!
  expect(family()).toMatchObject({ ownPlacement: { column: 'working' }, placement: { reason: 'blocker' }, waitingOn: { id: child } })
  expect(clearBlocker(db, lead, one!.id)).toBe(false)
  expect(clearBlocker(db, child, one!.id)).toBe(true)
  expect(clearBlocker(db, child, one!.id)).toBe(false)
  expect(sessionBlockers(db, child)).toEqual([two])
  expect(family().placement.column).toBe('needs_you')
  expect(clearBlocker(db, child, two!.id)).toBe(true)
  expect(family().placement.column).toBe('working')
})

it('keeps an explicit request across a turn, restart and aging, behind real questions and approvals', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'session-blocker-'))
  const file = join(dir, 'fixture.sqlite')
  try {
    const db = openDb(file)
    const { lead, call } = setup(db)
    try {
      await call(request)
      setRunStatus(db, lead, 'idle')
      setRunStatus(db, lead, 'running')
    } finally { db.close() }
    using restored = openDb(file)
    const place = () => sessionPlacement(runRows(restored, '/fixture', [], { runIds: [lead] })[0]!, Date.now() + PREVIOUS_MS * 2)
    expect(sessionBlockers(restored, lead)).toMatchObject([request])
    expect(place()).toMatchObject({ column: 'needs_you', reason: 'blocker' })
    for (const kind of ['question', 'approval'] as const) {
      openPending(restored, lead, { kind, providerRequestId: kind, prompt: {} })
      expect(place()?.reason).toBe(kind)
    }
    clearBlocker(restored, lead, sessionBlockers(restored, lead)[0]!.id)
    expect(runRows(restored, '/fixture', [], { runIds: [lead] })[0]!.waitingReason).toBe('approval')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('rejects inactive callers, invalid requests, ancestors, siblings and unrelated sessions', async () => {
  using db = openDb(':memory:')
  const { child, start, call, changed, agentLive } = setup(db)
  start('other')
  start('sibling', 'codex:lead')
  for (const session of ['lead', 'sibling', 'other', 'missing'])
    expect(await call({ ...request, session: 'orbit://session/codex/' + session }, child)).toMatchObject({ result: { isError: true } })
  for (const invalid of [{ session: null }, { action: ' ' }, { ticket: 2 }, { blocker: 'x'.repeat(301) }, { approve: true }])
    expect(await call({ ...request, ...invalid })).toMatchObject({ result: { isError: true } })
  agentLive.mockReturnValue(false)
  expect(await call(request)).toMatchObject({ result: { isError: true } })
  expect(changed).not.toHaveBeenCalled()
})
