// @vitest-environment node
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createEventBus } from '../../../packages/events'
import { openDb } from '../../../src/main/store/db'
import { claimManagedAttempt, dispatchManagedAttempt, finishManagedTurn } from '../../../src/main/store/managedAttempts'
import { appendEvent, openPending } from '../../../src/main/store/runs'
import { afterCommit, transaction } from '../../../src/main/store/sqlite'
import { workflowRuns } from '../../../src/main/store/workflowRuns'
import type { ManagedAttempt } from '../../../src/shared/managedRuns'
import type { WorkflowAgent } from '../../../src/shared/managedWorkflows'

const folder = '/synthetic/workflow'
const folderId = 'test-folder'
const createdAt = 1000
const binding = { folder, folderId, provider: 'claude', model: 'test-model' } as const
const agent = (id: string): WorkflowAgent => ({
  ...binding, id, revision: 1, name: id, token: 'token-' + id, scheduled: false, screened: false,
})
const workflow = {
  agents: ['source', 'middle', 'final'].map(agent), folderId, createdAt, subscriptions: ['source-middle', 'middle-final'],
}
const topic = 'agent.output.ready'

let db: DatabaseSync

beforeEach(() => {
  db = openDb(':memory:')
  createEventBus({ db, transaction, afterCommit, wake: () => {} })
  const insert = db.prepare("INSERT INTO managed_runs (agent_id, binding) VALUES (?, '{}')")
  for (const id of ['source', 'middle', 'final', 'other']) insert.run(id)
})
afterEach(() => db.close())

function attempt(id: string, agentId: string, options: {
  at?: number
  folder?: string
  folderId?: string
  trigger?: ManagedAttempt['trigger']
  outcome?: ManagedAttempt['outcome']
} = {}) {
  const { at = createdAt + 1, outcome = 'completed', trigger = agentId === 'source' ? 'manual' : 'event', ...scope } = options
  claimManagedAttempt(db, agentId, { ...binding, ...scope }, { id, at, trigger })
  db.prepare('UPDATE managed_attempts SET outcome = ? WHERE id = ?').run(outcome, id)
}

function receipt(report: string, source: string, sub: string, target: string, receiver: string | null, options: {
  scope?: string
  topic?: string
  state?: 'pending' | 'claimed' | 'failed'
} = {}) {
  const { scope = folderId, topic: eventTopic = topic, state = receiver ? 'claimed' : 'pending' } = options
  db.prepare("INSERT OR IGNORE INTO local_events (id, source, scope, topic, resultRef) VALUES (?, ?, ?, ?, '{}')")
    .run(report, source, scope, eventTopic)
  db.prepare('INSERT INTO local_event_deliveries (event, sub, target, state, attempt, due) VALUES (?, ?, ?, ?, ?, ?)')
    .run(report, sub, target, state, receiver, createdAt + 3)
}

function startTurn(attemptId: string, runId = 'run-' + attemptId) {
  db.prepare("INSERT OR IGNORE INTO runs (id, instruction, folder, provider, native_ref, status) VALUES (?, 'Test', ?, 'claude', ?, 'idle')")
    .run(runId, folder, runId)
  const seq = appendEvent(db, runId, { type: 'message', role: 'user', final: true, text: 'Test prompt', requiresFreshInputs: true })
  dispatchManagedAttempt(db, attemptId, runId, seq, seq, 'test-token')
  db.prepare('UPDATE managed_attempts SET message_seq = NULL WHERE id = ?').run(attemptId)
  return runId
}

function answer(runId: string, text = 'Synthetic report') {
  appendEvent(db, runId, { type: 'message', role: 'assistant', final: true, text })
}
const end = (runId: string) => appendEvent(db, runId, { type: 'turn.completed' })
const stepIds = (run: ReturnType<typeof workflowRuns>[number]) => run.steps.map(step => step.id)
const oneAgent = { ...workflow, agents: workflow.agents.slice(0, 1), subscriptions: [] }

