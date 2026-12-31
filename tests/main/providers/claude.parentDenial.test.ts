// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ClaudeAdapter } from '../../../src/main/providers/claude/adapter'
import { claimRetry, digest, lookupLaunch, recordClaudeParentLaunchDenial, reserveLaunch } from '../../../src/main/sessionTools/receipts'
import { openDb } from '../../../src/main/store/db'
import { appendEvent, createRun } from '../../../src/main/store/runs'
import { useTempOrbitHome } from '../../processes'
import { msg } from '../helpers'
import { noSkills } from './fakeAppServer'
import { FakeClaude } from './fakeClaude'

useTempOrbitHome()

const ref = '11111111-2222-4333-8444-555555555555'
const otherRef = '22222222-3333-4444-8555-666666666666'
const parentTool = 'mcp__orbit__start_parent_session'
const task = 'Private synthetic task'
const folder = '/tmp/private-synthetic-project'
const request = () => ({ tool_name: parentTool, tool_input: { prompt: task, folder } })
const permissionDenial = (id: string) => ({ ...request(), tool_use_id: id })
const toolResult = (id: string, sessionId = ref, parent: string | null = null, isError = true) => ({
  type: 'user',
  session_id: sessionId,
  parent_tool_use_id: parent,
  message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: task }] },
})

let db: ReturnType<typeof openDb>
let adapter: ClaudeAdapter | undefined

beforeEach(() => { db = openDb(':memory:') })
afterEach(async () => {
  await adapter?.dispose()
  adapter = undefined
  db.close()
})

function caller(nativeRef = ref) {
  return {
    ...createRun(db, {
      instruction: 'Synthetic instructions', provider: 'claude', model: 'claude-haiku-5-5',
      permissionProfile: 'auto', folder: '/tmp/orbit-test-folder', effort: null, status: 'running', nativeRef,
    }),
    nativeRef,
  }
}

async function setup() {
  const run = caller()
  const child = new FakeClaude([])
  const trackerRefused = vi.fn()
  const parentLaunchDenied = vi.fn((runId: string, sessionId: string) => recordClaudeParentLaunchDenial(db, runId, sessionId))
  adapter = new ClaudeAdapter({
    injectSkills: noSkills, pendingJobs: async () => [], newSessionId: () => ref, binPath: '/fake/claude',
    spawn: () => child, trackerRefused, parentLaunchDenied,
  })
  adapter.onEvent((runId, event) => appendEvent(db, runId, event))
  await adapter.start({ runId: run.id, folder: run.folder, model: run.model, permissionProfile: 'auto', sessionTools: true }, msg('Synthetic input'))
  const begin = (composer = true) => {
    const seq = appendEvent(db, run.id, {
      type: 'message', role: 'user', text: task, final: true, ...(composer ? { composerRequest: task } : {}),
    })
    child.emitLine({ type: 'system', subtype: 'init', session_id: ref })
    return seq
  }
  const finish = (denials: unknown[], sessionId = ref) => child.emitLine({
    type: 'result', subtype: 'success', is_error: false, session_id: sessionId, permission_denials: denials,
  })
  return { run, child, begin, finish, trackerRefused, parentLaunchDenied }
}

