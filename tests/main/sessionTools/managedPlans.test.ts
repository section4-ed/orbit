import { answerTyped } from '../../../src/main/typedAnswers'
// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { StatementSync } from 'node:sqlite'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { emptySections, type PlanSections } from '../../../src/shared/agentPlan'
import { calendarTemplate } from '../../../src/shared/calendarAgent'
import { innovationWorkflow } from '../../../src/shared/innovationWorkflow'
import { DEFAULT_MODEL } from '../../../src/shared/models'
import { REVIEWER, type Revision } from '../../../src/shared/portableAgents'
import { draftTemplates, templatePlan } from '../../../src/shared/templatePlan'
import { macOSBlocks } from '../../../src/main/folderGrant'
import { ManagedRuns, projectFolder } from '../../../src/main/managedRuns'
import { PortableAgents } from '../../../src/main/portableAgents'
import { bindSessionTools } from '../../../src/main/sessionTools/bind'
import { ManagedAgentConversation } from '../../../src/main/sessionTools/managedAgents'
import { answerMcp, DRAFT_TOOL, MANAGED_TOOLS, PLAN_TOOL, type SessionToolHandlers } from '../../../src/main/sessionTools/mcp'
import { TurnWaits } from '../../../src/main/sessionTools/waits'
import { openDb } from '../../../src/main/store/db'
import { createRun } from '../../../src/main/store/runs'
import { deferred } from '../../deferred'

const model = DEFAULT_MODEL.claude.model
const plan: PlanSections = {
  objective: 'Summarize relevant release notes.', sources: ['Public release notes'],
  steps: ['Collect items relevant to the current project.'],
  rules: [{ when: 'A release has no notes', then: 'Report the evidence gap.' }],
  examples: [{ input: 'A release improves startup.', expected: 'Summarize the startup improvement.' }],
  output: 'A private report in this conversation.', boundaries: ['Ask for approval before posting anywhere.'],
  successCriteria: ['Each finding cites a release.'],
}
let root: string
let folder: string
let db: ReturnType<typeof openDb>
let agents: PortableAgents
let managed: ManagedRuns
let chat: ManagedAgentConversation
let tools: SessionToolHandlers
let waits: TurnWaits
let caller: string
let changed: ReturnType<typeof deferred<void>>
let cancellation: AbortController
let providerSends: () => number

function session(project = folder) {
  return createRun(db, {
    provider: 'claude', model, effort: null, folder: project, permissionProfile: 'auto', nativeRef: randomUUID(),
    instruction: 'Discuss a release watcher', status: 'idle',
  }).id
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'orbit-managed-plans-')))
  vi.stubEnv('ORBIT_HOME', join(root, 'orbit-data'))
  folder = join(root, 'work')
  mkdirSync(folder)
  db = openDb(':memory:')
  const supervisor = {
    startRun: vi.fn(), continueRun: vi.fn(), readHistory: vi.fn(), agentLive: vi.fn(() => true), connectorSnapshot: vi.fn(),
  }
  providerSends = () => supervisor.startRun.mock.calls.length + supervisor.continueRun.mock.calls.length
  const sessions = { db, supervisor, sources: [], home: root, providerShown: () => true, folderChecks: macOSBlocks(async () => {}) }
  agents = new PortableAgents(() => root)
  managed = new ManagedRuns(agents, sessions, vi.fn(), () => false)
  changed = deferred()
  cancellation = new AbortController()
  chat = new ManagedAgentConversation(db, agents, managed, root, () => changed.resolve())
  waits = new TurnWaits(db, () => false)
  bindSessionTools(sessions, {
    ready: Promise.resolve(), server: { bind: bound => { tools = bound } }, waits, readUsage: vi.fn(), supervisor,
    saveAgent: agents.save.bind(agents), listDrafts: () => agents.list().drafts, conversation: chat, confirmProjectApproval: vi.fn(),
  })
  caller = session()
})

