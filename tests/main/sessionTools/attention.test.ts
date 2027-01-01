import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { trackOrbitSession } from '../../../src/main/store/external'
import { respondToBlocker } from '../../../src/main/blockerResponse'
import { type DeliveryGuard, WriterHeldError } from '../../../src/main/providers/types'
import { parseReadArgs, readSessionText } from '../../../src/main/sessionTools/read'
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
    saveAgent: unexpected, listDrafts: unexpected, conversation: { call: unexpected }, confirmProjectApproval: unexpected, attentionChanged: changed,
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

function delivery(db: ReturnType<typeof openDb>) {
  const send = vi.fn(async (id: string, _message: { text: string }, guard: DeliveryGuard) => {
    guard(true)
    guard.onDispatch!(id, 42)
  })
  const deps = { db, supervisor: { continueRun: send } } as unknown as SessionsDeps
  const history = async (runId: string) => JSON.parse(await readSessionText(deps, {
    runId, sessions: new Set(['codex:child']), folders: [], homes: [],
  }, parseReadArgs({ session: 'orbit://session/codex/child', part: 'blockers' }))).records
  return { deps, send, history }
}

const childRequest = { ...request, session: 'orbit://session/codex/child' }
const reply = { kind: 'reply', text: 'yes' } as const

it('dispatches one targeted reply across competing responses and exposes outcomes only to owner and requester', async () => {
  using db = openDb(':memory:')
  const { lead, child, call } = setup(db)
  const { deps, send, history } = delivery(db)
  await call(childRequest)
  await call({ ...request, action: 'Choose team' }, child)
  const [first, second] = sessionBlockers(db, child)
  expect(await history(lead)).toMatchObject([{ outcome: 'raised', ...request }])
  expect(await history(child)).toHaveLength(2)
  expect(await history('sibling')).toEqual([])
  expect((await respondToBlocker(deps, child, first!.id, 'child', reply, vi.fn())).sent).toBe(false)
  setRunStatus(db, child, 'idle')
  expect((await respondToBlocker(deps, child, first!.id, 'stale', reply, vi.fn())).sent).toBe(false)
  expect(send).not.toHaveBeenCalled()
  const changed = vi.fn()
  const firstSend = respondToBlocker(deps, child, first!.id, 'child', reply, changed)
  expect(() => clearBlocker(db, child, first!.id)).toThrow(/sending/)
  const another = respondToBlocker(deps, child, first!.id, 'child', { kind: 'resolve' }, changed)
  expect(await firstSend).toEqual({ sent: true })
  expect((await another).sent).toBe(false)
  expect(changed).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenCalledTimes(1)
  const [id, message] = send.mock.calls[0]!
  expect(id).toBe(child)
  expect(message.text).toContain(request.ticket)
  expect(message.text).toContain(request.action)
  expect(message.text).toContain('My reply:\nyes')
  expect(message).not.toHaveProperty('composerRequest')
  expect(sessionBlockers(db, child)).toEqual([second])
  expect(await history(lead)).toMatchObject([{ outcome: 'answered' }])
  expect((await respondToBlocker(deps, child, first!.id, 'child', reply, vi.fn())).sent).toBe(false)
  expect(send).toHaveBeenCalledTimes(1)
  expect(await respondToBlocker(deps, child, second!.id, 'child', { kind: 'resolve' }, vi.fn())).toEqual({ sent: true })
  expect(send.mock.calls[1]![1].text).toContain('Verify it')
  expect(await history(child)).toContainEqual(expect.objectContaining({ outcome: 'resolved' }))
  expect(sessionBlockers(db, child)).toEqual([])
})

