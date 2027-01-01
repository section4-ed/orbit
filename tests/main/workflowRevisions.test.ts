// @vitest-environment node
import { StatementSync } from 'node:sqlite'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CALENDAR_KEY } from '../../src/main/agents/calendar'
import { eventBus } from '../../src/main/automation/dispatch'
import { macOSBlocks } from '../../src/main/folderGrant'
import { ManagedRuns } from '../../src/main/managedRuns'
import { boardRows } from '../../src/main/outside/file'
import { PortableAgents } from '../../src/main/portableAgents'
import { FakeAdapter } from '../../src/main/providers/fake'
import { migrate, openDb } from '../../src/main/store/db'
import { getRun, hasWorkflowReview } from '../../src/main/store/runs'
import { setSetting } from '../../src/main/store/settings'
import { RunSupervisor } from '../../src/main/supervisor'
import type { ManagedConfig } from '../../src/shared/managedRuns'
import { DEFAULT_MODEL, setDiscovered } from '../../src/shared/models'
import { sessionPlacement } from '../../src/shared/outside'
import type { AgentDraft, AgentPlan } from '../../src/shared/portableAgents'

// A workflow follows the approved revision of each of its agents and keeps its own connections.
const MODEL = DEFAULT_MODEL.claude.model
const CODEX_MODEL = DEFAULT_MODEL.codex.model
const plan = (name: string, instructions = 'Summarize the synthetic notes in this conversation.'): AgentPlan =>
  ({ schemaVersion: 2, name, instructions })
const GENERIC_FAILURE = 'Check the agents, their project and the source result.'

let root: string
let agents: PortableAgents
let db: ReturnType<typeof openDb>
let supervisor: RunSupervisor
let claude: FakeAdapter
let codex: FakeAdapter
let managed: ManagedRuns
let config: ManagedConfig
let clock: number
let providerAvailable: boolean
const onChange = vi.fn()

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-workflow-revisions-')))
  vi.stubEnv('ORBIT_HOME', join(root, 'orbit-data'))
  const folder = join(root, 'work')
  mkdirSync(folder)
  agents = new PortableAgents(() => root)
  config = { provider: 'claude', model: MODEL, folder, time: '09:15' }
  clock = new Date(2026, 11, 18, 8).getTime()
  providerAvailable = true
  onChange.mockClear()
  db = openDb(join(root, 'orbit.db'))
  claude = new FakeAdapter('claude')
  codex = new FakeAdapter('codex')
  supervisor = new RunSupervisor(db, { claude, codex, gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, () => {}, {
    onTurnCompleted: run => managed.receiverSettled(run),
  }, {
    onManagedTurn: (id, runId, turn) => managed.turnSettled(id, runId, turn),
  })
  managed = new ManagedRuns(agents, {
    db, supervisor, sources: [], home: root, folderChecks: macOSBlocks(),
    providerShown: () => providerAvailable, live: { holderNow: async () => false as const }, log: vi.fn(),
  }, onChange, () => false, () => clock)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  managed.dispose()
  db.close()
  rmSync(root, { recursive: true, force: true })
  setDiscovered({})
})

function approve(name: string) {
  const draft = agents.save(plan(name))
  managed.configure(draft, null, config)
  return draft
}
const latest = (draft: AgentDraft) => agents.get(draft.id)
const token = (draft: AgentDraft) => managed.state(latest(draft)).binding!.token
const state = (draft: AgentDraft) => managed.state(latest(draft))
const refs = (roles: AgentDraft[]) => roles.map(role => ({ id: role.id, revision: latest(role).revision, token: token(role) }))

function saveWorkflow(name: string, roles: AgentDraft[]) {
  managed.workflows.save({ name, agents: refs(roles) })
  return managed.workflows.list().workflows.find(item => item.name === name)!
}
const workflow = (id: string) => managed.workflows.list().workflows.find(item => item.id === id)
const edges = (id: string) => db.prepare('SELECT sub, source, target FROM workflow_edges WHERE workflow_id=? ORDER BY target, source').all(id)
// The connections between agents. Orbit's own intake of finished turns is not one of them.
const subscriptions = () => db.prepare("SELECT id, scope, source, topic, target FROM local_event_subscriptions WHERE scope <> 'internal' ORDER BY id").all()