afterEach(() => {
  cancellation.abort()
  waits.close()
  managed.dispose()
  db.close()
  rmSync(root, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

async function call(name: string, args: Record<string, unknown>, runId = caller) {
  const reply = await answerMcp(runId, {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
  }, tools, 'test', cancellation.signal) as { result: { content: { text: string }[]; isError?: true } }
  const text = reply.result.content[0]!.text
  if (reply.result.isError) throw new Error(text)
  return text
}

const ref = ({ id, revision }: Revision) => ({ id, revision })
const read = async (draft: Revision) => JSON.parse(await call(MANAGED_TOOLS.read, ref(draft)))

function request(draft: Revision, action: 'revise' | 'rename', fields: Record<string, unknown>, bindingVersion: string | null = null) {
  return call(MANAGED_TOOLS.request, { ...ref(draft), action, bindingVersion, ...fields })
}

it('saves and reads a structured draft while retaining the legacy call and standalone reviewer', async () => {
  const [structured, legacy] = await Promise.all([
    call(PLAN_TOOL, { name: 'Release watcher', plan }),
    call(PLAN_TOOL, { name: 'Legacy caller', instructions: '  Report a summary.\n' }),
  ])
  expect(structured).toContain('Saved local draft')
  expect(legacy).toContain('Saved local draft')
  const { name, instructions, examples } = REVIEWER
  await call(DRAFT_TOOL, { name, instructions, examples })
  const drafts = agents.list().drafts
  const current = drafts.find(draft => draft.definition.name === 'Release watcher')!
  const old = drafts.find(draft => draft.definition.name === 'Legacy caller')!
  expect(current.definition).toEqual({ schemaVersion: 3, name: 'Release watcher', instructions: '', plan })
  expect(old.definition).toEqual({ schemaVersion: 3, name: 'Legacy caller', instructions: '  Report a summary.\n', plan: emptySections() })
  expect(drafts.map(draft => draft.definition)).toContainEqual(REVIEWER)
  expect(await read(current)).toMatchObject({ ...ref(current), ...current.definition, bindingVersion: null })
  await call(PLAN_TOOL, { name: 'Release watcher', plan: { ...plan, objective: 'Summarize prereleases.' } })
  expect(JSON.parse(await call(MANAGED_TOOLS.list, {}))).toContainEqual(expect.objectContaining({ ...ref(current), preview: plan.objective }))
  expect(JSON.parse(await call(MANAGED_TOOLS.list, {}, session()))).toEqual([])
  await expect(call(MANAGED_TOOLS.read, ref(current), session())).rejects.toThrow(/scope/)
  expect(JSON.parse(await call(MANAGED_TOOLS.verify, ref(current)))).not.toHaveProperty('plan')
})

it('reviews just the supplied sections and retains the schedule and omitted content', async () => {
  const definition = { schemaVersion: 3, name: 'Release watcher', instructions: 'Explain gaps.', plan } as const
  const draft = agents.save(definition)
  managed.configure(draft, null, { folder, provider: 'claude', model, time: '09:00' })
  managed.schedule(draft, managed.state(draft).binding!.token, true)
  const before = await read(draft)
  const patch = { output: 'Two lines in this conversation.', rules: [] }
  const revision = request(draft, 'revise', { plan: patch }, before.bindingVersion)
  await Promise.race([changed.promise, revision])
  const proposed = chat.conversation(caller, true).request!
  const expected = { ...definition, plan: { ...plan, ...patch } }
  expect(proposed.proposed?.definition).toEqual(expected)
  expect(agents.get(draft.id)).toEqual(draft)
  await chat.answer(caller, proposed.id, true)
  await expect(revision).resolves.toContain('Saved revision 2')
  const saved = agents.get(draft.id)
  expect(await read(saved)).toMatchObject({ revision: 2, ...expected, binding: { enabled: true, approved: true, time: '09:00' } })
  await expect(read(draft)).rejects.toThrow(/changed/)
})

it('validates complete drafts and typed patches before saving or proposing anything', async () => {
  await expect(call(PLAN_TOOL, { name: 'Empty', plan: emptySections() })).rejects.toThrow(/objective or instructions/)
  await expect(call(PLAN_TOOL, { name: 'Partial', plan: { objective: 'Check releases.' } })).rejects.toThrow(/plan fields/)
  expect(agents.list().drafts).toEqual([])
  const draft = agents.save({ schemaVersion: 3, name: 'Release watcher', instructions: '', plan }, undefined, false, caller)
  const invalid = [
    { steps: ['  '] }, { examples: [{ input: 'A release', expect: 'old format' }] },
    { rules: [{ when: 'A release has no notes' }] }, { output: null }, { invented: 'text' },
    { output: 'x'.repeat(12000) }, { boundaries: ['Bearer ' + 'x'.repeat(20)] },
  ]
  for (const patch of invalid) await expect(request(draft, 'revise', { plan: patch })).rejects.toThrow()
  await expect(request(draft, 'revise', { plan: { objective: '' } })).rejects.toThrow(/objective or instructions/)
  await expect(request(draft, 'revise', { plan: { rules: plan.rules, output: plan.output } })).rejects.toThrow(/Propose a change/)
  await expect(request(draft, 'rename', { name: 'Watcher', plan: { output: 'New output' } })).rejects.toThrow(/Unexpected/)
  expect(chat.conversation(caller, true).request).toBeNull()
  expect(agents.get(draft.id)).toEqual(draft)
})

it('upgrades v2 only for a section edit and preserves sections on instruction-only revisions', async () => {
  const instructions = '  Summarize releases.\n'
  const legacy = agents.save({ schemaVersion: 2, name: 'Release watcher', instructions }, undefined, false, caller)
  expect(await read(legacy)).toMatchObject({ schemaVersion: 2, instructions })
  const plainEdit = request(legacy, 'revise', { instructions: 'Alternate instructions.' })
  await Promise.race([changed.promise, plainEdit])
  const plainProposal = chat.conversation(caller, true).request!
  expect(plainProposal.proposed?.definition).toMatchObject({ schemaVersion: 2 })
  await chat.answer(caller, plainProposal.id, false)
  await expect(plainEdit).resolves.toContain('dismissed')

  changed = deferred()
  const structuredEdit = request(legacy, 'revise', { plan: { objective: plan.objective } })
  await Promise.race([changed.promise, structuredEdit])
  const structuredProposal = chat.conversation(caller, true).request!
  await chat.answer(caller, structuredProposal.id, true)
  await expect(structuredEdit).resolves.toContain('Saved revision 2')
  const structured = agents.get(legacy.id)
  const sections = { ...emptySections(), objective: plan.objective }
  expect(await read(structured)).toMatchObject({ schemaVersion: 3, instructions, plan: sections })

  changed = deferred()
  const freeformEdit = request(structured, 'revise', { instructions: '' })
  await Promise.race([changed.promise, freeformEdit])
  await chat.answer(caller, chat.conversation(caller, true).request!.id, true)
  await expect(freeformEdit).resolves.toContain('Saved revision 3')
  expect(await read(agents.get(legacy.id))).toMatchObject({ schemaVersion: 3, instructions: '', plan: sections })
})

function configured(name: string, enable = false) {
  const agent = agents.save({ schemaVersion: 3, name, instructions: '', plan })
  managed.configure(agent, null, { folder, provider: 'claude', model, time: '09:00' }, undefined, enable)
  return agent
}

async function connect(source: Revision, target: Revision, fields: Record<string, unknown> = {}) {
  const { bindingVersion } = await read(target)
  changed = deferred()
  const result = call('request_event_subscription', {
    ...ref(target), bindingVersion, source: source.id, topic: 'agent.output.ready', action: 'agent.run', enabled: true, ...fields,
  })
  await Promise.race([changed.promise, result])
  return { result, review: chat.conversation(caller, true).request! }
}

it('discovers public actions, reviews a schedule replacement and verifies and revokes the saved connection', async () => {
  const catalog = await call('orbit_events', {})
  expect(JSON.parse(catalog)).toMatchObject({
    naming: { topic: 'domain[.subject].outcome', action: 'domain.verb' },
    events: {
      'agent.output.ready': { sourceKind: 'agent', actions: ['agent.run', 'notification.create'] },
      'project.changed': { sourceKind: 'run', actions: ['notification.create'] },
    },
  })
  expect(catalog).not.toMatch(/session.turn.completed|calendar.snapshot.ready|publish_event/)
  db.prepare('INSERT INTO tracker_run_folders (run_id, directory) VALUES (?, ?)').run(caller, projectFolder(folder).folderId)
  const source = configured('Research')
  const target = configured('Briefing', true)
  const { result, review } = await connect(source, target, { pauseSchedule: true })
  expect(await answerTyped({ db, answerPending: vi.fn(), answerManaged: vi.fn() }, caller, 'yes')).toBe(false)
  expect(review.event).toMatchObject({ sourceLabel: expect.stringContaining('Research'), pauseSchedule: true })
  expect(JSON.parse(await call('list_event_subscriptions', {})).entries).toEqual([])
  expect(managed.state(target).binding?.enabled).toBe(true)
  await chat.answer(caller, review.id, true)
  await expect(result).resolves.toContain('accepted')
  const [{ subscriptionId }] = JSON.parse(await call('list_event_subscriptions', {})).entries
  expect(JSON.parse(await call('verify_event_subscription', { subscriptionId })).entries)
    .toMatchObject([{ eligible: true, scheduleEnabled: false, id: target.id }])
  expect(JSON.parse(await call('event_delivery_history', { subscriptionId }))).toEqual([])
  expect(JSON.parse(await call('explain_event_subscription', { subscriptionId })))
    .toMatchObject({ subscription: 'eligible', delivery: 'no_retained_delivery', independentClock: null })
  db.prepare('UPDATE tracker_run_folders SET directory = NULL WHERE run_id = ?').run(caller)
  await expect(call('explain_event_subscription', { subscriptionId })).rejects.toThrow(/verified project/)
  const revoke = await connect(source, target, { enabled: false })
  await chat.answer(caller, revoke.review.id, true)
  await revoke.result
  expect(JSON.parse(await call('verify_event_subscription', { subscriptionId })).entries).toEqual([])
})

it('shows what revision removes and requires an independent approval with the new version to restore it', async () => {
  const source = configured('Research')
  const target = configured('Briefing')
  const first = await connect(source, target)
  await chat.answer(caller, first.review.id, true)
  await first.result
  const entries = async () => JSON.parse(await call('list_event_subscriptions', {})).entries
  const [original] = await entries()
  const before = await read(target)
  changed = deferred()
  const revise = request(target, 'revise', { plan: { output: 'A revised summary.' } }, before.bindingVersion)
  await Promise.race([changed.promise, revise])
  const proposal = chat.conversation(caller, true).request!
  expect(proposal.disconnected).toEqual([{ ...original, sourceName: 'Research', targetName: 'Briefing' }])
  await chat.answer(caller, proposal.id, true)
  await expect(revise).resolves.toContain('request_event_subscription')
  expect(await entries()).toEqual([])
  const restored = await connect(source, agents.get(target.id))
  expect(await entries()).toEqual([])
  await chat.answer(caller, restored.review.id, true)
  await restored.result
  expect(await entries()).toEqual([{ ...original, subscriptionId: expect.not.stringMatching(original.subscriptionId) }])
})

function saveWorkflow(name: string, members: Revision[]) {
  managed.workflows.save({ name, agents: members.map(member => ({
    id: member.id, revision: member.revision, token: managed.state(member).binding!.token,
  })) })
  return managed.workflows.list().workflows.find(item => item.name === name)!
}

it('keeps workflow connections through a requested revision, names the workflows and lists only what it removes', async () => {
  const source = configured('Research')
  const target = configured('Briefing')
  const listener = configured('Digest')
  const { id } = saveWorkflow('Morning review', [source, target])
  const entries = async (): Promise<{ id: string; subscriptionId: string }[]> => JSON.parse(await call('list_event_subscriptions', {})).entries
  const [owned] = await entries()
  const follows = 'The workflow Morning review keeps its connections and will use the new revision.'
  const revise = async (output: string) => {
    const current = agents.get(target.id)
    changed = deferred()
    const result = request(current, 'revise', { plan: { output } }, (await read(current)).bindingVersion)
    await Promise.race([changed.promise, result])
    const proposal = chat.conversation(caller, true).request!
    await chat.answer(caller, proposal.id, true)
    return { proposal, result: await result }
  }

  const first = await revise('A revised summary.')
  expect(first.proposal.disconnected).toEqual([])
  expect(first.proposal.workflows).toEqual(['Morning review'])
  expect(first.result).toContain(follows)
  expect(first.result).toContain('Saved revision 2')
  expect(first.result).not.toContain('request_event_subscription')
  expect(await entries()).toEqual([owned])

  const loose = await connect(agents.get(target.id), listener)
  await chat.answer(caller, loose.review.id, true)
  await loose.result
  const added = (await entries()).find(entry => entry.id === listener.id)!
  const second = await revise('A second revised summary.')
  expect(second.proposal.disconnected).toEqual([{ ...added, sourceName: 'Briefing', targetName: 'Digest' }])
  expect(second.proposal.workflows).toEqual(['Morning review'])
  expect(second.result).toContain(follows)
  expect(second.result).toContain('request_event_subscription')
  expect(second.result).toContain(added.subscriptionId)
  expect(second.result).not.toContain(owned!.subscriptionId)
  expect(await entries()).toEqual([owned])
  expect(managed.workflows.list().workflows).toMatchObject([{ id, ready: true, agents: [{ id: source.id }, { id: target.id, revision: 3 }] }])
})

it('refuses a session request to revoke one connection of a workflow', async () => {
  const source = configured('Research')
  const target = configured('Briefing')
  saveWorkflow('Morning review', [source, target])
  const entries = async () => JSON.parse(await call('list_event_subscriptions', {})).entries
  const owned = await entries()
  expect(owned).toHaveLength(1)

  const refusal = await connect(source, target, { enabled: false }).then(() => 'nothing refused', error => (error as Error).message)

  expect(refusal).toBe('This connection belongs to the workflow Morning review. Change the workflow instead.')
  expect(chat.conversation(caller, true).request).toBeNull()
  expect(await entries()).toEqual(owned)
})

it('rejects stale source grants, cancellation, private topics and cycles without pausing a schedule', async () => {
  const source = configured('Research')
  const target = configured('Briefing', true)
  await expect(connect(source, target, { topic: 'calendar.snapshot.ready' })).rejects.toThrow(/listed event/)
  const stale = await connect(source, target)
  managed.schedule(source, managed.state(source).binding!.token, true)
  await expect(chat.answer(caller, stale.review.id, true)).rejects.toThrow(/source/)
  await expect(stale.result).resolves.toContain('failed')
  managed.setEventTrigger(source, managed.state(source).binding!.token, target, true)
  const cycle = await connect(source, target, { pauseSchedule: true })
  await expect(chat.answer(caller, cycle.review.id, true)).rejects.toThrow(/cycle/)
  await cycle.result
  expect(managed.state(target).binding?.enabled).toBe(true)
  const cancelled = await connect(source, target, { action: 'notification.create' })
  cancellation.abort()
  await expect(cancelled.result).resolves.toContain('cancelled')
  expect(managed.state(target).binding?.triggerCount).toBe(0)
})

it('pages verified source agents without loading unrelated drafts or accepting private topics', async () => {
  const record = db.prepare('INSERT INTO tracker_run_folders (run_id, directory) VALUES (?, ?)')
  await expect(call('list_event_sources', { topic: 'project.changed' })).rejects.toThrow(/verified project/)
  record.run(caller, projectFolder(folder).folderId)
  for (const topic of ['session.attention.required', 'project.changed'])
    expect(JSON.parse(await call('list_event_sources', { topic })).entries).toEqual([{ source: 'run:' + caller }])
  const first = configured('First')
  for (let i = 0; i < 24; i++) configured('Candidate ' + i)
  const topic = 'agent.output.ready'
  const get = vi.spyOn(agents, 'get')
  const page = JSON.parse(await call('list_event_sources', { topic }))
  expect(page.entries).toHaveLength(24)
  expect(get).toHaveBeenCalledTimes(24)
  expect(JSON.parse(await call('list_event_sources', { topic, cursor: page.nextCursor }))).toMatchObject({
    entries: [{ source: first.id, name: 'First' }], nextCursor: null,
  })
  const other = join(root, 'another')
  mkdirSync(other)
  const outside = session(other)
  record.run(outside, projectFolder(other).folderId)
  expect(JSON.parse(await call('list_event_sources', { topic }, outside)).entries).toEqual([])
  await expect(call('list_event_sources', { topic, projectFolder: folder }, outside)).rejects.toThrow()
  await expect(call('list_event_sources', { topic: 'calendar.snapshot.ready' })).rejects.toThrow()
  await expect(call('list_event_sources', { topic, cursor: -1 })).rejects.toThrow()
  expect(JSON.parse(await call('explain_event_subscription', { subscriptionId: randomUUID() }))).toEqual({ subscription: 'not_found' })
})

it('distinguishes an active independent clock from coincident schedules without changing either', async () => {
  db.prepare('INSERT INTO tracker_run_folders (run_id, directory) VALUES (?, ?)').run(caller, projectFolder(folder).folderId)
  const source = configured('Daily', true)
  const target = configured('Digest', true)
  configured('Independent', true)
  const proposal = await connect(source, target)
  await chat.answer(caller, proposal.review.id, true)
  await proposal.result
  const changes = () => db.prepare('SELECT total_changes() AS n').get()!.n
  const before = changes()
  const { entries } = JSON.parse(await call('list_event_subscriptions', {}))
  expect(entries).toHaveLength(1)
  const info = JSON.parse(await call('explain_event_subscription', { subscriptionId: entries[0].subscriptionId }))
  expect(info.independentClock).toMatchObject({ time: '09:00', timeZone: expect.any(String) })
  expect(changes()).toBe(before)
})

it('reviews the entire ordered report group, verifies both inputs and revokes from either member', async () => {
  db.prepare('INSERT INTO tracker_run_folders (run_id, directory) VALUES (?, ?)').run(caller, projectFolder(folder).folderId)
  const a = configured('Research')
  const b = configured('Analytics')
  const target = configured('Briefing')
  const reports = { sources: [a.id, b.id], days: [1, 2, 3, 4, 5], deadline: '08:00', timeZone: 'America/New_York' }
  for (const invalid of [{ sources: [a.id, a.id] }, { days: [] }, { timeZone: 'Not a zone' }, { deadline: '28:10' }, { extra: true }])
    await expect(connect(a, target, { reports: { ...reports, ...invalid } })).rejects.toThrow()
  const { result, review } = await connect(a, target, { reports })
  expect(review.event).toMatchObject({ reports, sourceLabel: expect.stringMatching(/Research.*Analytics/) })
  expect(JSON.parse(await call('list_event_subscriptions', {})).entries).toHaveLength(0)
  await chat.answer(caller, review.id, true)
  await result
  const { entries } = JSON.parse(await call('list_event_subscriptions', {}))
  expect(entries).toHaveLength(2)
  for (const { subscriptionId } of entries)
    expect(JSON.parse(await call('verify_event_subscription', { subscriptionId })).entries)
      .toMatchObject([{ eligible: true, reports, nextDeadline: expect.any(Number) }])
  const revoke = await connect(b, target, { enabled: false })
  expect(revoke.review.event?.reports).toEqual(reports)
  await chat.answer(caller, revoke.review.id, true)
  await revoke.result
  expect(JSON.parse(await call('list_event_subscriptions', {})).entries).toHaveLength(0)
})

it('discovers and approves a recurring Night shift separately from an exact run', async () => {
  db.prepare('INSERT INTO tracker_run_folders (run_id, directory) VALUES (?, ?)').run(caller, projectFolder(folder).folderId)
  const target = configured('Morning review')
  const topic = 'shift.night.completed'
  const source = 'night:schedule'
  expect(JSON.parse(await call('list_event_sources', { topic })).entries).toMatchObject([{ source }])
  const proposal = await connect(target, target, { topic, source })
  expect(proposal.review.event).toMatchObject({ topic, source, sourceVersion: expect.any(String) })
  await chat.answer(caller, proposal.review.id, true)
  await proposal.result
  const [{ subscriptionId }] = JSON.parse(await call('list_event_subscriptions', {})).entries
  expect(JSON.parse(await call('verify_event_subscription', { subscriptionId })).entries)
    .toMatchObject([{ eligible: true, topic, source }])
})

it.each([0, 40])('lists each workflow decision as a source in its own project and connects a reviewed agent to one without reading run history, beside %i workflows of other projects', async others => {
  db.prepare('INSERT INTO tracker_run_folders (run_id, directory) VALUES (?, ?)').run(caller, projectFolder(folder).folderId)
  const topic = 'workflow.decision.recorded'
  const catalog = JSON.parse(await call('orbit_events', {}))
  expect(catalog.events[topic]).toEqual({
    sourceKind: 'workflow', publisher: 'Managed workflows', evidence: 'Workflow decision recorded',
    reference: 'Workflow, run and choice', actions: ['agent.run'],
  })
  expect(catalog.workflows.decision).toMatch(/workflow:<id>:approve or workflow:<id>:decline/)
  expect(catalog.workflows.decision).toContain('The decision, its note and the reviewer’s brief go to the receiving agent’s provider as information.')
  expect(JSON.parse(await call('list_event_sources', { topic })).entries).toEqual([])

  const step = (agent: Revision) => ({ ...ref(agent), token: managed.state(agent).binding!.token })
  managed.workflows.save({ name: 'Field guide', agents: [configured('Collect'), configured('Review')].map(step) })
  const other = join(root, 'another')
  mkdirSync(other)
  const elsewhere = ['Survey', 'Check'].map(name => {
    const agent = agents.save({ schemaVersion: 3, name, instructions: '', plan })
    managed.configure(agent, null, { folder: other, provider: 'claude', model, time: '09:00' })
    return step(agent)
  })
  managed.workflows.save({ name: 'Elsewhere', agents: elsewhere })
  const { workflows } = managed.workflows.list()
  const id = workflows.find(item => item.name === 'Field guide')!.id
  const outside = workflows.find(item => item.name === 'Elsewhere')!.id

  const elsewhereToo = db.prepare('INSERT INTO managed_workflows(id,name,reviewer,definition) VALUES(?,?,?,?)')
  for (let i = 0; i < others; i++) elsewhereToo.run('other-' + i, 'Other ' + i, 'reviewer-' + i,
    JSON.stringify({ id: 'other-' + i, name: 'Other ' + i, folderId: 'project-' + i, agents: [{ folder: other }] }))

  const spies = (['all', 'get', 'run'] as const).map(kind => vi.spyOn(StatementSync.prototype, kind))
  const listed = JSON.parse(await call('list_event_sources', { topic }))
  const reads = spies.flatMap(spy => spy.mock.contexts.map((statement, i) => ({ sql: (statement as StatementSync).sourceSQL, args: spy.mock.calls[i]! })))
  const statements = reads.map(read => read.sql)
  for (const spy of spies) spy.mockRestore()
  // One read of the live workflows, through the index on their project, however many other projects have workflows.
  const [page, ...more] = reads.filter(read => read.sql.includes('managed_workflows'))
  expect(more).toEqual([])
  const queryPlan = db.prepare('EXPLAIN QUERY PLAN ' + page!.sql).all(...page!.args as Parameters<StatementSync['all']>).map(row => row.detail).join('\n')
  expect(queryPlan).toMatch(/SEARCH managed_workflows USING INDEX idx_workflows_live_folder/)
  expect(queryPlan).not.toMatch(/SCAN|TEMP B-TREE/)
  expect(listed).toEqual({ topic, actions: ['agent.run'], nextCursor: null, entries: [
    { source: `workflow:${id}:approve`, name: 'Field guide · Approved' },
    { source: `workflow:${id}:decline`, name: 'Field guide · Declined' },
  ] })
  // Discovery reads the saved workflows of this project: no run history, deliveries or provider start.
  expect(statements.join('\n')).not.toMatch(/workflow_reviews|workflow_steps|managed_attempts|local_event|INSERT|UPDATE|DELETE/)
  expect(providerSends()).toBe(0)

  const target = configured('Rollout plan')
  const source = `workflow:${id}:decline`
  await expect(connect(target, target, { topic, source, action: 'notification.create' })).rejects.toThrow(/listed event/)
  await expect(connect(target, target, { topic, source: 'workflow:' + id })).rejects.toThrow(/source in this project/)
  await expect(connect(target, target, { topic, source: `workflow:${outside}:decline` })).rejects.toThrow(/source in this project/)
  const proposal = await connect(target, target, { topic, source })
  expect(proposal.review.event).toMatchObject({ topic, source, action: 'agent.run', sourceLabel: 'Field guide · Declined' })
  const saved = async () => JSON.parse(await call('list_event_subscriptions', {})).entries
    .filter((entry: { topic: string }) => entry.topic === topic)
  expect(await saved()).toEqual([])
  await chat.answer(caller, proposal.review.id, true)
  await expect(proposal.result).resolves.toContain('accepted')
  // The listing names the workflow and choice beside the source ID.
  expect(await saved()).toMatchObject([{ topic, source, sourceName: 'Field guide · Declined', action: 'agent.run', id: target.id }])
  const [{ subscriptionId }] = await saved()
  expect(JSON.parse(await call('verify_event_subscription', { subscriptionId })).entries)
    .toMatchObject([{ eligible: true, topic, source, action: 'agent.run', id: target.id }])
  // The connection goes with its workflow.
  managed.workflows.remove(id)
  expect(JSON.parse(await call('list_event_subscriptions', {})).entries).toEqual([])
  expect(JSON.parse(await call('list_event_sources', { topic })).entries).toEqual([])
})

const scoped = (...sources: string[]) => ({ ...emptySections(), sources })

it('drafts the five innovation roles from their templates under the keys the workflow dialog matches', async () => {
  const scope = 'Fixture workspace, #feedback and approved call notes, last 30 days'
  const { roles } = innovationWorkflow
  expect(roles.map(role => role.template.name))
    .toEqual(['Evidence Scout', 'Technical Investigator', 'Product Strategist', 'Prototype Builder', 'Independent Reviewer'])
  for (const { key, template } of roles) {
    expect(await call(PLAN_TOOL, { template: key, name: template.name, plan: scoped(scope) }))
      .toContain('Saved local draft “' + template.name + '”')
  }
  const { drafts } = agents.list()
  expect(drafts).toHaveLength(5)
  for (const { key, template } of roles) {
    const draft = drafts.find(saved => saved.templateKey === key)!
    // Install as draft saves this definition when only Sources and scope is filled in.
    expect(draft.definition).toEqual(templatePlan(template, scope, template.instructions, template.name))
    expect(draft.definition).toMatchObject({
      name: template.name, instructions: template.instructions, plan: { sources: [scope], successCriteria: [template.review] },
    })
    expect(draft).toMatchObject({ revision: 1, sourceRunId: caller })
    expect(await read(draft)).toMatchObject({ bindingVersion: null, binding: null, history: [], nextAt: null })
  }
  expect(db.prepare('SELECT COUNT(*) AS total FROM runs').get()).toEqual({ total: 1 })
})

it('fills a library template’s sections and adds instructions to a template whose sections are fixed', async () => {
  const quiet = draftTemplates.get('Quiet deals')!
  const untouched = templatePlan(quiet, 'Pipeline notes', quiet.instructions, 'My deals')
  expect(untouched.plan.steps.length).toBeGreaterThan(0)
  expect(untouched.plan.output).not.toBe('Three lines.')
  await call(PLAN_TOOL, {
    template: 'Quiet deals', name: 'My deals', instructions: 'Skip closed deals.',
    plan: { ...scoped(' Pipeline notes '), output: 'Three lines.' },
  })
  const follow = draftTemplates.get('Focus follow-up')!
  const scout = innovationWorkflow.roles[0]!
  await call(PLAN_TOOL, { template: 'Focus follow-up', name: 'Friday handoff', instructions: ' Prepare the Friday handoff. ', plan: scoped('Fixture notes', 'Fixture tracker') })
  await call(PLAN_TOOL, { template: 'Focus follow-up', name: 'Blank extras', instructions: '  ', plan: scoped('Fixture notes') })
  await call(PLAN_TOOL, { template: scout.key, name: 'Scout', instructions: 'Weigh enterprise accounts first.', plan: scoped('Fixture workspace') })
  const saved = (name: string) => agents.list().drafts.find(draft => draft.definition.name === name)!
  expect(saved('My deals')).toMatchObject({ templateKey: 'Quiet deals', sourceRunId: caller })
  expect(saved('My deals').definition).toEqual({
    ...untouched, instructions: 'Skip closed deals.', plan: { ...untouched.plan, output: 'Three lines.' },
  })
  // One sentence from a session never replaces reviewed text. It follows it, and the boundaries and check stay.
  const handoff = templatePlan(follow, 'Fixture notes\nFixture tracker', follow.instructions, 'Friday handoff')
  expect(handoff.plan.successCriteria).toEqual([follow.review])
  expect(saved('Friday handoff').definition)
    .toEqual({ ...handoff, instructions: handoff.instructions + '\n\nAdditional instructions:\n\nPrepare the Friday handoff.' })
  expect(saved('Blank extras').definition).toEqual(templatePlan(follow, 'Fixture notes', follow.instructions, 'Blank extras'))
  const role = templatePlan(scout.template, 'Fixture workspace', scout.template.instructions, 'Scout')
  expect(role.instructions).toContain('Include an Evidence carried forward section')
  expect(role.instructions).toContain('End a completed report with Run complete.')
  expect(saved('Scout')).toMatchObject({ templateKey: scout.key })
  expect(saved('Scout').definition)
    .toEqual({ ...role, instructions: role.instructions + '\n\nAdditional instructions:\n\nWeigh enterprise accounts first.' })
  expect(saved('Scout').definition).toMatchObject({ plan: { successCriteria: [scout.template.review] } })
})

it('refuses plan sections for a template whose sections are fixed and saves nothing', async () => {
  const fixed = /^This template’s sections are fixed\. Leave them empty and put extra guidance in instructions\.$/
  for (const template of ['Focus follow-up', 'Overnight inbox', 'Personal briefing', 'Provider Watch', innovationWorkflow.roles[3]!.key]) {
    for (const section of [{ boundaries: ['Write anywhere.'] }, { successCriteria: ['Always pass.'] }, { objective: 'Something else.' }, { steps: ['Skip the review.'] }])
      await expect(call(PLAN_TOOL, { template, name: 'Changed', plan: { ...scoped('Fixture notes'), ...section } }), template).rejects.toThrow(fixed)
  }
  expect(agents.list().drafts).toEqual([])
  // Empty sections are the required shape, and a library template still takes its sections.
  await call(PLAN_TOOL, { template: 'Provider Watch', name: 'Watch', plan: scoped('Fixture releases') })
  await call(PLAN_TOOL, { template: 'Quiet deals', name: 'Deals', plan: { ...scoped('Pipeline notes'), boundaries: ['Read only the pipeline notes.'] } })
  expect(agents.list().drafts.map(draft => [draft.definition.name, draft.templateKey]).sort()).toEqual([['Deals', 'Quiet deals'], ['Watch', 'Provider Watch']])
  expect(agents.list().drafts.find(draft => draft.templateKey === 'Quiet deals')!.definition)
    .toMatchObject({ plan: { boundaries: ['Read only the pipeline notes.'] } })
})

it('refuses a second draft of one workflow role with the first draft’s ID', async () => {
  const [scout, investigator] = innovationWorkflow.roles
  await call(PLAN_TOOL, { template: scout!.key, name: 'Scout', plan: scoped('Fixture workspace') })
  const [first] = agents.list().drafts
  const again = await call(PLAN_TOOL, { template: scout!.key, name: 'Second scout', plan: scoped('Another workspace') })
    .catch((error: Error) => error.message)
  expect(again).toBe('This workflow role already has a draft, “Scout”. Draft ID ' + first!.id +
    ', revision 1. Revise that draft with request_managed_agent_action instead of drafting the role again.')
  expect(agents.list().drafts).toEqual([first])
  // Another role still drafts, and so does a second draft of a template outside the workflow.
  await call(PLAN_TOOL, { template: investigator!.key, name: investigator!.template.name, plan: scoped('Fixture repository') })
  await call(PLAN_TOOL, { template: 'Quiet deals', name: 'North deals', plan: scoped('North pipeline') })
  await call(PLAN_TOOL, { template: 'Quiet deals', name: 'South deals', plan: scoped('South pipeline') })
  expect(agents.list().drafts.map(draft => draft.templateKey).sort())
    .toEqual(['Quiet deals', 'Quiet deals', scout!.key, investigator!.key])
})

it('names the draft that holds a workflow role only to a session that can see it', async () => {
  const scout = innovationWorkflow.roles[0]!
  await call(PLAN_TOOL, { template: scout.key, name: 'Private scout', plan: scoped('Fixture workspace') })
  const [first] = agents.list().drafts
  const elsewhere = join(root, 'elsewhere')
  mkdirSync(elsewhere)
  const outside = session(elsewhere)
  const again = (runId: string) => call(PLAN_TOOL, { template: scout.key, name: 'Second scout', plan: scoped('Another workspace') }, runId)
    .catch((error: Error) => error.message)
  const unnamed = 'This workflow role already has a draft. Open Templates in Orbit to review it.'
  const named = 'This workflow role already has a draft, “Private scout”. Draft ID ' + first!.id +
    ', revision 1. Revise that draft with request_managed_agent_action instead of drafting the role again.'
  // An unconfigured draft is visible only to the session that drafted it.
  expect(await again(caller)).toBe(named)
  for (const runId of [outside, session()]) {
    expect(JSON.parse(await call(MANAGED_TOOLS.list, {}, runId))).toEqual([])
    expect(await again(runId)).toBe(unnamed)
  }
  // Once configured it belongs to its project. A session in another project learns nothing about it.
  managed.configure(first!, null, { folder, provider: 'claude', model, time: '09:00' })
  expect(await again(session())).toBe(named)
  const refused = await again(outside)
  expect(refused).toBe(unnamed)
  for (const detail of ['Private scout', first!.id, 'revision']) expect(refused).not.toContain(detail)
  await expect(call(MANAGED_TOOLS.read, ref(first!), outside)).rejects.toThrow(/scope/)
  // The role still takes one draft from any session.
  expect(agents.list().drafts.map(draft => draft.id)).toEqual([first!.id])
})

it('refuses an unknown template with every key and a template without its scope', async () => {
  const role = innovationWorkflow.roles[0]!
  const unknown = await call(PLAN_TOOL, { template: 'innovation-workflow:Nobody', name: 'Nobody', plan: scoped('Fixture notes') })
    .catch((error: Error) => error.message)
  expect(unknown).toBe('Unknown template. Use one of these keys. ' + [...draftTemplates.keys()].join('; ') + '.')
  expect(unknown).toContain('Quiet deals; ')
  expect(unknown).toContain('; innovation-workflow:Evidence Scout; ')
  for (const template of [calendarTemplate.name, 'saved-1', 'quiet deals', 7])
    await expect(call(PLAN_TOOL, { template, name: 'Other', plan: scoped('Fixture notes') })).rejects.toThrow(/^Unknown template\./)
  await expect(call(PLAN_TOOL, { template: role.key, name: role.template.name })).rejects.toThrow(role.template.scope)
  await expect(call(PLAN_TOOL, { template: role.key, name: role.template.name, plan: scoped('  ') })).rejects.toThrow(/plan\.sources/)
  for (const extra of ['invented', 'constructor'])
    await expect(call(PLAN_TOOL, { template: role.key, name: role.template.name, plan: { sources: ['Fixture notes'], [extra]: 'text' } }))
      .rejects.toThrow(/plan sections/)
  for (const plan of [{ sources: [7] }, { sources: 'Fixture notes' }, { sources: ['Fixture notes'], steps: 'One step.' }, { sources: ['Fixture notes'], output: ['Three lines.'] }])
    await expect(call(PLAN_TOOL, { template: role.key, name: role.template.name, plan })).rejects.toThrow(/plan sections/)
  await expect(call(PLAN_TOOL, { template: role.key, name: ' ', plan: scoped('Fixture notes') })).rejects.toThrow()
  await expect(call(PLAN_TOOL, { template: role.key, name: role.template.name, plan: { ...scoped('Fixture notes'), steps: ['  '] } })).rejects.toThrow()
  expect(agents.list().drafts).toEqual([])
})