it('retains a failed response, permits a safe retry and refuses replay after uncertain dispatch and restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blocker-response-'))
  try {
    const path = join(dir, 'orbit.db')
    const db = openDb(path)
    const { child, call } = setup(db)
    const { deps, send } = delivery(db)
    await call(childRequest)
    setRunStatus(db, child, 'idle')
    const id = sessionBlockers(db, child)[0]!.id
    send.mockRejectedValueOnce(new Error('Sign in first'))
    expect(await respondToBlocker(deps, child, id, 'child', reply, vi.fn())).toEqual({ sent: false, error: 'Sign in first' })
    send.mockImplementationOnce(async (target, _, guard) => {
      guard.onDispatch!(target, 42)
      throw new Error('Connection lost')
    })
    expect((await respondToBlocker(deps, child, id, 'child', reply, vi.fn())).sent).toBe(false)
    db.close()
    using restored = openDb(path)
    const next = delivery(restored)
    expect(sessionBlockers(restored, child)).toMatchObject([{ id, delivery: 'uncertain' }])
    expect((await respondToBlocker(next.deps, child, id, 'child', reply, vi.fn())).sent).toBe(false)
    expect(next.send).not.toHaveBeenCalled()
    expect(clearBlocker(restored, child, id)).toBe(true)
    expect(await next.history(child)).toMatchObject([{ outcome: 'dismissed' }])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('keeps pre-upgrade requests usable without interpreting yes as approval', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blocker-upgrade-'))
  try {
    const path = join(dir, 'orbit.db')
    const old = openDb(path)
    const { child } = setup(old)
    old.exec('DROP TABLE blocker_records')
    old.prepare("INSERT INTO session_blockers VALUES ('old', ?, 'Review', 'Decide', '')").run(child)
    old.close()
    using db = openDb(path)
    const { deps, send, history } = delivery(db)
    expect(await history(child)).toMatchObject([{ id: 'old', outcome: 'raised' }])
    expect(() => parseReadArgs({ query: 'all', part: 'blockers' })).toThrow(/session link/)
    setRunStatus(db, child, 'idle')
    openPending(db, child, { kind: 'approval', providerRequestId: 'approval', prompt: {} })
    expect((await respondToBlocker(deps, child, 'old', 'child', reply, vi.fn())).sent).toBe(false)
    expect(send).not.toHaveBeenCalled()
    expect(sessionBlockers(db, child)).toHaveLength(1)
    expect(clearBlocker(db, child, 'old')).toBe(true)
    expect(db.prepare("SELECT requester_id, outcome FROM blocker_records WHERE id = 'old'").get())
      .toEqual({ requester_id: null, outcome: 'dismissed' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('reads a filed Claude session through its backing run and checks live hook approvals', async () => {
  using db = openDb(':memory:')
  const { child, call } = setup(db)
  db.prepare("UPDATE runs SET provider = 'claude' WHERE id = ?").run(child)
  trackOrbitSession(db, child)
  await call(request, child)
  const { deps, send } = delivery(db)
  const history = await readSessionText(deps, { runId: child, folders: [], homes: [], sessions: new Set() },
    parseReadArgs({ session: 'orbit://session/claude/child', part: 'blockers' }))
  expect(JSON.parse(history).records).toMatchObject([{ outcome: 'raised', ...request }])
  setRunStatus(db, child, 'idle')
  deps.approvals = { forSession: () => [{} as never] }
  const id = sessionBlockers(db, child)[0]!.id
  expect((await respondToBlocker(deps, child, id, 'child', reply, vi.fn())).sent).toBe(false)
  expect(send).not.toHaveBeenCalled()
})

it('permits a fresh attempt after the Codex writer explicitly refused the dispatched prompt', async () => {
  using db = openDb(':memory:')
  const { child, call } = setup(db)
  await call(childRequest)
  const { deps, send } = delivery(db)
  setRunStatus(db, child, 'idle')
  const id = sessionBlockers(db, child)[0]!.id
  send.mockImplementationOnce(async (target, _, guard) => {
    guard.onDispatch!(target, 42)
    throw new WriterHeldError('Held')
  })
  expect((await respondToBlocker(deps, child, id, 'child', reply, vi.fn())).sent).toBe(false)
  expect(sessionBlockers(db, child)).toEqual([{ ...request, id }])
  expect((await respondToBlocker(deps, child, id, 'child', reply, vi.fn())).sent).toBe(true)
  expect(send).toHaveBeenCalledTimes(2)
})