function finish(runId: string, text = 'Synthetic report\nRun complete.') {
  const adapter = getRun(db, runId)!.provider === 'codex' ? codex : claude
  adapter.emit(runId, { type: 'message', role: 'assistant', text, final: true })
  adapter.emit(runId, { type: 'turn.completed' })
}

function placement(id: string) {
  const [row] = boardRows(db, [], { only: 'runs', runIds: [id] })
  return sessionPlacement(row, Date.now(), false)
}

async function delivered() {
  managed.wakeEvents()
  await vi.waitFor(() => {
    expect(eventBus(db).pending()).toEqual([])
    expect(managed.busy).toBe(false)
  })
}

/** One start of the workflow, through every step, up to the decision its last agent asks for. */
async function runToReview(id: string, roles: AgentDraft[]) {
  clock++
  await managed.workflows.run(id)
  for (const role of roles) {
    await vi.waitFor(() => expect(state(role).history[0]?.outcome).toBe('handed_off'))
    clock++
    finish(state(role).runId!)
  }
  const runId = state(roles.at(-1)!).runId!
  const [pending] = managed.workflows.pending(runId)
  expect(pending?.runs).toMatchObject([{ state: 'review' }])
  return { runId, root: pending!.runs[0]!.id }
}

async function runToDecision(id: string, roles: AgentDraft[]) {
  const { runId, root } = await runToReview(id, roles)
  managed.workflows.decide(id, root, 'Decline', 'Synthetic decision')
  expect(managed.workflows.pending(runId)).toEqual([])
  return root
}

const memberChanges: Record<string, (member: AgentDraft) => void> = {
  'a revision': member => managed.revise(member, plan('Analyst', 'Compare the synthetic notes with the second set of criteria.')),
  'a rename': member => {
    const { saved, prior } = agents.saveWithPrior({ ...member.definition, name: 'Renamed analyst' }, member)
    managed.draftSaved(prior!, saved)
  },
  'a fresh session': member => managed.resetSession(member, token(member)),
  'a model change': member => managed.configure(member, token(member), { ...config, provider: 'codex', model: CODEX_MODEL }),
}

it.each(Object.keys(memberChanges))('stays ready with its connections through %s of a member and decides the next run', async change => {
  const roles = ['Source', 'Analyst', 'Reviewer'].map(approve)
  const before = saveWorkflow('Review demand', roles)
  const owned = edges(before.id)
  const connected = subscriptions()
  expect(owned).toHaveLength(2)
  managed.start()
  const first = await runToDecision(before.id, roles)

  memberChanges[change]!(latest(roles[1]!))

  const after = workflow(before.id)!
  expect(after).toMatchObject({ id: before.id, name: 'Review demand', ready: true })
  expect(after.reason).toBeUndefined()
  expect(edges(before.id)).toEqual(owned)
  expect(subscriptions()).toEqual(connected)
  // The listed member is the approved one now, never the one saved with the workflow.
  const member = latest(roles[1]!)
  const binding = state(member).binding!
  expect(after.agents[1]).toMatchObject({
    id: member.id, name: member.definition.name, revision: member.revision, token: binding.token,
    provider: binding.provider, model: binding.model,
  })
  expect(after.agents[1]).not.toEqual(before.agents[1])

  const second = await runToDecision(before.id, roles)
  expect(second).not.toBe(first)
  expect(workflow(before.id)!.runs.filter(run => run.decision === 'Decline').map(run => run.id).sort()).toEqual([first, second].sort())
})

