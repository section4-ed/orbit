// @vitest-environment node
import { StatementSync, type DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_RETENTION } from '../../../packages/events'
import { eventBus } from '../../../src/main/automation/dispatch'
import { ManagedWorkflows } from '../../../src/main/managedWorkflows'
import { migrate, openDb } from '../../../src/main/store/db'
import { claimManagedAttempt, dispatchManagedAttempt, finishManagedTurn } from '../../../src/main/store/managedAttempts'
import { appendEvent, openPending } from '../../../src/main/store/runs'
import { transaction } from '../../../src/main/store/sqlite'
import { policyRuns, recordStep } from '../../../src/main/store/workflowPolicy'
import type { ManagedAttempt } from '../../../src/shared/managedRuns'
import type { WorkflowAgent } from '../../../src/shared/managedWorkflows'

const folder = '/synthetic/workflow'
const folderId = 'test-folder'
const createdAt = 1000
const binding = { folder, folderId, provider: 'claude', model: 'test-model' } as const
const agent = (id: string): WorkflowAgent => ({
  ...binding, id, revision: 1, name: id, token: 'token-' + id, scheduled: false, screened: false,
})
const topic = 'agent.output.ready'

let db: DatabaseSync
let api: ManagedWorkflows
let preparing: Map<string, string>
let members: string[]
let workflow: string
let unapproved: Set<string>
let resolved: string[]

beforeEach(() => {
  db = openDb(':memory:')
  const bus = eventBus(db)
  const insert = db.prepare("INSERT INTO managed_runs (agent_id, binding) VALUES (?, '{}')")
  for (const id of ['source', 'middle', 'final', 'other']) insert.run(id)
  preparing = new Map()
  unapproved = new Set()
  resolved = []
  api = new ManagedWorkflows(db, () => createdAt, {
    preparing,
    agent: id => {
      resolved.push(id)
      return unapproved.has(id) ? { unavailable: 'not approved' } : { agent: agent(id), folderId }
    },
    connect: (source, receiver) => bus.subscribe({
      id: source.id + '-' + receiver.id, scope: folderId, source: source.id, topic, target: receiver.id,
    }),
    disconnect: id => bus.unsubscribe(id),
    run: async () => {},
    changed: () => {},
  })
})
afterEach(() => db.close())

function save(ids = ['source', 'middle', 'final'], name = 'Synthetic chain', policy?: Parameters<ManagedWorkflows['save']>[0]['policy']) {
  api.save({ name, policy, agents: ids.map(id => ({ id, revision: 1, token: 'token-' + id })) })
  members = ids
  workflow = api.list().workflows.find(item => item.name === name)!.id
  return workflow
}

function attempt(id: string, agentId: string, options: {
  at?: number
  trigger?: ManagedAttempt['trigger']
  outcome?: ManagedAttempt['outcome']
} = {}) {
  const { at = createdAt + 1, outcome = 'completed', trigger = 'manual' } = options
  claimManagedAttempt(db, agentId, binding, { id, at, trigger })
  db.prepare('UPDATE managed_attempts SET outcome = ? WHERE id = ?').run(outcome, id)
  return { at, trigger }
}

// The attempt and its step are written together, as a claim does.
function step(root: string, position: number, id = root, options: Parameters<typeof attempt>[2] = {}) {
  const { at, trigger } = attempt(id, members[position]!, { trigger: position ? 'event' : 'manual', ...options })
  recordStep(db, { id: workflow, root, position }, id, at, trigger)
}