it('follows only ordered claimed receipts across overlapping attempts and exposes only managed steps', () => {
  attempt('before', 'source', { at: createdAt - 1 })
  attempt('same-instant', 'source', { at: createdAt })
  attempt('moved', 'source', { folder: '/synthetic/other' })
  attempt('replaced', 'source', { folderId: 'different-folder-id' })
  attempt('scheduled', 'source', { at: createdAt + 10, trigger: 'scheduled' })
  attempt('event-root', 'source', { at: createdAt + 9, trigger: 'event' })
  attempt('manual', 'source', { at: createdAt + 3 })
  attempt('nearby', 'middle', { at: createdAt + 4 })
  attempt('received-middle', 'middle')
  attempt('received-final', 'final')
  const finalRun = startTurn('received-final')
  answer(finalRun)
  end(finalRun)
  receipt('manual', 'source', 'other-sub', 'middle', 'nearby')
  receipt('manual', 'source', 'source-middle', 'middle', 'received-middle')
  receipt('received-middle', 'middle', 'middle-final', 'final', 'received-final')

  const runs = workflowRuns(db, workflow)
  expect(runs.map(run => [run.id, run.state, stepIds(run)])).toEqual([
    ['scheduled', 'incomplete', ['scheduled']],
    ['event-root', 'incomplete', ['event-root']],
    ['manual', 'review', ['manual', 'received-middle', 'received-final']],
  ])
  expect(runs[2]).toEqual({
    id: 'manual', at: createdAt + 3, state: 'review',
    steps: [
      { id: 'manual', at: createdAt + 3, trigger: 'manual', outcome: 'completed', runId: null, sessionLink: null },
      { id: 'received-middle', at: createdAt + 1, trigger: 'event', outcome: 'completed', runId: null, sessionLink: null },
      { id: 'received-final', at: createdAt + 1, trigger: 'event', outcome: 'completed',
        runId: finalRun, sessionLink: 'orbit://session/claude/' + finalRun },
    ],
  })
  expect(workflowRuns(db, { ...workflow, subscriptions: [...workflow.subscriptions].reverse() }).map(stepIds))
    .toEqual([['scheduled'], ['event-root'], ['manual']])
})

it.each([
  'wrong-source', 'wrong-event-scope', 'wrong-topic', 'wrong-subscription', 'wrong-target', 'wrong-agent',
  'wrong-folder', 'wrong-folder-id', 'earlier-attempt', 'manual-attempt', 'missing-attempt', 'pending', 'failed',
] as const)('stops at a %s handoff', scenario => {
  attempt('root', 'source')
  if (scenario !== 'missing-attempt') {
    attempt('receiver', scenario === 'wrong-agent' ? 'other' : 'middle', {
      ...(scenario === 'wrong-folder' && { folder: '/synthetic/other' }),
      ...(scenario === 'wrong-folder-id' && { folderId: 'different-folder-id' }),
      ...(scenario === 'earlier-attempt' && { at: createdAt }),
      ...(scenario === 'manual-attempt' && { trigger: 'manual' }),
    })
  }
  receipt('root', scenario === 'wrong-source' ? 'other' : 'source',
    scenario === 'wrong-subscription' ? 'other-sub' : 'source-middle',
    scenario === 'wrong-target' ? 'other' : 'middle',
    scenario === 'pending' || scenario === 'failed' ? null : 'receiver', {
      ...(scenario === 'wrong-event-scope' && { scope: 'different-folder-id' }),
      ...(scenario === 'wrong-topic' && { topic: 'agent.run.failed' }),
      ...(scenario === 'failed' && { state: 'failed' }),
    })
  const [run] = workflowRuns(db, workflow)
  expect(stepIds(run)).toEqual(['root'])
  expect(run.state).toBe(scenario === 'pending' ? 'waiting' : scenario === 'failed' ? 'failed' : 'incomplete')
})

it('keeps a claimed downstream preflight failure even if there was no session or dispatch', () => {
  attempt('root', 'source')
  attempt('failed', 'middle', { outcome: 'failed' })
  receipt('root', 'source', 'source-middle', 'middle', 'failed')
  expect(workflowRuns(db, workflow)).toMatchObject([{ state: 'failed', steps: [{ id: 'root' }, { id: 'failed', runId: null }] }])
})

it('withholds review when two roots claim the same downstream attempt', () => {
  attempt('first-root', 'source')
  attempt('second-root', 'source')
  attempt('receiver', 'middle')
  attempt('last', 'final')
  const run = startTurn('last')
  answer(run)
  end(run)
  receipt('first-root', 'source', 'source-middle', 'middle', 'receiver')
  receipt('second-root', 'source', 'source-middle', 'middle', 'receiver')
  receipt('receiver', 'middle', 'middle-final', 'final', 'last')
  expect(workflowRuns(db, workflow).map(({ state }) => state)).toEqual(['incomplete', 'incomplete'])
})