const withdrawals: Record<string, { reason: string; withdraw(member: AgentDraft): () => void }> = {
  'is archived': {
    reason: 'Reviewer is archived.',
    withdraw(member) {
      const archive = vi.spyOn(agents, 'archive')
      managed.archive(member)
      const restore = archive.mock.results[0]!.value as () => void
      return () => {
        restore()
        managed.configure(member, null, config)
      }
    },
  },
  'moves to another folder': {
    reason: 'Reviewer moved to another project.',
    withdraw(member) {
      const elsewhere = join(root, 'elsewhere')
      mkdirSync(elsewhere)
      managed.configure(member, token(member), { ...config, folder: elsewhere })
      // The connection its workflow keeps is no trigger of the agent in the project it moved to.
      expect(managed.eventTriggers(member).sources.filter(source => source.enabled)).toEqual([])
      expect(state(member).binding?.triggerCount).toBe(0)
      return () => managed.configure(member, token(member), config)
    },
  },
  'is no longer approved': {
    reason: 'Reviewer is not approved.',
    withdraw(member) {
      const { saved, prior } = agents.saveWithPrior(plan('Reviewer', 'Review with criteria nobody approved yet.'), member)
      managed.draftSaved(prior!, saved)
      return () => managed.configure(saved, token(saved), config)
    },
  },
  'turns screening on': {
    reason: 'Reviewer has screening on.',
    withdraw(member) {
      managed.configure(member, token(member), { ...config, slackCheck: { channelId: 'C0123456789', match: 'Find new releases' } })
      return () => managed.configure(member, token(member), config)
    },
  },
  'is paused with its project': {
    reason: 'Reviewer is paused with its project.',
    withdraw(member) {
      const pause = (value: string) => db.prepare("UPDATE managed_runs SET binding=json_set(binding, '$.pausedByFolder', json(?)) WHERE agent_id=?")
        .run(value, member.id)
      pause('true')
      return () => pause('false')
    },
  },
  'becomes the Calendar agent': {
    reason: 'Reviewer is unavailable.',
    withdraw(member) {
      setSetting(db, CALENDAR_KEY, member.id)
      return () => setSetting(db, CALENDAR_KEY, '')
    },
  },
}

it.each(Object.keys(withdrawals))('names the agent and the cause when a member %s, and is ready again once it is restored', async cause => {
  const roles = ['Source', 'Reviewer'].map(approve)
  const { id } = saveWorkflow('Review demand', roles)
  const owned = edges(id)
  const { reason, withdraw } = withdrawals[cause]!

  const restore = withdraw(latest(roles[1]!))

  expect(workflow(id)).toMatchObject({ id, ready: false, reason })
  expect(() => managed.workflows.run(id)).toThrow(reason)
  expect(edges(id)).toEqual(owned)

  restore()

  const restored = workflow(id)!
  expect(restored).toMatchObject({ id, ready: true })
  expect(restored.reason).toBeUndefined()
  expect(edges(id)).toEqual(owned)
  managed.start()
  await runToDecision(id, roles)
})

it('names the missing connection of a workflow whose connection is gone', () => {
  const roles = ['Source', 'Reviewer'].map(approve)
  const { id } = saveWorkflow('Review demand', roles)
  const [{ sub }] = edges(id) as { sub: string }[]

  eventBus(db).unsubscribe(sub)

  const reason = 'The connection from Source to Reviewer is missing.'
  expect(workflow(id)).toMatchObject({ ready: false, reason })
  expect(() => managed.workflows.run(id)).toThrow(reason)
})