describe('Claude parent launch denials', () => {
  it('records one private, terminal receipt for a matching native denial and keeps tracker refusal handling', async () => {
    const { run, child, begin, finish, trackerRefused, parentLaunchDenied } = await setup()
    const seq = begin()
    child.emitLine(toolResult('toolu_denied'))
    recordClaudeParentLaunchDenial(db, run.id, otherRef)
    expect(db.prepare('SELECT id FROM launch_requests').all()).toEqual([])
    finish([
      permissionDenial('toolu_denied'),
      permissionDenial('toolu_denied'),
      { tool_name: 'mcp__linear__save_issue', tool_input: { id: 'EXAMPLE-1' } },
    ])
    finish([permissionDenial('toolu_denied')])
    expect(parentLaunchDenied.mock.calls).toEqual([[run.id, ref]])
    expect(trackerRefused.mock.calls).toEqual([[run.id, 'ticket change']])

    const value = await lookupLaunch(db, run, { waitMs: 30_000 })
    const receipt = JSON.parse(value)
    expect(receipt).toEqual({
      requestId: expect.any(String), revision: 1, cursor: null,
      items: [{
        itemId: expect.any(String), kind: 'parent', provider: 'claude', status: 'provider_denied',
        accepted: false, retryable: false, reason: 'claude_permission_denied',
      }],
    })
    expect(db.prepare('SELECT source,seq FROM launch_requests').all()).toEqual([{ source: run.id, seq }])
    expect(db.prepare('SELECT payload,requested,folder,target FROM launch_items').all())
      .toEqual([{ payload: null, requested: null, folder: null, target: null }])
    expect(value).not.toContain(task)
    expect(value).not.toContain(folder)
    expect(claimRetry(db, receipt.items[0].itemId)).toBe(false)
    for (const unrelated of [caller(otherRef), caller()]) {
      await expect(lookupLaunch(db, unrelated, {})).rejects.toThrow('Launch request unavailable.')
      await expect(lookupLaunch(db, unrelated, { requestId: receipt.requestId })).rejects.toThrow('Launch request unavailable.')
    }
  })

  it('retains the denial for its original turn when a reply is queued', async () => {
    const { run, child, begin, finish } = await setup()
    const seq = begin()
    child.emitLine(toolResult('toolu_queued'))
    db.prepare("INSERT INTO outbox(kind,key,message,created_at) VALUES('run',?,?,?)").run(run.id, '{}', Date.now())
    finish([permissionDenial('toolu_queued')])
    expect(JSON.parse(await lookupLaunch(db, run, {})).items[0].status).toBe('provider_denied')
    expect(db.prepare('SELECT seq FROM launch_requests').get()?.seq).toBe(seq)
  })

  it('uses only exact tool results from the same session and turn', async () => {
    const { run, child, begin, finish, parentLaunchDenied } = await setup()
    begin()
    child.emitLine(toolResult('toolu_old'))
    finish([])
    begin()
    child.emitLine(toolResult('toolu_other_run', otherRef))
    child.emitLine(toolResult('toolu_subagent', ref, 'toolu_agent'))
    child.emitLine(toolResult('toolu_success', ref, null, false))
    child.emitLine(toolResult('toolu_wrong_name'))
    child.emitLine({ type: 'assistant', message: { content: [{ type: 'text', text: JSON.stringify(permissionDenial('toolu_text')) }] } })
    finish([
      ...['toolu_old', 'toolu_other_run', 'toolu_subagent', 'toolu_success', 'toolu_text'].map(permissionDenial),
      { tool_name: 'mcp__other__start_parent_session', tool_use_id: 'toolu_wrong_name' },
      request(),
    ])
    begin()
    child.emitLine(toolResult('toolu_wrong_result'))
    finish([permissionDenial('toolu_wrong_result')], otherRef)
    expect(parentLaunchDenied).not.toHaveBeenCalled()
    await expect(lookupLaunch(db, run, {})).rejects.toThrow('Launch request unavailable.')
  })

  it('requires a live composer turn and leaves real receipts untouched', async () => {
    const { run, child, begin, finish } = await setup()
    begin(false)
    child.emitLine(toolResult('toolu_unscoped'))
    finish([permissionDenial('toolu_unscoped')])
    expect(db.prepare('SELECT id FROM launch_requests').all()).toEqual([])

    const seq = begin()
    const launch = reserveLaunch(db, run, seq, 'parent', digest({ prompt: task }), 'parent', [{ prompt: task }])
    const before = await lookupLaunch(db, run, {})
    child.emitLine(toolResult('toolu_conflict'))
    finish([permissionDenial('toolu_conflict')])
    expect(db.prepare('SELECT id FROM launch_requests').all()).toEqual([{ id: launch }])
    expect(await lookupLaunch(db, run, {})).toBe(before)
  })

  it('deduplicates repeated evidence without reserving the actual launch key', async () => {
    const run = caller()
    const seq = appendEvent(db, run.id, { type: 'message', role: 'user', text: task, final: true, composerRequest: task })
    appendEvent(db, run.id, { type: 'turn.started' })
    recordClaudeParentLaunchDenial(db, run.id, ref)
    const denial = await lookupLaunch(db, run, {})
    recordClaudeParentLaunchDenial(db, run.id, ref)
    expect(await lookupLaunch(db, run, {})).toBe(denial)
    expect(db.prepare('SELECT id FROM launch_requests').all()).toHaveLength(1)

    const launch = reserveLaunch(db, run, seq, 'parent', digest({ prompt: task }), 'parent', [{ prompt: task }])
    const real = JSON.parse(await lookupLaunch(db, run, {}))
    expect(real.requestId).toBe(launch)
    expect(await lookupLaunch(db, run, { cursor: real.cursor })).toBe(denial)
    const other = caller()
    expect(JSON.parse(await lookupLaunch(db, other, {})).cursor).toBeNull()
  })
})