it.each([
  'no-answer', 'blank', 'historical', 'after-end', 'before-dispatch', 'later-turn', 'no-end', 'recovered',
  'unconfirmed-end', 'uncertain-delivery', 'interrupted-end', 'failed-end', 'ambiguous-end',
  'ambiguous-start', 'mismatched-turn', 'unsettled', 'moved-session',
] as const)('withholds review for %s evidence', scenario => {
  attempt('root', 'source')
  if (scenario === 'before-dispatch') {
    startTurn('root')
    answer('run-root')
    end('run-root')
  }
  const run = startTurn('root')
  if (scenario === 'mismatched-turn' || scenario === 'ambiguous-start') {
    appendEvent(db, run, { type: 'turn.started', turnId: 'original' })
    if (scenario === 'ambiguous-start') appendEvent(db, run, { type: 'turn.started', turnId: 'two' })
  }
  if (scenario === 'historical' || scenario === 'recovered') {
    appendEvent(db, run, {
      type: 'message', role: 'assistant', final: true, text: 'Old answer',
      ...(scenario === 'historical' ? { historical: true } : { recovered: true }),
    })
  } else if (scenario === 'after-end') {
    end(run)
    answer(run)
  } else if (scenario !== 'no-answer' && scenario !== 'before-dispatch' && scenario !== 'later-turn') {
    answer(run, scenario === 'blank' ? '\t \n\u00a0' : 'Synthetic report')
  }
  if (scenario === 'later-turn') {
    appendEvent(db, run, { type: 'message', role: 'user', final: true, text: 'Unrelated prompt' })
    answer(run)
  }
  if (scenario === 'unconfirmed-end') appendEvent(db, run, { type: 'turn.completed', ...{ unconfirmed: true } })
  else if (scenario === 'interrupted-end') appendEvent(db, run, { type: 'turn.completed', interrupted: true })
  else if (scenario === 'mismatched-turn') appendEvent(db, run, { type: 'turn.completed', turnId: 'different' })
  else if (scenario === 'failed-end') appendEvent(db, run, { type: 'run.failed', message: 'Synthetic failure' })
  else if (scenario !== 'no-end' && scenario !== 'after-end') end(run)
  if (scenario === 'ambiguous-end') end(run)
  if (scenario === 'uncertain-delivery') appendEvent(db, run, { type: 'delivery.uncertain', text: 'Unconfirmed synthetic prompt' })
  if (scenario === 'unsettled') db.exec('UPDATE managed_attempts SET message_seq = 1')
  if (scenario === 'moved-session') db.exec("UPDATE runs SET folder = '/synthetic/moved-session'")

  expect(workflowRuns(db, oneAgent)).toMatchObject([{ state: 'incomplete' }])
})

it('can verify a completed workflow during the managed settlement callback', () => {
  attempt('root', 'source', { outcome: 'handed_off' })
  const run = startTurn('root')
  db.prepare('UPDATE managed_attempts SET message_seq = after_seq WHERE id = ?').run('root')
  appendEvent(db, run, { type: 'turn.started', turnId: 'turn' })
  answer(run)
  expect(workflowRuns(db, oneAgent)).toMatchObject([{ state: 'running' }])

  const settled = vi.fn(() => {
    expect(workflowRuns(db, oneAgent)).toMatchObject([{ state: 'review' }])
  })
  transaction(db, () => {
    appendEvent(db, run, { type: 'turn.completed', turnId: 'turn' })
    finishManagedTurn(db, run, 'completed', settled, { turnId: 'turn' })
  })
  expect(settled).toHaveBeenCalledOnce()
})

it('preserves the confirmed answer in its own prompt window when the session is reused', () => {
  attempt('earlier', 'source', { at: createdAt + 2 })
  const run = startTurn('earlier')
  appendEvent(db, run, { type: 'turn.started', turnId: 'earlier-turn' })
  appendEvent(db, run, { type: 'message', role: 'user', final: true, steer: true, text: 'Clarification' })
  answer(run)
  appendEvent(db, run, { type: 'turn.completed', turnId: 'earlier-turn' })
  attempt('later', 'source', { at: createdAt + 3 })
  startTurn('later', run)
  end(run)

  expect(workflowRuns(db, oneAgent).map(({ id, state }) => [id, state])).toEqual([
    ['later', 'incomplete'], ['earlier', 'review'],
  ])
})