it('archives a removed workflow with its decisions, frees its name and starts nothing for it again', async () => {
  const roles = ['Source', 'Reviewer'].map(approve)
  const [source, reviewer] = roles as [AgentDraft, AgentDraft]
  const api = managed.workflows
  const { id } = saveWorkflow('Review demand', roles)
  managed.start()
  const decided = await runToDecision(id, roles)
  const open = await runToReview(id, roles)
  expect(placement(open.runId)?.column).toBe('needs_you')
  const reviews = () => db.prepare('SELECT root, decision FROM workflow_reviews WHERE workflow_id=? ORDER BY rowid').all(id)
  const steps = () => db.prepare('SELECT count(*) AS n FROM workflow_steps WHERE workflow_id=?').get(id)!.n
  const kept = reviews()
  const recorded = steps()
  expect(kept).toEqual([{ root: decided, decision: 'Decline' }, { root: open.root, decision: null }])
  expect(recorded).toBe(4)
  expect(hasWorkflowReview(db, open.runId)).toBe(true)

  api.remove(id)

  expect(db.prepare('SELECT archived_at FROM managed_workflows WHERE id=?').get(id)).toEqual({ archived_at: clock })
  expect(reviews()).toEqual(kept)
  expect(steps()).toBe(recorded)
  expect(edges(id)).toEqual([])
  expect(subscriptions()).toEqual([])
  // Nothing lists it, asks for its decision or starts it.
  expect(api.list().workflows).toEqual([])
  expect(api.list([source.id, reviewer.id]).workflows).toEqual([])
  expect(api.pending(open.runId)).toEqual([])
  expect(hasWorkflowReview(db, open.runId)).toBe(false)
  expect(api.reviewers(reviewer.id)).toEqual([])
  expect(placement(open.runId)?.column).not.toBe('needs_you')
  expect(() => api.run(id)).toThrow(/no longer available/)
  expect(() => api.decide(id, open.root, 'Decline', '')).toThrow(/no longer available/)
  expect(() => api.remove(id)).toThrow(/no longer available/)
  // The decisions it recorded stay readable by its id.
  expect(api.earlier(id, open.root).runs).toMatchObject([{ id: decided, decision: 'Decline', note: 'Synthetic decision' }])

  clock++
  await managed.runNow(latest(source), token(source))
  clock++
  finish(state(source).runId!)
  await delivered()
  expect(steps()).toBe(recorded)
  expect(state(reviewer).history).toHaveLength(2)

  const again = saveWorkflow('Review demand', roles)
  expect(again.id).not.toBe(id)
  expect(again).toMatchObject({ ready: true, runs: [] })
  await runToDecision(again.id, roles)
  expect(steps()).toBe(recorded)
  expect(reviews()).toEqual(kept)
})

it('adds the archive column and its indexes in place to a database saved before workflows could be archived', () => {
  const columns = () => db.prepare('PRAGMA table_info(managed_workflows)').all().map(column => column.name)
  const indexes = () => db.prepare("SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='managed_workflows' AND sql IS NOT NULL ORDER BY name").all()
  const current = indexes()
  expect(current.map(index => [index.name, /WHERE archived_at IS NULL$/.test(String(index.sql))]))
    .toEqual([['idx_workflows_live_folder', true], ['idx_workflows_live_project', true], ['idx_workflows_live_reviewer', true]])
  db.prepare("INSERT INTO managed_workflows (id, name, reviewer, definition) VALUES ('earlier', 'Earlier chain', 'final', '{}')").run()
  // As saved earlier: both indexes covered every workflow, none covered the project folder and no column said which were archived.
  db.exec(`DROP INDEX idx_workflows_live_folder; DROP INDEX idx_workflows_live_project; DROP INDEX idx_workflows_live_reviewer;
    ALTER TABLE managed_workflows DROP COLUMN archived_at;
    CREATE INDEX idx_workflows_reviewer ON managed_workflows(reviewer);
    CREATE INDEX idx_workflows_project ON managed_workflows(project_id)`)
  expect(columns()).not.toContain('archived_at')

  migrate(db)

  expect(columns()).toContain('archived_at')
  expect(indexes()).toEqual(current)
  expect(db.prepare("SELECT name, archived_at FROM managed_workflows WHERE id='earlier'").get()).toEqual({ name: 'Earlier chain', archived_at: null })
})