function receipt(report: string, sub: string, target: string, state: 'pending' | 'claimed' | 'failed') {
  db.prepare("INSERT OR IGNORE INTO local_events (id, source, scope, topic, resultRef) VALUES (?, 'source', ?, ?, '{}')")
    .run(report, folderId, topic)
  db.prepare('INSERT INTO local_event_deliveries (event, sub, target, state, due) VALUES (?, ?, ?, ?, ?)')
    .run(report, sub, target, state, createdAt + 3)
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

// A first step that finished in its own session.
function start(root: string, at = createdAt + 1) {
  step(root, 0, root, { at })
  const run = startTurn(root)
  answer(run)
  end(run)
}

const runs = () => api.list().workflows.find(item => item.id === workflow)!.runs
const reviews = () => db.prepare('SELECT root FROM workflow_reviews').all().map(row => row.root)
const edges = () => db.prepare('SELECT sub, workflow_id AS id, source, target FROM workflow_edges ORDER BY workflow_id, source').all()
// A workflow row as saved before every workflow owned its connections.
const savedEarlier = (id: string, name: string, definition: object) => db.prepare(
  "INSERT INTO managed_workflows (id, name, reviewer, definition) VALUES (?, ?, 'final', ?)").run(id, name, JSON.stringify(definition))
// The reviewer's settled turn asks for a decision only with complete, verified evidence.
function settle(id: string, runId: string) {
  api.complete(api.reviewers(members.at(-1)!), id, runId, 'Synthetic brief')
  return api.pending(runId)
}

it('lists each recorded start with its steps in order and leaves other attempts of the same agents out', () => {
  save()
  attempt('before', 'source', { at: createdAt })
  step('first', 0, 'first', { at: createdAt + 3 })
  attempt('nearby', 'middle', { at: createdAt + 4 })
  step('first', 2, 'first-final')
  step('first', 1, 'first-middle')
  const finalRun = startTurn('first-final')
  answer(finalRun)
  end(finalRun)
  step('second', 0, 'second', { at: createdAt + 10, trigger: 'scheduled' })
  attempt('stray-final', 'final', { trigger: 'event' })

  expect(runs()).toEqual([
    { id: 'second', at: createdAt + 10, state: 'incomplete', steps: [
      { id: 'second', position: 0, at: createdAt + 10, trigger: 'scheduled', outcome: 'completed', runId: null },
    ] },
    { id: 'first', at: createdAt + 3, state: 'incomplete', steps: [
      { id: 'first', position: 0, at: createdAt + 3, trigger: 'manual', outcome: 'completed', runId: null },
      { id: 'first-middle', position: 1, at: createdAt + 1, trigger: 'event', outcome: 'completed', runId: null },
      { id: 'first-final', position: 2, at: createdAt + 1, trigger: 'event', outcome: 'completed', runId: finalRun },
    ] },
  ])
  expect(reviews()).toEqual([])
})

it.each([
  ['pending', 'source-middle', 'waiting'], ['failed', 'source-middle', 'failed'],
  ['claimed', 'source-middle', 'incomplete'], ['pending', 'other-sub', 'incomplete'],
] as const)('shows a %s report on %s as %s', (delivery, sub, state) => {
  save()
  step('root', 0)
  receipt('root', sub, 'middle', delivery)
  expect(runs()).toMatchObject([{ state, steps: [{ id: 'root' }] }])
})

it('keeps a claimed downstream preflight failure even if there was no session or dispatch', () => {
  save()
  step('root', 0)
  step('root', 1, 'failed', { outcome: 'failed' })
  expect(runs()).toMatchObject([{ state: 'failed', steps: [{ id: 'root' }, { id: 'failed', runId: null }] }])
})

it('asks for one decision when the last step settles with a confirmed answer', () => {
  save(['source', 'final'])
  start('root')
  step('root', 1, 'last')
  const run = startTurn('last')
  answer(run)
  expect(settle('last', run)).toEqual([])
  end(run)
  expect(runs()).toMatchObject([{ state: 'incomplete' }])

  const pending = settle('last', run)
  expect(pending).toMatchObject([{ id: workflow, runs: [{
    id: 'root', state: 'review', brief: 'Synthetic brief',
    steps: [{ id: 'root', runId: 'run-root', outcome: 'completed' }, { id: 'last', runId: run, outcome: 'completed' }],
  }] }])
  expect(settle('last', run)).toEqual(pending)
  expect(reviews()).toEqual(['root'])
  expect(runs()).toMatchObject([{ id: 'root', state: 'review' }])
})

it.each([
  'no-answer', 'blank', 'historical', 'after-end', 'before-dispatch', 'later-turn', 'no-end', 'recovered',
  'unconfirmed-end', 'uncertain-delivery', 'interrupted-end', 'failed-end', 'ambiguous-end',
  'ambiguous-start', 'mismatched-turn', 'unsettled',
] as const)('withholds review for %s evidence', scenario => {
  save(['source', 'final'])
  start('root')
  step('root', 1, 'last')
  if (scenario === 'before-dispatch') {
    startTurn('last')
    answer('run-last')
    end('run-last')
  }
  const run = startTurn('last')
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
  if (scenario === 'unsettled') db.prepare("UPDATE managed_attempts SET message_seq = 1 WHERE id = 'last'").run()

  expect(settle('last', run)).toEqual([])
  expect(reviews()).toEqual([])
  expect(runs()).toMatchObject([{ id: 'root', steps: [{ id: 'root' }, { id: 'last' }] }])
  expect(runs()[0]!.state).not.toBe('review')
})

const incompleteTraces = [
  'missing-step', 'unfinished-step', 'sessionless-step', 'manual-last-step', 'another-session', 'revoked-connection',
  'unapproved-agent',
] as const

function settleThreeSteps(scenario?: typeof incompleteTraces[number] | 'revised-agent') {
  save()
  if (scenario === 'sessionless-step') step('root', 0)
  else start('root')
  if (scenario !== 'missing-step') {
    step('root', 1, 'middle', { outcome: scenario === 'unfinished-step' ? 'handed_off' : 'completed' })
    startTurn('middle')
  }
  step('root', 2, 'last', { trigger: scenario === 'manual-last-step' ? 'manual' : 'event' })
  const run = startTurn('last')
  answer(run)
  end(run)
  if (scenario === 'revoked-connection') eventBus(db).unsubscribe('source-middle')
  if (scenario === 'unapproved-agent') unapproved.add('middle')
  // The workflow was saved with an earlier revision and model of this agent than the one approved now.
  if (scenario === 'revised-agent') db.prepare(`UPDATE managed_workflows
    SET definition = json_set(definition, '$.agents[1].revision', 0, '$.agents[1].model', 'earlier-model')`).run()
  settle('last', scenario === 'another-session' ? 'run-root' : run)
  return api.pending(run)
}

it('asks for a decision once every step of the start finished in a session', () => {
  expect(settleThreeSteps()).toMatchObject([{ runs: [{ id: 'root', state: 'review', steps: [
    { id: 'root', position: 0 }, { id: 'middle', position: 1 }, { id: 'last', position: 2 },
  ] }] }])
  expect(reviews()).toEqual(['root'])
})

it.each(incompleteTraces)('withholds review for a %s', scenario => {
  expect(settleThreeSteps(scenario)).toEqual([])
  expect(reviews()).toEqual([])
})

it('asks for a decision after an agent was revised since the workflow was saved, and lists the agent as approved now', () => {
  expect(settleThreeSteps('revised-agent')).toMatchObject([{ ready: true, agents: [{ id: 'source' }, agent('middle'), { id: 'final' }],
    runs: [{ id: 'root', state: 'review' }] }])
  expect(reviews()).toEqual(['root'])
})

it('says which agent or connection stops a workflow and nothing once it is back', () => {
  save()
  const listed = () => api.list().workflows.map(({ ready, reason }) => ({ ready, reason }))
  unapproved.add('middle')
  expect(listed()).toEqual([{ ready: false, reason: 'middle is not approved.' }])
  expect(() => api.run(workflow)).toThrow('middle is not approved.')
  unapproved.clear()
  expect(listed()).toEqual([{ ready: true, reason: undefined }])
  eventBus(db).unsubscribe('middle-final')
  expect(listed()).toEqual([{ ready: false, reason: 'The connection from middle to final is missing.' }])
})

it('stops a run at the first agent that cannot take part and still lists every agent as it is now', () => {
  save()
  unapproved.add('source').add('final')
  resolved = []
  expect(() => api.run(workflow)).toThrow('source is not approved.')
  expect(resolved).toEqual(['source'])
  expect(api.list().workflows).toMatchObject([{ ready: false, reason: 'source is not approved.', agents: members.map(id => ({ id })) }])
})

it('reads the workflows of a reviewer and of a project through indexes that leave archived ones out', () => {
  db.prepare("INSERT INTO native_projects (id, name) VALUES ('project', 'Synthetic project')").run()
  const saveIn = (name: string, ids: string[]) => {
    api.save({ name, projectId: 'project', agents: ids.map(id => ({ id, revision: 1, token: 'token-' + id })) })
    return api.list().workflows.find(item => item.name === name)!.id
  }
  const removed = saveIn('Removed chain', ['source', 'final'])
  const kept = saveIn('Kept chain', ['middle', 'final'])
  api.remove(removed)
  const spy = spyReads()

  expect(api.reviewers('final').map(d => d.id)).toEqual([kept])
  expect(api.project('project').map(item => item.id)).toEqual([kept])
  // The reads of saved workflows. A run listing also names the table, in a lookup of one reviewer by id.
  const saved = spy.reads().filter(read => /SELECT definition FROM managed_workflows/.test(read.sql))
  spy.restore()

  expect(saved.map(read => read.rows)).toEqual([1, 1])
  expect(plan(saved[0]!)).toMatch(/SEARCH managed_workflows USING INDEX idx_workflows_live_reviewer \(reviewer=\?\)/)
  expect(plan(saved[1]!)).toMatch(/SEARCH managed_workflows USING INDEX idx_workflows_live_project \(project_id=\?\)/)
})

it('can verify a completed workflow during the managed settlement callback', () => {
  save(['source', 'final'])
  start('root')
  step('root', 1, 'last', { outcome: 'handed_off' })
  const run = startTurn('last')
  db.prepare('UPDATE managed_attempts SET message_seq = after_seq WHERE id = ?').run('last')
  appendEvent(db, run, { type: 'turn.started', turnId: 'turn' })
  answer(run)
  expect(runs()).toMatchObject([{ state: 'running' }])

  const settled = vi.fn((_agent: string, runId: string, turn: { id: string }) => {
    expect(settle(turn.id, runId)).toMatchObject([{ runs: [{ id: 'root', state: 'review' }] }])
  })
  transaction(db, () => {
    appendEvent(db, run, { type: 'turn.completed', turnId: 'turn' })
    finishManagedTurn(db, run, 'completed', settled, { turnId: 'turn' })
  })
  expect(settled).toHaveBeenCalledOnce()
  expect(reviews()).toEqual(['root'])
})

it('preserves the confirmed answer in its own prompt window when the session is reused', () => {
  save(['source', 'final'])
  start('earlier', createdAt + 2)
  step('earlier', 1, 'earlier-last')
  const run = startTurn('earlier-last', 'review-session')
  appendEvent(db, run, { type: 'turn.started', turnId: 'earlier-turn' })
  appendEvent(db, run, { type: 'message', role: 'user', final: true, steer: true, text: 'Clarification' })
  answer(run)
  appendEvent(db, run, { type: 'turn.completed', turnId: 'earlier-turn' })
  start('later', createdAt + 3)
  step('later', 1, 'later-last')
  startTurn('later-last', run)
  end(run)

  expect(settle('later-last', run)).toEqual([])
  expect(settle('earlier-last', run)).toMatchObject([{ runs: [{ id: 'earlier', state: 'review' }] }])
  expect(runs().map(({ id, state }) => [id, state])).toEqual([['later', 'incomplete'], ['earlier', 'review']])
})

it.each(['request', 'outbox', 'blocker', 'text'] as const)('waits while a step’s current turn has an open %s', kind => {
  save(['source', 'final'])
  start('root')
  const run = 'run-root'
  if (kind === 'request') openPending(db, run, { kind: 'approval', prompt: {}, providerRequestId: 'approval' })
  if (kind === 'outbox') db.prepare("INSERT INTO outbox (kind, key, message, created_at) VALUES ('run', ?, '{}', ?)").run(run, createdAt)
  if (kind === 'blocker') db.prepare("INSERT INTO session_blockers (id, run_id, blocker, action, ticket) VALUES ('blocker', ?, 'Test', 'Test', '')").run(run)
  if (kind === 'text') db.prepare('UPDATE runs SET waits_on_you_at = ? WHERE id = ?').run(createdAt, run)
  expect(runs()).toMatchObject([{ state: 'waiting' }])
  appendEvent(db, run, { type: 'message', role: 'user', final: true, text: 'Separate prompt' })
  expect(runs()).toMatchObject([{ state: 'incomplete' }])
})

it.each([
  ['quiet', false, 'incomplete'], ['filtered', false, 'incomplete'], ['starting', true, 'running'],
  ['starting', false, 'failed'], ['handed_off', false, 'running'], ['failed', false, 'failed'], ['interrupted', false, 'failed'],
] as const)('keeps a %s first step (still preparing: %s) %s', (outcome, active, state) => {
  save(['source', 'final'])
  step('root', 0, 'root', { outcome })
  if (active) preparing.set('source', 'root')
  const run = startTurn('root')
  answer(run)
  end(run)
  expect(runs()).toMatchObject([{ state }])
})

it('keeps a run running while its last step’s finished turn still has background work', () => {
  save(['source', 'final'])
  start('root')
  expect(runs()).toMatchObject([{ state: 'incomplete' }])
  const job = JSON.stringify([{ id: 'job', kind: 'shell', name: 'Synthetic build', startedAt: null, activity: null }])
  const seen = db.prepare('UPDATE external_sessions SET record_activity_at = ? WHERE run_id = ?')
  db.prepare(`INSERT INTO external_sessions (id, provider, native_ref, first_message, last_activity_at, created_at, run_id, background_job_list)
    VALUES ('session', 'claude', 'run-root', 'Test', ?1, ?1, 'run-root', ?2)`).run(Date.now(), job)
  seen.run(Date.now(), 'run-root')
  expect(runs()).toMatchObject([{ state: 'running', steps: [{ id: 'root', outcome: 'completed' }] }])

  // Work last seen long ago no longer counts.
  seen.run(Date.now() - 7 * 3_600_000, 'run-root')
  expect(runs()).toMatchObject([{ state: 'incomplete' }])
  seen.run(Date.now(), 'run-root')
  expect(runs()).toMatchObject([{ state: 'running' }])
  // Work under a later prompt belongs to that prompt.
  appendEvent(db, 'run-root', { type: 'message', role: 'user', final: true, text: 'Separate prompt' })
  expect(runs()).toMatchObject([{ state: 'incomplete' }])
})

it('reads a run by its last step’s background work, never an earlier step’s', () => {
  save(['source', 'final'])
  start('root')
  db.prepare(`INSERT INTO external_sessions (id, provider, native_ref, first_message, last_activity_at, created_at, run_id,
    background_job_list, record_activity_at) VALUES ('session', 'claude', 'run-root', 'Test', ?1, ?1, 'run-root', ?2, ?1)`)
    .run(Date.now(), JSON.stringify([{ id: 'job', kind: 'shell', name: 'Synthetic build', startedAt: null, activity: null }]))
  expect(runs()).toMatchObject([{ state: 'running' }])
  step('root', 1, 'last')
  const run = startTurn('last')
  answer(run)
  end(run)
  expect(runs()).toMatchObject([{ state: 'incomplete', steps: [{ id: 'root' }, { id: 'last' }] }])
})

it('keeps a step’s last result after newer attempts evict it', () => {
  save(['source', 'final'])
  start('root')
  step('root', 1, 'last')
  for (let i = 0; i < 11; i++) attempt('stray-' + i, 'final')
  expect(db.prepare("SELECT 1 FROM managed_attempts WHERE id = 'last'").get()).toBeUndefined()
  expect(runs()).toMatchObject([{ id: 'root', state: 'incomplete', steps: [
    { id: 'root', outcome: 'completed', runId: 'run-root' }, { id: 'last', outcome: 'completed', runId: null },
  ] }])
})

// An agent's own session and, for a step that reports onward, the connection its attempt may report to.
function bind(agentId: string, runId: string, reporting?: string) {
  db.prepare("UPDATE managed_runs SET binding = json_object('runId', ?) WHERE agent_id = ?").run(runId, agentId)
  if (reporting) db.prepare("UPDATE managed_attempts SET audience = '[]' WHERE id = ?").run(reporting)
}
const shown = () => runs().map(({ id, state, answerIn }) => ({ id, state, answerIn }))

it('waits on a first step that finished without a report, in the agent’s own session and until its agent runs again', () => {
  save(['source', 'final'])
  start('root')
  expect(shown()).toEqual([{ id: 'root', state: 'incomplete', answerIn: undefined }])
  bind('source', 'run-root', 'root')
  expect(shown()).toEqual([{ id: 'root', state: 'waiting', answerIn: 'run-root' }])

  // The agent works on the answer.
  db.prepare("UPDATE runs SET status = 'running' WHERE id = 'run-root'").run()
  expect(shown()).toEqual([{ id: 'root', state: 'running', answerIn: undefined }])
  db.prepare("UPDATE runs SET status = 'idle' WHERE id = 'run-root'").run()
  // A step that could never report has nothing to answer.
  db.prepare("UPDATE managed_attempts SET audience = NULL WHERE id = 'root'").run()
  expect(shown()).toEqual([{ id: 'root', state: 'incomplete', answerIn: undefined }])
  bind('source', 'another-session', 'root')
  expect(shown()).toEqual([{ id: 'root', state: 'incomplete', answerIn: undefined }])
  bind('source', 'run-root')
  expect(shown()).toEqual([{ id: 'root', state: 'waiting', answerIn: 'run-root' }])

  attempt('newer', 'source')
  startTurn('newer', 'run-root')
  expect(shown()).toEqual([{ id: 'root', state: 'incomplete', answerIn: undefined }])
})

it('waits on an open step only while a report’s receipts would still be kept', () => {
  save(['source', 'final'])
  start('root')
  bind('source', 'run-root', 'root')
  const startedAt = db.prepare("UPDATE managed_attempts SET at = ? WHERE id = 'root'")
  startedAt.run(createdAt - DEFAULT_RETENTION + 1)
  expect(shown()).toEqual([{ id: 'root', state: 'waiting', answerIn: 'run-root' }])
  startedAt.run(createdAt - DEFAULT_RETENTION)
  expect(shown()).toEqual([{ id: 'root', state: 'incomplete', answerIn: undefined }])

  // The last step stops waiting for its review at the same age.
  step('root', 1, 'last')
  const run = startTurn('last')
  bind('final', run)
  expect(shown()).toEqual([{ id: 'root', state: 'waiting', answerIn: run }])
  db.prepare("UPDATE managed_attempts SET at = ? WHERE id = 'last'").run(createdAt - DEFAULT_RETENTION)
  expect(shown()).toEqual([{ id: 'root', state: 'incomplete', answerIn: undefined }])
})

it.each(['report', 'next step'] as const)('no longer waits on a first step once its %s is recorded', kind => {
  save(['source', 'final'])
  start('root')
  bind('source', 'run-root', 'root')
  expect(shown()).toEqual([{ id: 'root', state: 'waiting', answerIn: 'run-root' }])
  // The next step outlives the report's receipts.
  if (kind === 'report') receipt('root', 'source-final', 'final', 'claimed')
  else step('root', 1, 'last')
  expect(shown()).toEqual([{ id: 'root', state: 'incomplete', answerIn: undefined }])
})

it('waits on a last step that finished without a review, until the review is written', () => {
  save(['source', 'final'])
  start('root')
  step('root', 1, 'last')
  const run = startTurn('last')
  bind('final', run)
  expect(shown()).toEqual([{ id: 'root', state: 'waiting', answerIn: run }])

  answer(run)
  end(run)
  expect(settle('last', run)).toMatchObject([{ runs: [{ id: 'root', state: 'review' }] }])
  expect(api.pending(run)[0]!.runs[0]).not.toHaveProperty('answerIn')
  expect(shown()).toEqual([{ id: 'root', state: 'review', answerIn: undefined }])
})

it('waits on an open branch beside its finished sibling, and never in place of a failure', () => {
  save(['source', 'middle', 'other', 'final'], 'Synthetic branches', { parallel: true, start: 'any' })
  start('root')
  step('root', 1, 'first-branch')
  const run = startTurn('first-branch')
  answer(run)
  end(run)
  bind('middle', run, 'first-branch')
  step('root', 2, 'second-branch')
  expect(shown()).toEqual([{ id: 'root', state: 'waiting', answerIn: run }])
  db.prepare("UPDATE managed_attempts SET outcome = 'failed' WHERE id = 'second-branch'").run()
  expect(shown()).toEqual([{ id: 'root', state: 'failed', answerIn: undefined }])
})

it('reads an open step as running while its session still has background work', () => {
  save(['source', 'final'])
  start('root')
  bind('source', 'run-root', 'root')
  expect(shown()).toEqual([{ id: 'root', state: 'waiting', answerIn: 'run-root' }])
  db.prepare(`INSERT INTO external_sessions (id, provider, native_ref, first_message, last_activity_at, created_at, run_id,
    background_job_list, record_activity_at) VALUES ('session', 'claude', 'run-root', 'Test', ?1, ?1, 'run-root', ?2, ?1)`)
    .run(Date.now(), JSON.stringify([{ id: 'job', kind: 'shell', name: 'Synthetic build', startedAt: null, activity: null }]))
  expect(shown()).toEqual([{ id: 'root', state: 'running', answerIn: undefined }])
  // Work last seen long ago no longer counts, and the step asks for its answer again.
  db.prepare("UPDATE external_sessions SET record_activity_at = ? WHERE run_id = 'run-root'").run(Date.now() - 7 * 3_600_000)
  expect(shown()).toEqual([{ id: 'root', state: 'waiting', answerIn: 'run-root' }])
})

it('keeps a step open through later checks that never reached its session, however many', () => {
  save(['source', 'final'])
  start('root')
  bind('source', 'run-root', 'root')
  attempt('quiet', 'source', { outcome: 'quiet' })
  expect(shown()).toEqual([{ id: 'root', state: 'waiting', answerIn: 'run-root' }])
  attempt('refused', 'source', { outcome: 'failed' })
  expect(shown()).toEqual([{ id: 'root', state: 'waiting', answerIn: 'run-root' }])
  // More of them than an agent's attempt list holds.
  for (let i = 0; i < 12; i++) attempt('quiet-' + i, 'source', { outcome: 'quiet' })
  expect(shown()).toEqual([{ id: 'root', state: 'waiting', answerIn: 'run-root' }])

  // The next check sent to the session closes the step, and the list is bounded again.
  attempt('newer', 'source')
  startTurn('newer', 'run-root')
  expect(shown()).toEqual([{ id: 'root', state: 'incomplete', answerIn: undefined }])
  attempt('latest', 'source', { outcome: 'quiet' })
  expect(db.prepare("SELECT 1 FROM managed_attempts WHERE id = 'root'").get()).toBeUndefined()
  expect(db.prepare("SELECT count(*) AS n FROM managed_attempts WHERE agent_id = 'source'").get()!.n).toBe(10)
})

it.each(['its review is written', 'a week has passed'] as const)('keeps a start beyond the recent ten while a step of it is open, until %s, in a bounded batch per start', release => {
  save(['source', 'final'])
  start('old')
  step('old', 1, 'old-last')
  const run = startTurn('old-last')
  bind('final', run)
  const DAY = 86_400_000
  const kept = (root: string) => db.prepare('SELECT count(*) AS n FROM workflow_steps WHERE root = ?').get(root)!.n
  const starts = () => db.prepare('SELECT count(*) AS n FROM workflow_steps WHERE position = 0').get()!.n
  // An hourly check that stays quiet records a start each time.
  for (let i = 1; i <= 40; i++) step('quiet-' + i, 0, 'quiet-' + i, { at: createdAt + 1 + i, outcome: 'quiet' })
  expect(starts()).toBe(41)

  // The next day's first start considers sixteen of the starts beyond the recent ten, the oldest first.
  attempt('next-day', 'source', { at: DAY + 1, outcome: 'quiet' })
  const spies = (['run', 'all', 'get'] as const).map(method => vi.spyOn(StatementSync.prototype, method))
  recordStep(db, { id: workflow, root: 'next-day', position: 0 }, 'next-day', DAY + 1, 'scheduled')
  const statements = spies.reduce((n, spy) => n + spy.mock.calls.length, 0)
  const sweep = spies[0]!.mock.contexts.map(context => (context as StatementSync).sourceSQL).find(sql => sql.startsWith('DELETE'))!
  for (const spy of spies) spy.mockRestore()
  expect(statements).toBe(3)
  // Each checked start reaches its steps, their attempts and what would close them through indexes.
  const sweepPlan = db.prepare('EXPLAIN QUERY PLAN ' + sweep).all(workflow, '[]', 0).map(row => row.detail).join('\n')
  expect(sweepPlan).not.toMatch(/SCAN (?!old)/)
  expect(kept('old')).toBe(2)
  expect(starts()).toBe(42 - 15)
  // The same day's next start takes the next sixteen and leaves the checked one alone.
  step('same-day', 0, 'same-day', { at: DAY + 2, outcome: 'quiet' })
  expect(starts()).toBe(43 - 15 - 16)

  if (release === 'its review is written') {
    answer(run)
    end(run)
    expect(settle('old-last', run)).toMatchObject([{ runs: [{ id: 'old', state: 'review' }] }])
    step('later', 0, 'later', { at: 2 * DAY + 1, outcome: 'quiet' })
  } else {
    step('later', 0, 'later', { at: createdAt + 1 + DEFAULT_RETENTION - 1, outcome: 'quiet' })
    expect(kept('old')).toBe(2)
    step('latest', 0, 'latest', { at: createdAt + 1 + DEFAULT_RETENTION + DAY, outcome: 'quiet' })
  }
  expect(kept('old')).toBe(0)
})

function spyReads() {
  const all = vi.spyOn(StatementSync.prototype, 'all')
  const get = vi.spyOn(StatementSync.prototype, 'get')
  const reads = () => all.mock.results.map((result, i) => ({
    sql: (all.mock.contexts[i] as StatementSync).sourceSQL, args: all.mock.calls[i]!, rows: (result.value as unknown[]).length,
  }))
  return { get, reads, restore: () => { all.mockRestore(); get.mockRestore() } }
}
const plan = (read: { sql: string; args: unknown[] }) => db.prepare('EXPLAIN QUERY PLAN ' + read.sql)
  .all(...read.args as Parameters<StatementSync['all']>).map(row => row.detail).join('\n')

it('reads the ten latest starts through indexed steps and checks one answer per settled review', () => {
  save()
  for (let i = 1; i <= 16; i++) {
    start('root-' + i, createdAt + i)
    step('root-' + i, 1, 'middle-' + i)
    startTurn('middle-' + i)
    step('root-' + i, 2, 'final-' + i)
    const run = startTurn('final-' + i)
    answer(run)
    end(run)
  }
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 1500)
    INSERT INTO managed_attempts (id, agent_id, folder, folder_id, at, trigger, outcome)
    SELECT 'unrelated-' || i, 'other', '/synthetic/other', 'other-folder', 1100, 'event', 'completed' FROM n`)
  const agents = members.map(id => ({ id }))
  const spy = spyReads()

  const listed = policyRuns(db, workflow, agents, preparing)
  // The caller orders the starts it merges with saved decisions.
  expect(listed.toSorted((a, b) => b.at - a.at).map(({ id, state }) => [id, state]))
    .toEqual(Array.from({ length: 10 }, (_, i) => ['root-' + (16 - i), 'incomplete']))
  expect(policyRuns(db, workflow, agents, preparing)).toEqual(listed)
  const [list] = spy.reads()
  expect(spy.reads().map(read => read.rows)).toEqual([30, 30])
  expect(spy.get).not.toHaveBeenCalled()

  expect(settle('final-16', 'run-final-16')).toMatchObject([{ runs: [{ id: 'root-16', state: 'review' }] }])
  const settled = spy.reads().slice(2)
  const trace = settled.find(read => read.sql.includes('FROM roots'))!
  const evidence = settled.find(read => read.sql.includes('WITH bounds'))!
  expect([trace.rows, evidence.rows]).toEqual([3, 1])
  spy.restore()

  expect(plan(list!)).toMatch(/SEARCH workflow_steps USING (?:COVERING )?INDEX idx_workflow_start \(workflow_id=\?\)/)
  expect(plan(list!)).toMatch(/SEARCH s USING INDEX sqlite_autoindex_workflow_steps_1 \(workflow_id=\? AND root=\?\)/)
  expect(plan(list!)).toMatch(/SEARCH a USING INDEX sqlite_autoindex_managed_attempts_1 \(id=\?\)/)
  expect(plan(trace)).toMatch(/SEARCH workflow_steps USING (?:COVERING )?INDEX sqlite_autoindex_workflow_steps_2 \(workflow_id=\? AND attempt=\?\)/)
  for (const read of [list!, trace]) expect(plan(read)).not.toMatch(/SCAN (?!roots)/)
  // The last step's background work comes from its own session record.
  expect(plan(list!)).toMatch(/SEARCH es USING INDEX sqlite_autoindex_external_sessions_1 \(id=\?\)/)
  expect(plan(list!)).toMatch(/SEARCH es1 USING (?:COVERING )?INDEX idx_external_sessions_run \(run_id=\?\)/)
  expect(plan(evidence)).toMatch(/SEARCH events USING INDEX idx_events_user/)
  expect(plan(evidence)).toMatch(/SEARCH events USING (?:COVERING )?INDEX idx_events_run_type/)
  expect(plan(evidence)).not.toMatch(/SCAN events/)
})

it('checks the connections of each listed workflow with one indexed read, whatever the length of its path', () => {
  save()
  save(['source', 'other'], 'Second chain')
  const spy = spyReads()

  expect(api.list().workflows.map(item => [item.name, item.ready])).toEqual([['Second chain', true], ['Synthetic chain', true]])
  const own = spy.reads().filter(read => read.sql.startsWith('SELECT sub, source, target FROM workflow_edges'))
  expect(own.map(read => read.rows)).toEqual([1, 2])
  expect(spy.get.mock.contexts.filter(statement => (statement as StatementSync).sourceSQL.includes('workflow_edges'))).toEqual([])
  spy.restore()

  expect(plan(own[0]!)).toMatch(/SEARCH workflow_edges USING (?:COVERING )?INDEX sqlite_autoindex_workflow_edges_2 \(workflow_id=\?\)/)
  expect(plan(own[0]!)).not.toMatch(/TEMP B-TREE|SCAN/)
})

// The statements a launch runs that match the pattern, with what each changed. No script may do the same work.
function migrationWrites(pattern: RegExp, scripted = pattern) {
  const run = vi.spyOn(StatementSync.prototype, 'run')
  const exec = vi.spyOn(db, 'exec')
  migrate(db)
  const writes = run.mock.contexts.map((statement, i) => ({ sql: (statement as StatementSync).sourceSQL, result: run.mock.results[i]!.value }))
    .filter(write => pattern.test(write.sql))
  const scripts = exec.mock.calls.filter(([sql]) => scripted.test(sql))
  run.mockRestore()
  exec.mockRestore()
  expect(scripts).toEqual([])
  return writes
}

it.each([0, 40])('adopts earlier connections in one startup statement with %i converted workflows and no run history read', count => {
  for (let i = 0; i < count; i++) {
    const id = 'converted-' + i
    const subscriptions = [id + '-first', id + '-second']
    savedEarlier(id, id, { id, subscriptions, ...(i % 2 && { policy: { parallel: false, start: 'any' } }) })
    subscriptions.forEach((sub, source) => db.prepare('INSERT INTO workflow_edges (sub, workflow_id, source, target) VALUES (?, ?, ?, ?)')
      .run(sub, id, source, source + 1))
    recordStep(db, { id, root: 'root', position: 0 }, id, 1, 'manual')
  }
  // Rules always come with connections. Never give them another workflow's.
  savedEarlier('ruled', 'ruled', { id: 'ruled', subscriptions: ['loose'], policy: { parallel: false, start: 'workflow' } })
  const before = edges()

  const writes = migrationWrites(/workflow_edges/, /INSERT[^;]*workflow_edges/)
  expect(writes).toMatchObject([{ result: { changes: 0 } }])
  expect(edges()).toEqual(before)
  const detail = plan({ sql: writes[0]!.sql, args: [] })
  expect(detail).toMatch(/SEARCH workflow_edges USING COVERING INDEX sqlite_autoindex_workflow_edges_2 \(workflow_id=\?\)/)
  expect(detail).not.toMatch(/workflow_steps|workflow_reviews|managed_attempts|local_event/)
})

it('adopts the saved order of an earlier workflow and leaves a shared subscription with the older one', () => {
  savedEarlier('a-newer', 'Newer', { id: 'a-newer', createdAt: 2000, subscriptions: ['shared', 'newer-only'], owned: ['newer-only'] })
  savedEarlier('z-older', 'Older', { id: 'z-older', createdAt: 1000, subscriptions: ['shared', 'older-only'], owned: [] })
  migrate(db)
  const adopted = [
    { sub: 'newer-only', id: 'a-newer', source: 1, target: 2 },
    { sub: 'shared', id: 'z-older', source: 0, target: 1 }, { sub: 'older-only', id: 'z-older', source: 1, target: 2 },
  ]
  expect(edges()).toEqual(adopted)
  migrate(db)
  expect(edges()).toEqual(adopted)
  expect(db.prepare('SELECT id, name FROM managed_workflows ORDER BY name').all())
    .toEqual([{ id: 'a-newer', name: 'Newer' }, { id: 'z-older', name: 'Older' }])
})

// A report and its receipt as the bus kept them while receipts traced a workflow's runs.
function reported(id: string, source: string, sub: string, target: string, claimer: string | null, start?: object) {
  db.prepare('INSERT OR IGNORE INTO local_events (id, source, scope, topic, resultRef) VALUES (?, ?, ?, ?, ?)')
    .run(id, source, folderId, topic, JSON.stringify({ ...start }))
  db.prepare('INSERT INTO local_event_deliveries (event, sub, target, state, attempt, due) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, sub, target, claimer ? 'claimed' : 'pending', claimer, createdAt + 3)
}

it('records the runs under way of the workflows adopted at this launch in one statement and none at the next', () => {
  const earlier = (id: string, at: number, ids: string[], subscriptions: string[]) =>
    savedEarlier(id, id, { id, folderId, createdAt: at, agents: ids.map(agent), subscriptions })
  // Adopted at an earlier launch. Its receipts without a step stay as that launch left them.
  earlier('settled', createdAt, ['other', 'final'], ['settled-first'])
  db.prepare("INSERT INTO workflow_edges (sub, workflow_id, source, target) VALUES ('settled-first', 'settled', 0, 1)").run()
  attempt('settled-root', 'other')
  reported('settled-root', 'other', 'settled-first', 'final', null)
  // The newer workflow names the older one's first connection, which the older keeps.
  earlier('chain', createdAt, ['source', 'middle', 'final'], ['first', 'second'])
  earlier('newer', createdAt + 1, ['source', 'middle', 'other'], ['first', 'newer-second'])

  // A report queued for the last agent, two steps into its run.
  attempt('queued', 'source')
  attempt('queued-middle', 'middle', { trigger: 'event' })
  reported('queued', 'source', 'first', 'middle', 'queued-middle')
  reported('queued-middle', 'middle', 'second', 'final', null)
  // First agents that have not reported yet: one at work, one whose interrupted turn can still be recovered.
  attempt('working', 'source', { outcome: 'handed_off', trigger: 'scheduled' })
  attempt('recovering', 'source', { outcome: 'interrupted' })
  db.prepare("UPDATE managed_attempts SET message_seq = 1 WHERE id = 'recovering'").run()
  // A run whose earlier attempts left the recent list. Their reports name each start.
  attempt('kept-final', 'final', { trigger: 'event', outcome: 'handed_off' })
  reported('gone', 'source', 'first', 'middle', 'gone-middle', { startedAt: createdAt + 5, trigger: 'scheduled', runId: 'run-gone' })
  reported('gone-middle', 'middle', 'second', 'final', 'kept-final', { startedAt: createdAt + 6, trigger: 'event', runId: 'run-gone-middle' })
  // Starts the receipts cannot vouch for: before the workflow, unnamed once its attempt is gone, and finished without a report.
  attempt('before', 'source', { at: createdAt })
  reported('before', 'source', 'first', 'middle', null)
  reported('unnamed', 'source', 'first', 'middle', null)
  attempt('silent', 'source', { outcome: 'quiet' })
  // A report claimed by a separate manual run of the next agent ends its run there.
  attempt('strayed', 'source')
  attempt('own-run', 'middle', { trigger: 'manual' })
  reported('strayed', 'source', 'first', 'middle', 'own-run')
  // One attempt that claimed two starts follows neither.
  attempt('twin-a', 'source')
  attempt('twin-b', 'source')
  attempt('twin-middle', 'middle', { trigger: 'event' })
  reported('twin-a', 'source', 'first', 'middle', 'twin-middle')
  reported('twin-b', 'source', 'first', 'middle', 'twin-middle')

  const steps = () => db.prepare(`SELECT workflow_id AS id, root, position, attempt, at, trigger, run_id AS runId, outcome,
    check_at AS checkAt FROM workflow_steps ORDER BY root, position`).all()
  const spy = vi.spyOn(StatementSync.prototype, 'run')
  const writes = (table: string) => spy.mock.contexts
    .map((statement, i) => ({ sql: (statement as StatementSync).sourceSQL, args: spy.mock.calls[i]!, changes: spy.mock.results[i]!.value.changes }))
    .filter(write => write.sql.includes('INTO ' + table))

  migrate(db)
  expect(edges()).toEqual([
    { sub: 'first', id: 'chain', source: 0, target: 1 }, { sub: 'second', id: 'chain', source: 1, target: 2 },
    { sub: 'newer-second', id: 'newer', source: 1, target: 2 }, { sub: 'settled-first', id: 'settled', source: 0, target: 1 },
  ])
  const start = { id: 'chain', position: 0, at: createdAt + 1, trigger: 'manual', runId: null, outcome: null, checkAt: createdAt + 1 }
  const next = { id: 'chain', at: createdAt + 1, trigger: 'event', runId: null, outcome: null, checkAt: null }
  const recorded = [
    { ...start, root: 'gone', attempt: 'gone', at: createdAt + 5, trigger: 'scheduled', runId: 'run-gone', outcome: 'completed', checkAt: createdAt + 5 },
    { ...next, root: 'gone', position: 1, attempt: 'gone-middle', at: createdAt + 6, runId: 'run-gone-middle', outcome: 'completed' },
    { ...next, root: 'gone', position: 2, attempt: 'kept-final' },
    { ...start, root: 'queued', attempt: 'queued' }, { ...next, root: 'queued', position: 1, attempt: 'queued-middle' },
    { ...start, root: 'recovering', attempt: 'recovering' }, { ...start, root: 'strayed', attempt: 'strayed' },
    { ...start, root: 'twin-a', attempt: 'twin-a' }, { ...start, root: 'twin-b', attempt: 'twin-b' },
    { ...start, root: 'working', attempt: 'working', trigger: 'scheduled' },
  ]
  expect(steps()).toEqual(recorded)
  expect(writes('workflow_edges')).toMatchObject([{ changes: 3 }])
  expect(writes('workflow_steps')).toMatchObject([{ changes: recorded.length }])
  const [seed] = writes('workflow_steps')
  spy.mockClear()

  migrate(db)
  expect(writes('workflow_edges')).toMatchObject([{ changes: 0 }])
  expect(writes('workflow_steps')).toEqual([])
  expect(steps()).toEqual(recorded)
  spy.mockRestore()

  // Only the adopted connections, their receipts and the recent attempts of their agents are read.
  const detail = plan(seed!)
  expect(detail).toMatch(/SEARCH x USING INTEGER PRIMARY KEY \(rowid>\?\)/)
  expect(detail).toMatch(/SEARCH d USING INDEX local_event_by_subscription \(sub=\?\)/)
  expect(detail).toMatch(/SEARCH a USING INDEX idx_managed_attempts_agent \(agent_id=\?\)/)
  expect(detail).toMatch(/SEARCH d USING INDEX sqlite_autoindex_local_event_deliveries_1 \(event=\?/)
  expect(detail).not.toMatch(/SCAN (?!(?:p|s|step)$)/m)
})

// A review row as versions with Pursue, Defer and Decline and a trial outcome saved it.
function earlierReview(root: string, decision: string | null, fields: object = {}) {
  db.prepare('INSERT INTO workflow_reviews(workflow_id,root,run_id,decision,snapshot) VALUES(?,?,?,?,?)').run(workflow, root, 'run-' + root,
    decision, JSON.stringify({ id: root, at: createdAt, steps: [], state: 'review', brief: 'Brief ' + root, ...(decision && { decision }), ...fields }))
}
// A database last opened before the choices changed has no marker, so its next launch rewrites its decisions.
const beforeChoicesChanged = () => db.prepare("DELETE FROM settings WHERE key = 'workflows.choices'").run()
const storedDecisions = () => Object.fromEntries(db.prepare('SELECT root, decision FROM workflow_reviews').all().map(row => [row.root, row.decision]))
const reviewed = (root: string) => ({ id: root, at: createdAt, steps: [], state: 'review', brief: 'Brief ' + root })

it('reads decisions recorded before the choices changed: Pursue as Approve, Decline unchanged, Defer as an open run with its notes and a trial outcome as the result', () => {
  save()
  earlierReview('pursued', 'Pursue', { note: 'Two weeks', outcome: 'Eight participants', outcomeAt: 7,
    decisions: [{ at: 5, choice: 'Defer', note: 'Check pricing.' }, { at: 6, choice: 'Pursue', note: 'Two weeks' }] })
  earlierReview('declined', 'Decline', { note: 'Thin demand',
    decisions: [{ at: 3, choice: 'Defer', note: '' }, { at: 4, choice: 'Decline', note: 'Thin demand' }] })
  earlierReview('deferred', 'Defer', { note: 'Wait for pricing', decisions: [{ at: 2, choice: 'Defer', note: 'Wait for pricing' }] })
  earlierReview('deferred-quietly', 'Defer', { note: '', decisions: [{ at: 2, choice: 'Defer', note: '' }] })
  // The first saved shape had one decision and note and no history.
  earlierReview('first-deferred', 'Defer', { note: 'Older note' })
  earlierReview('first-pursued', 'Pursue', { note: 'Older plan' })
  earlierReview('first-declined', 'Decline', { note: 'Older reason' })
  earlierReview('open', null)

  beforeChoicesChanged()
  migrate(db)
  expect(Object.fromEntries(runs().map(run => [run.id, run]))).toEqual({
    pursued: { ...reviewed('pursued'), decision: 'Approve', note: 'Two weeks', result: 'Eight participants', resultAt: 7,
      decisions: [{ at: 5, note: 'Check pricing.' }, { at: 6, choice: 'Approve', note: 'Two weeks' }] },
    declined: { ...reviewed('declined'), decision: 'Decline', note: 'Thin demand', decisions: [{ at: 4, choice: 'Decline', note: 'Thin demand' }] },
    deferred: { ...reviewed('deferred'), notNow: true, decisions: [{ at: 2, note: 'Wait for pricing' }] },
    'deferred-quietly': { ...reviewed('deferred-quietly'), notNow: true, decisions: [] },
    'first-deferred': { ...reviewed('first-deferred'), notNow: true, decisions: [{ note: 'Older note' }] },
    'first-pursued': { ...reviewed('first-pursued'), decision: 'Approve', note: 'Older plan' },
    'first-declined': { ...reviewed('first-declined'), decision: 'Decline', note: 'Older reason' },
    open: reviewed('open'),
  })
  expect(storedDecisions()).toEqual({
    pursued: 'Approve', declined: 'Decline', deferred: 'Not now', 'deferred-quietly': 'Not now', 'first-deferred': 'Not now',
    'first-pursued': 'Approve', 'first-declined': 'Decline', open: null,
  })
  // Not now is stored once, in place of a decision, and read from there.
  expect(db.prepare("SELECT snapshot FROM workflow_reviews WHERE decision = 'Not now'").all()
    .map(row => Object.hasOwn(JSON.parse(String(row.snapshot)), 'notNow'))).toEqual([false, false, false])
  // Only the undecided run that was never set aside waits in Needs You.
  expect(api.pending('run-deferred')).toEqual([])
  expect(api.pending('run-first-deferred')).toEqual([])
  expect(api.pending('run-open')).toMatchObject([{ runs: [{ id: 'open' }] }])

  // A run that was deferred can still be decided and keeps its note. An approved one takes its result once.
  api.decide(workflow, 'deferred', 'Decline', 'No budget')
  api.decide(workflow, 'first-deferred', 'Approve', '')
  api.addResult(workflow, 'first-pursued', 'Shipped to ten accounts')
  expect(() => api.addResult(workflow, 'pursued', 'Again')).toThrow(/Result already added/)
  expect(() => api.addResult(workflow, 'declined', 'Shipped')).toThrow(/Approve the run/)
  expect(() => api.decide(workflow, 'declined', 'Approve', '')).toThrow(/Already decided/)
  const after = Object.fromEntries(runs().map(run => [run.id, run]))
  expect(after.deferred).toEqual({ ...reviewed('deferred'), decision: 'Decline', note: 'No budget',
    decisions: [{ at: 2, note: 'Wait for pricing' }, { at: createdAt, choice: 'Decline', note: 'No budget' }] })
  expect(after['first-deferred']).toEqual({ ...reviewed('first-deferred'), decision: 'Approve', note: '',
    decisions: [{ note: 'Older note' }, { at: createdAt, choice: 'Approve', note: '' }] })
  expect(after['first-pursued']).toEqual({ ...reviewed('first-pursued'), decision: 'Approve', note: 'Older plan',
    result: 'Shipped to ten accounts', resultAt: createdAt })
})

it.each([0, 40])('rewrites earlier decisions in one startup statement, once, beside %i records already in the new choices', count => {
  save()
  for (let i = 0; i < count; i++) {
    earlierReview('approved-' + i, 'Approve', { note: '', decisions: [{ at: i, choice: 'Approve', note: '' }] })
    // A note that quotes the old stored text is not an old record.
    earlierReview('declined-' + i, 'Decline', { note: 'Quotes "choice":"Defer" and Pursue', decisions: [{ at: i, choice: 'Decline', note: 'Quotes "choice":"Defer" and Pursue' }] })
    earlierReview('aside-' + i, 'Not now', { decision: undefined })
    earlierReview('waiting-' + i, null)
  }
  earlierReview('pursued', 'Pursue', { note: '', decisions: [{ at: 1, choice: 'Pursue', note: '' }] })
  earlierReview('declined', 'Decline', { note: '', decisions: [{ at: 1, choice: 'Defer', note: 'Later' }, { at: 2, choice: 'Decline', note: '' }] })
  const stored = () => db.prepare('SELECT root, decision, snapshot FROM workflow_reviews ORDER BY root').all()
  beforeChoicesChanged()
  expect(migrationWrites(/workflow_reviews/, /UPDATE workflow_reviews/)).toMatchObject([{ result: { changes: 2 } }])
  const converted = stored()
  expect(storedDecisions()).toMatchObject({ pursued: 'Approve', declined: 'Decline' })
  // The rewrite is recorded with it, so no later launch runs a statement on the decisions again.
  const reads = (['get', 'all'] as const).map(method => vi.spyOn(StatementSync.prototype, method))
  expect(migrationWrites(/workflow_reviews/, /UPDATE workflow_reviews/)).toEqual([])
  expect(reads.flatMap(spy => spy.mock.contexts.map(statement => (statement as StatementSync).sourceSQL))
    .filter(sql => sql.includes('workflow_reviews'))).toEqual([])
  for (const spy of reads) spy.mockRestore()
  expect(stored()).toEqual(converted)
})