it.each(['request', 'outbox', 'blocker', 'text'] as const)('waits while the final session has an open %s', kind => {
  attempt('root', 'source')
  const run = startTurn('root')
  answer(run)
  end(run)
  if (kind === 'request') openPending(db, run, { kind: 'approval', prompt: {}, providerRequestId: 'approval' })
  if (kind === 'outbox') db.prepare("INSERT INTO outbox (kind, key, message, created_at) VALUES ('run', ?, '{}', ?)").run(run, createdAt)
  if (kind === 'blocker') db.prepare("INSERT INTO session_blockers (id, run_id, blocker, action, ticket) VALUES ('blocker', ?, 'Test', 'Test', '')").run(run)
  if (kind === 'text') db.prepare('UPDATE runs SET waits_on_you_at = ? WHERE id = ?').run(createdAt, run)
  expect(workflowRuns(db, oneAgent)).toMatchObject([{ state: 'waiting' }])
})

it.each([
  ['quiet', 'incomplete'], ['filtered', 'incomplete'], ['starting', 'running'],
  ['handed_off', 'running'], ['failed', 'failed'], ['interrupted', 'failed'],
] as const)('keeps a %s root %s', (outcome, state) => {
  attempt('root', 'source', { outcome })
  const run = startTurn('root')
  answer(run)
  end(run)
  expect(workflowRuns(db, oneAgent)).toMatchObject([{ state }])
})

it('reads ten recent roots through indexed receipts and batches final evidence once', () => {
  for (let i = 1; i <= 16; i++) {
    attempt('root-' + i, 'source', { at: createdAt + i })
    attempt('middle-' + i, 'middle')
    attempt('final-' + i, 'final')
    receipt('root-' + i, 'source', 'source-middle', 'middle', 'middle-' + i)
    receipt('middle-' + i, 'middle', 'middle-final', 'final', 'final-' + i)
    const run = startTurn('final-' + i)
    answer(run)
    end(run)
  }
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 1500)
    INSERT INTO managed_attempts (id, agent_id, folder, folder_id, at, trigger, outcome)
    SELECT 'unrelated-' || i, 'other', '/synthetic/other', 'other-folder', 1100, 'event', 'completed' FROM n`)
  const prepare = db.prepare.bind(db)
  const pointReads = vi.fn()
  const reads: { args: Parameters<ReturnType<typeof prepare>['all']>; sql: string; rows: number }[] = []
  const spy = vi.spyOn(db, 'prepare').mockImplementation(sql => {
    const statement = prepare(sql)
    const get = statement.get.bind(statement)
    vi.spyOn(statement, 'get').mockImplementation((...args) => {
      pointReads()
      return get(...args)
    })
    const all = statement.all.bind(statement)
    vi.spyOn(statement, 'all').mockImplementation((...args) => {
      const rows = all(...args)
      reads.push({ args, sql, rows: rows.length })
      return rows
    })
    return statement
  })

  const runs = workflowRuns(db, workflow)
  expect(runs.map(({ id, state }) => [id, state]))
    .toEqual(Array.from({ length: 10 }, (_, i) => ['root-' + (16 - i), 'review']))
  expect(reads.map(read => read.rows)).toEqual([30, 10])
  expect(workflowRuns(db, workflow)).toEqual(runs)
  expect(reads.map(read => read.rows)).toEqual([30, 10, 30, 10])
  expect(pointReads).not.toHaveBeenCalled()
  spy.mockRestore()

  const plan = (i: number) => prepare('EXPLAIN QUERY PLAN ' + reads[i]!.sql).all(...reads[i]!.args).map(row => row.detail).join('\n')
  expect(plan(0)).toMatch(/SEARCH managed_attempts USING INDEX idx_managed_attempts_agent/)
  expect(plan(0)).toMatch(/SEARCH e USING INDEX sqlite_autoindex_local_events_1 \(id=\?\)/)
  expect(plan(0)).toMatch(/SEARCH d USING INDEX sqlite_autoindex_local_event_deliveries_1 \(event=\? AND sub=\?\)/)
  expect(plan(1)).toMatch(/SEARCH events USING INDEX idx_events_user/)
  expect(plan(1)).toMatch(/SEARCH events USING (?:COVERING )?INDEX idx_events_run_type/)
  expect(plan(1)).not.toMatch(/SCAN events/)
})