it('connects the agents of a workflow again in the project they moved to and leaves its own connection alone', async () => {
  const roles = ['Source', 'Reviewer'].map(approve)
  const [source, reviewer] = roles as [AgentDraft, AgentDraft]
  const first = saveWorkflow('Review demand', roles)
  const elsewhere = join(root, 'elsewhere')
  mkdirSync(elsewhere)
  for (const role of roles) managed.configure(latest(role), token(role), { ...config, folder: elsewhere })
  // Whichever connection sorts first must not decide. Here the one the workflow keeps does.
  const kept = '0'
  db.prepare('UPDATE local_event_subscriptions SET id=? WHERE id=?').run(kept, (edges(first.id)[0] as { sub: string }).sub)
  db.prepare('UPDATE workflow_edges SET sub=? WHERE workflow_id=?').run(kept, first.id)
  const stale = subscriptions()
  expect(stale).toMatchObject([{ id: kept, source: source.id, target: reviewer.id }])
  const enabled = () => managed.eventTriggers(latest(reviewer)).sources.filter(item => item.enabled).map(item => item.id)
  const toggle = (on: boolean) => managed.setEventTrigger(latest(reviewer), token(reviewer), latest(source), on)

  // The window enables the pair where the agents are now.
  toggle(true)
  expect(enabled()).toEqual([source.id])
  expect(subscriptions()).toHaveLength(2)
  // Switching it off revokes that connection, never the one the workflow keeps.
  toggle(false)
  expect(enabled()).toEqual([])
  expect(subscriptions()).toEqual(stale)

  // A trigger approved through a session request is switched off the same way.
  const intent = { source: source.id, topic: 'agent.output.ready', action: 'agent.run' } as const
  managed.applyEvent(latest(reviewer), token(reviewer), managed.reviewEvent(latest(reviewer), intent, true, false))
  expect(enabled()).toEqual([source.id])
  toggle(false)
  expect(subscriptions()).toEqual(stale)

  // A new workflow of the same agents saves there and runs. The earlier one waits where it was saved.
  const second = saveWorkflow('Review demand again', roles)
  expect(second).toMatchObject({ ready: true })
  expect(workflow(first.id)).toMatchObject({ ready: false, reason: 'Source moved to another project.' })
  expect(edges(first.id)).toEqual([{ sub: kept, source: 0, target: 1 }])
  expect(subscriptions()).toHaveLength(2)
  managed.start()
  await runToDecision(second.id, roles)
  expect(workflow(first.id)!.runs).toEqual([])
})

it('refuses to revoke one connection of a workflow from the window and from a session request', () => {
  const roles = ['Source', 'Reviewer'].map(approve)
  const [source, reviewer] = roles as [AgentDraft, AgentDraft]
  const { id } = saveWorkflow('Review demand', roles)
  const owned = edges(id) as { sub: string }[]
  const refusal = 'This connection belongs to the workflow Review demand. Change the workflow instead.'
  const thrown = (act: () => unknown) => {
    try { act() } catch (error) { return (error as Error).message }
    return 'nothing thrown'
  }

  expect(thrown(() => managed.setEventTrigger(reviewer, token(reviewer), source, false))).toBe(refusal)
  expect(thrown(() => managed.setEventTrigger(reviewer, token(reviewer), source, true))).toBe(refusal)
  expect(thrown(() => managed.setEventTrigger(reviewer, token(reviewer), { id: 'subscription:' + owned[0]!.sub, revision: 0 }, false))).toBe(refusal)
  const intent = { source: source.id, topic: 'agent.output.ready', action: 'agent.run' } as const
  expect(thrown(() => managed.reviewEvent(reviewer, intent, false, false))).toBe(refusal)

  expect(edges(id)).toEqual(owned)
  expect(workflow(id)).toMatchObject({ ready: true })
  // A connection approved on its own is still revoked as before.
  const loose = approve('Loose receiver')
  managed.setEventTrigger(loose, token(loose), source, true)
  managed.setEventTrigger(loose, token(loose), source, false)
  expect(eventBus(db).subscriptions(loose.id)).toEqual([])
})

