// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { emptySections, type PlanSections } from '../../../src/shared/agentPlan'
import { DEFAULT_MODEL } from '../../../src/shared/models'
import { REVIEWER, type Revision } from '../../../src/shared/portableAgents'
import { macOSBlocks } from '../../../src/main/folderGrant'
import { ManagedRuns } from '../../../src/main/managedRuns'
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
  const sessions = { db, supervisor, sources: [], home: root, providerShown: () => true, folderChecks: macOSBlocks(async () => {}) }
  agents = new PortableAgents(() => root)
  managed = new ManagedRuns(agents, sessions, vi.fn(), () => false)
  changed = deferred()
  cancellation = new AbortController()
  chat = new ManagedAgentConversation(db, agents, managed, root, () => changed.resolve())
  waits = new TurnWaits(db, () => false)
  bindSessionTools(sessions, {
    ready: Promise.resolve(), server: { bind: bound => { tools = bound } }, waits, readUsage: vi.fn(), supervisor,
    saveAgent: agents.save.bind(agents), conversation: chat, confirmProjectApproval: vi.fn(),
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