it('delivers a handoff already in flight to the new revision of its receiver', async () => {
  const roles = ['Source', 'Reviewer'].map(approve)
  const [source, reviewer] = roles as [AgentDraft, AgentDraft]
  const { id } = saveWorkflow('Review demand', roles)
  const receipts = () => eventBus(db).history(reviewer.id).map(({ state, reason }) => ({ state, reason }))
  clock++
  await managed.workflows.run(id)
  clock++
  finish(state(source).runId!, 'Source evidence\nRun complete.')
  expect(receipts()).toEqual([{ state: 'pending', reason: null }])

  managed.revise(reviewer, plan('Reviewer', 'Review against the second set of criteria.'))

  expect(receipts()).toEqual([{ state: 'pending', reason: null }])
  managed.start()
  await vi.waitFor(() => expect(state(reviewer).runId).toBeTruthy())
  const runId = state(reviewer).runId!
  const prompt = claude.callsOf('start').find(call => call.cfg.runId === runId)!.firstMessage
  expect(prompt).toContain('(revision 2)')
  expect(prompt).toContain('Review against the second set of criteria.')
  expect(prompt).toContain('Source evidence')
  expect(receipts()).toEqual([{ state: 'claimed', reason: null }])
  clock++
  finish(runId, 'Recommend a synthetic trial.\nRun complete.')
  expect(managed.workflows.pending(runId)).toMatchObject([{ id, runs: [{ state: 'review', brief: 'Recommend a synthetic trial.' }] }])
})

it('records why a workflow handoff failed and keeps the general line for other connections', async () => {
  const roles = ['Source', 'Reviewer'].map(approve)
  const [source, reviewer] = roles as [AgentDraft, AgentDraft]
  const loose = approve('Loose receiver')
  managed.setEventTrigger(loose, token(loose), source, true)
  const { id } = saveWorkflow('Review demand', roles)
  const receipt = (target: AgentDraft) => eventBus(db).history(target.id).map(({ state, reason }) => ({ state, reason }))
  clock++
  await managed.workflows.run(id)
  clock++
  finish(state(source).runId!)
  expect(receipt(reviewer)).toEqual([{ state: 'pending', reason: null }])
  expect(receipt(loose)).toEqual([{ state: 'pending', reason: null }])

  providerAvailable = false
  managed.start()
  await vi.waitFor(() => expect(eventBus(db).pending()).toEqual([]))

  expect(receipt(reviewer)).toEqual([{ state: 'failed', reason: 'The selected provider or model is unavailable. Review run settings.' }])
  expect(receipt(loose)).toEqual([{ state: 'failed', reason: GENERIC_FAILURE }])
  expect(managed.eventTriggers(latest(reviewer)).history).toMatchObject([
    { source: source.id, state: 'failed', reason: 'The selected provider or model is unavailable. Review run settings.' },
  ])
})

it.each([
  ['Synthetic refusal\u0007 token=synthetic-value-1234 ' + 'x'.repeat(600), /^Synthetic refusal token=\[redacted\] x+…$/],
  ['', /^Check the agents, their project and the source result\.$/],
])('keeps the reason of a failed workflow handoff masked, on one line and bounded (%#)', async (message, recorded) => {
  const roles = ['Source', 'Reviewer'].map(approve)
  const [source, reviewer] = roles as [AgentDraft, AgentDraft]
  const loose = approve('Loose receiver')
  managed.setEventTrigger(loose, token(loose), source, true)
  const { id } = saveWorkflow('Review demand', roles)
  clock++
  await managed.workflows.run(id)
  clock++
  finish(state(source).runId!)
  vi.spyOn(managed.workflows, 'prepare').mockImplementation(() => { throw new Error(message) })

  managed.start()
  await vi.waitFor(() => expect(eventBus(db).pending()).toEqual([]))

  const [owned] = eventBus(db).history(reviewer.id)
  expect(owned).toMatchObject({ state: 'failed', reason: expect.stringMatching(recorded) })
  expect(owned!.reason).not.toContain('synthetic-value-1234')
  expect(owned!.reason!.length).toBeLessThanOrEqual(500)
  expect(eventBus(db).history(loose.id)).toMatchObject([{ state: 'failed', reason: GENERIC_FAILURE }])
})

// Performance rule: a change event names its rows. A revision is work for the revised agent alone.
it.each([0, 12])('writes and announces only the revised agent with %i other workflows saved', others => {
  const roles = ['Source', 'Analyst', 'Reviewer'].map(approve)
  saveWorkflow('Review demand', roles)
  for (let i = 0; i < others; i++) saveWorkflow('Other chain ' + i, ['Other source ' + i, 'Other reviewer ' + i].map(approve))
  const member = roles[1]!
  const connected = subscriptions()
  onChange.mockClear()
  const run = vi.spyOn(StatementSync.prototype, 'run')
  const all = vi.spyOn(StatementSync.prototype, 'all')
  const get = vi.spyOn(StatementSync.prototype, 'get')
  const statements = (spy: typeof run | typeof all | typeof get) => spy.mock.contexts.map((statement, i) =>
    ({ sql: (statement as StatementSync).sourceSQL.replace(/\s+/g, ' '), args: spy.mock.calls[i]! as unknown[] }))

  managed.revise(member, plan('Analyst', 'Compare the synthetic notes with the second set of criteria.'))

  const writes = statements(run)
  const reads = [...statements(all), ...statements(get)]
  run.mockRestore()
  all.mockRestore()
  get.mockRestore()
  const bindings = writes.filter(write => /managed_runs/.test(write.sql))
  expect(bindings).toHaveLength(1)
  expect(bindings[0]!.args[0]).toBe(member.id)
  expect(writes.filter(write => /local_event_|workflow_|managed_workflows/.test(write.sql))).toEqual([])
  // One read says which of the member's connections a workflow owns, whatever else is saved.
  expect(reads.filter(read => /JOIN workflow_edges/.test(read.sql))).toHaveLength(1)
  expect(reads.filter(read => /FROM (workflow_edges|managed_workflows)/.test(read.sql))).toEqual([])
  expect(subscriptions()).toEqual(connected)
  expect(onChange.mock.calls).toEqual([[{ kind: 'portable', savedId: member.id }]])
})

it('reads the same rows for a revision review with 12 other workflows saved', () => {
  const roles = ['Source', 'Analyst', 'Reviewer'].map(approve)
  saveWorkflow('Review demand', roles)
  const member = roles[1]!
  const loose = approve('Loose receiver')
  managed.setEventTrigger(loose, token(loose), member, true)
  // What the window reads before a revision is saved: the connections it removes and the workflows that follow it.
  const review = () => {
    const all = vi.spyOn(StatementSync.prototype, 'all')
    const get = vi.spyOn(StatementSync.prototype, 'get')
    const shown = { removed: managed.revisionImpact(member.id), workflows: managed.revisionWorkflows(member.id) }
    const reads = [
      ...all.mock.contexts.map((statement, i) => ({ sql: (statement as StatementSync).sourceSQL, args: all.mock.calls[i]! as unknown[],
        rows: (all.mock.results[i]!.value as unknown[]).length })),
      ...get.mock.contexts.map((statement, i) => ({ sql: (statement as StatementSync).sourceSQL, args: get.mock.calls[i]! as unknown[], rows: 1 })),
    ]
    all.mockRestore()
    get.mockRestore()
    return { shown, reads }
  }

  const alone = review()
  for (let i = 0; i < 12; i++) saveWorkflow('Other chain ' + i, ['Other source ' + i, 'Other reviewer ' + i].map(approve))
  const crowded = review()

  expect(alone.shown).toMatchObject({ removed: [{ sourceName: 'Analyst', targetName: 'Loose receiver' }], workflows: ['Review demand'] })
  expect(crowded.shown).toEqual(alone.shown)
  expect(crowded.reads).toEqual(alone.reads)
  const linked = alone.reads.filter(read => /local_event_subscriptions/.test(read.sql))
  // The two connections a workflow owns and the agent's three, then the owned two again for the names. None lists a table.
  expect(linked.map(read => read.rows)).toEqual([2, 3, 0, 2])
  for (const read of linked) {
    const steps = db.prepare('EXPLAIN QUERY PLAN ' + read.sql).all(...read.args as Parameters<StatementSync['all']>).map(row => String(row.detail))
    expect(steps.join('\n')).not.toMatch(/SCAN/)
  }
})
