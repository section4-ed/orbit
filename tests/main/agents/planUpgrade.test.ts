// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { isPlanUpgradeRun, planUpgradeReport, upgradeManagedPlans } from '../../../src/main/agents/planUpgrade'
import { answerPlan, planUpgradeStatus, recoverPlanHandoffs, reviewPlan } from '../../../src/main/agents/instructionUpgrade'
import type { Housekeeper } from '../../../src/main/housekeeping'
import { calendarPlan } from '../../../src/shared/calendarAgent'
import { createManagedRuntime } from '../../../src/main/agents/runtime'
import { macOSBlocks } from '../../../src/main/folderGrant'
import { ManagedRuns } from '../../../src/main/managedRuns'
import { boardRows } from '../../../src/main/outside/file'
import { PortableAgents } from '../../../src/main/portableAgents'
import { sessionThread, type SessionsDeps } from '../../../src/main/sessions'
import { setSetting } from '../../../src/main/store/settings'
import { CALENDAR_KEY } from '../../../src/main/agents/calendar'
import { openDb, stmt } from '../../../src/main/store/db'
import { getRun, runNotices } from '../../../src/main/store/runs'
import { asStructured } from '../../../src/shared/agentPlan'
import { DEFAULT_MODEL } from '../../../src/shared/models'
import { REVIEWER, type AgentPlan } from '../../../src/shared/portableAgents'
import { sessionPlacement } from '../../../src/shared/outside'

const plan = {
  schemaVersion: 2, name: 'Synthetic release check', instructions: '  Keep this indentation.\r\n\n\tAnd this line.  \n',
} as const satisfies AgentPlan
let home: string
let db: ReturnType<typeof openDb>
let agents: PortableAgents
const changed = vi.fn()
const startRun = vi.fn()
const continueRun = vi.fn()
const readHistory = vi.fn()
const sessions = (providerShown = () => false): SessionsDeps => ({
  db, supervisor: { startRun, continueRun, readHistory }, sources: [], home, folderChecks: macOSBlocks(), providerShown,
})
const upgrade = () => upgradeManagedPlans({ db, agents, stopped: () => false, providerShown: () => false, changed })
const draftPath = (id: string, file = 'definition.json') => join(home, 'agents', id, file)
const reopen = () => {
  db.close()
  db = openDb(join(home, 'orbit.db'))
  agents = new PortableAgents(() => home)
}
const investigation = () => {
  const rows = stmt(db, 'SELECT id FROM runs WHERE title = ?').all('Orbit Managed plan upgrade') as { id: string }[]
  expect(rows).toHaveLength(1)
  const run = getRun(db, rows[0].id)!
  expect(isPlanUpgradeRun(db, run)).toBe(true)
  return run
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'orbit-plan-upgrade-'))
  db = openDb(join(home, 'orbit.db'))
  agents = new PortableAgents(() => home)
  vi.clearAllMocks()
})

afterEach(() => {
  db.close()
  rmSync(home, { recursive: true, force: true })
})

it('keeps exact instructions, revisions, approved scheduling and history while recording one visible local session', async () => {
  const first = agents.save({ ...plan, instructions: 'An earlier revision.' }, undefined, false, randomUUID())
  const current = agents.save(plan, first)
  const unconfigured = agents.save(plan)
  const previousBytes = readFileSync(draftPath(current.id, '1.json'))
  const standalone = agents.save(REVIEWER)
  const imported = agents.save(plan, undefined, true)
  const archived = agents.save(plan)
  agents.archive(archived)
  const archivedPath = draftPath('archived-' + archived.id)
  const archivedBytes = readFileSync(archivedPath)

  const managed = new ManagedRuns(agents, sessions(() => true), vi.fn(), () => false)
  managed.configure(current, null, { provider: 'claude', model: DEFAULT_MODEL.claude.model, folder: home, time: '09:15' }, undefined, true)
  const binding = () => stmt(db, 'SELECT * FROM managed_runs WHERE agent_id = ?').get(current.id)
  const attempts = () => stmt(db, 'SELECT * FROM managed_attempts WHERE agent_id = ?').all(current.id)
  stmt(db, `INSERT INTO managed_attempts(id, agent_id, folder, at, trigger, outcome)
    VALUES (?, ?, ?, ?, 'scheduled', 'completed')`).run(randomUUID(), current.id, home, 1)
  const previousBinding = binding()
  const previousAttempts = attempts()
  const originalState = managed.state(current)

  await upgrade()

  expect(agents.get(current.id)).toEqual({ ...current, definition: asStructured(plan) })
  expect(agents.get(unconfigured.id)).toEqual({ ...unconfigured, definition: asStructured(plan) })
  expect(readFileSync(draftPath(current.id, '1.json'))).toEqual(previousBytes)
  expect(agents.history(current.id)).toEqual([agents.get(current.id), first])
  expect(agents.get(standalone.id)).toEqual(standalone)
  expect(agents.get(imported.id)).toEqual(imported)
  expect(readFileSync(archivedPath)).toEqual(archivedBytes)
  expect(binding()).toEqual(previousBinding)
  expect(attempts()).toEqual(previousAttempts)
  expect(managed.state(current)).toEqual(originalState)

  const run = investigation()
  expect(run).toMatchObject({ status: 'completed', nativeRef: null, hasOutput: true })
  const view = await sessionThread(sessions(), { type: 'run', id: run.id }, { probe: false })
  expect(view).toMatchObject({ planUpgrade: true, shell: false, folder: null })
  expect(view.thread?.items).toEqual(runNotices(db, run.id))
  expect(runNotices(db, run.id)).toEqual([expect.objectContaining({ text: expect.stringContaining('Upgraded 2 local managed agents') })])
  const [card] = boardRows(db, [], { only: 'runs', runIds: [run.id] })
  expect(sessionPlacement(card, Date.now())).toMatchObject({ column: 'recent', unseen: true })
  expect(changed.mock.calls.filter(([event]) => event.kind === 'sessions')).toEqual([[{ kind: 'sessions', runIds: [run.id] }]])
  expect(changed.mock.calls.filter(([event]) => event.kind === 'portable')).toHaveLength(0)
  expect(startRun).not.toHaveBeenCalled()
  expect(continueRun).not.toHaveBeenCalled()
  expect(readHistory).not.toHaveBeenCalled()

  reopen()
  const scan = vi.spyOn(agents, 'planUpgradeCandidates')
  const convert = vi.spyOn(agents, 'upgradePlan')
  changed.mockClear()
  await upgrade()
  expect(investigation().id).toBe(run.id)
  expect(runNotices(db, run.id)).toHaveLength(1)
  expect(scan).not.toHaveBeenCalled()
  expect(convert).not.toHaveBeenCalled()
  expect(changed).not.toHaveBeenCalled()
})

it('recovers a committed file after the checkpoint fails, without counting an existing structured draft', async () => {
  const pending = agents.save(plan)
  agents.save(asStructured(plan))
  let checks = 0
  await upgradeManagedPlans({ db, agents, stopped: () => ++checks > 1, changed })
  db.exec(`CREATE TRIGGER interrupt_upgrade BEFORE UPDATE OF state ON managed_plan_upgrade_drafts
    WHEN OLD.revision IS NOT NULL BEGIN SELECT RAISE(ABORT, 'synthetic interruption'); END;`)
  await expect(upgrade()).rejects.toThrow('synthetic interruption')
  expect(agents.get(pending.id).definition).toEqual(asStructured(plan))
  expect(stmt(db, 'SELECT id FROM runs').all()).toEqual([])

  db.exec('DROP TRIGGER interrupt_upgrade')
  reopen()
  await upgrade()
  expect(runNotices(db, investigation().id)).toEqual([
    expect.objectContaining({ text: expect.stringContaining('Upgraded one local managed agent') }),
  ])
})

it('publishes the notice and investigation atomically and skips profiles with nothing to migrate', async () => {
  agents.save(REVIEWER)
  agents.save(asStructured(plan))
  await upgrade()
  expect(stmt(db, 'SELECT id FROM runs').all()).toEqual([])
  expect(stmt(db, 'SELECT id FROM session_notices').all()).toEqual([])

  db.close()
  db = openDb(join(home, 'retry.db'))
  const draft = agents.save(plan)
  db.exec(`CREATE TRIGGER interrupt_report BEFORE INSERT ON session_notices
    BEGIN SELECT RAISE(ABORT, 'synthetic notice failure'); END;`)
  await expect(upgrade()).rejects.toThrow('synthetic notice failure')
  expect(agents.get(draft.id).definition).toEqual(asStructured(plan))
  expect(stmt(db, 'SELECT id FROM runs').all()).toEqual([])

  db.exec('DROP TRIGGER interrupt_report')
  await upgrade()
  const run = investigation()
  expect(runNotices(db, run.id)).toHaveLength(1)
  expect(stmt(db, 'SELECT link FROM session_notices').all()).toEqual([{ link: 'run:' + run.id }])
})

it('surfaces redacted failures and retries only failed records on the next launch', async () => {
  const corrupt = agents.save(plan)
  const healthy = agents.save(plan)
  const original = readFileSync(draftPath(corrupt.id))
  writeFileSync(draftPath(corrupt.id), 'Synthetic private value in invalid JSON')
  await upgrade()

  const run = investigation()
  expect(run.status).toBe('failed')
  const session = await sessionThread(sessions(), { type: 'run', id: run.id }, { probe: false })
  expect(session.thread?.items).toEqual([
    expect.objectContaining({ kind: 'notice', text: expect.stringContaining('One local agent definition could not be read or upgraded.') }),
  ])
  expect(session.planUpgradeIssues).toEqual([expect.stringContaining(corrupt.id.slice(0, 8))])
  expect(runNotices(db, run.id)[0].text).not.toContain(corrupt.id.slice(0, 8))
  expect(planUpgradeReport(db, run.id)).toContain('Invalid JSON')
  expect(planUpgradeReport(db, run.id)).not.toContain(corrupt.id.slice(0, 8))
  const body = String(stmt(db, 'SELECT body FROM session_notices').get()?.body)
  expect(body).toContain('One local agent definition could not be read or upgraded.')
  for (const privateValue of [corrupt.id, healthy.id, home, plan.name, plan.instructions, 'Synthetic private value']) {
    expect(body).not.toContain(privateValue)
  }
  expect(agents.get(healthy.id).definition).toEqual(asStructured(plan))

  writeFileSync(draftPath(corrupt.id), original)
  reopen()
  const scan = vi.spyOn(agents, 'planUpgradeCandidates')
  const convert = vi.spyOn(agents, 'upgradePlan')
  await upgrade()
  expect(scan).not.toHaveBeenCalled()
  expect(convert).toHaveBeenCalledExactlyOnceWith(corrupt.id, null, expect.any(Function))
  expect(investigation()).toMatchObject({ id: run.id, status: 'completed', error: null })
  expect(runNotices(db, run.id)).toHaveLength(2)
  expect(agents.get(corrupt.id).definition).toEqual(asStructured(plan))
})

it('waits for the initial library and refreshes local diagnostics even when the failure counts stay the same', async () => {
  const [a, b, c] = [agents.save(plan), agents.save(plan), agents.save(plan)]
  renameSync(join(home, 'agents'), join(home, 'away'))
  await upgrade()
  expect(stmt(db, 'SELECT id FROM runs').all()).toEqual([])
  renameSync(join(home, 'away'), join(home, 'agents'))
  writeFileSync(draftPath(a.id), '{')
  writeFileSync(draftPath(b.id), '{}')
  writeFileSync(draftPath(c.id), '{')
  await upgrade()
  const run = investigation()
  const read = async () => (await sessionThread(sessions(), { type: 'run', id: run.id }, { probe: false }))
    .planUpgradeIssues?.find(issue => issue.startsWith(c.id.slice(0, 8)))
  expect(await read()).toContain('Invalid JSON')
  writeFileSync(draftPath(c.id), '{}')
  reopen()
  changed.mockClear()
  await upgrade()
  expect(changed).toHaveBeenCalledExactlyOnceWith({ kind: 'thread', key: 'run:' + run.id })
  expect(await read()).toContain('validate the draft')
  changed.mockClear()
  await upgrade()
  expect(changed).not.toHaveBeenCalled()
  expect(runNotices(db, run.id)).toHaveLength(1)
})

it('distinguishes a missing library after inventory from an archived candidate', async () => {
  const draft = agents.save(plan)
  const archived = agents.save(plan)
  let checks = 0
  await upgradeManagedPlans({ db, agents, stopped: () => ++checks > 1, changed })
  agents.archive(archived)
  renameSync(join(home, 'agents'), join(home, 'away'))
  reopen()
  await upgrade()
  const run = investigation()
  expect(run.status).toBe('failed')
  renameSync(join(home, 'away'), join(home, 'agents'))
  reopen()
  await upgrade()
  expect(investigation()).toMatchObject({ id: run.id, status: 'completed' })
  expect(agents.get(draft.id).definition).toEqual(asStructured(plan))
  expect(agents.archivedIds().has(archived.id)).toBe(true)
})

it('reports an unavailable agent folder, then updates the same session when it is accessible', async () => {
  const draft = agents.save(plan)
  chmodSync(join(home, 'agents'), 0o755)
  await upgrade()
  const run = investigation()
  expect(run.status).toBe('failed')
  expect(runNotices(db, run.id).at(-1)).toMatchObject({ text: expect.stringContaining('could not read its local agent folder') })

  chmodSync(join(home, 'agents'), 0o700)
  reopen()
  await upgrade()
  expect(investigation()).toMatchObject({ id: run.id, status: 'completed' })
  expect(agents.get(draft.id).definition).toEqual(asStructured(plan))
})

it('starts the migration through the runtime even with every provider unavailable', async () => {
  const draft = agents.save(plan)
  const runtime = createManagedRuntime(sessions(), {
    orbitHome: () => home, jobs: { housekeeper: () => null, limited: work => work() },
    providersDetected: () => true, quitting: () => false, broadcast: changed, requestsChanged: vi.fn(), onResume: () => vi.fn(),
  })
  try {
    runtime.start()
    runtime.start()
    await upgrade()
    expect(agents.get(draft.id).definition).toEqual(asStructured(plan))
    expect(investigation()).toMatchObject({ provider: 'codex', nativeRef: null, status: 'completed' })
    expect(startRun).not.toHaveBeenCalled()
    expect(readHistory).not.toHaveBeenCalled()
  } finally {
    runtime.dispose()
  }
})

it('keeps an edit from a pre-upgrade window in the new format', async () => {
  const original = agents.save(plan)
  await upgrade()
  const edit = { ...plan, instructions: 'My edits.' }
  expect(agents.save(edit, original).definition).toEqual(asStructured(edit))
})

const prose = { ...plan, instructions: 'Check releases. Never publish.' }
function organizer(onCall?: () => void) {
  const send = vi.fn()
  const provider: Housekeeper = {
    async run<T>(task: string, input: string, atSend?: () => string) {
      send(task, atSend?.() ?? input)
      onCall?.()
      return { value: { passages: [
        { lineIds: [1], section: 'objective', text: 'Inspect releases.', outcome: null },
        { lineIds: [1], section: 'boundaries', text: 'Never publish.', outcome: null },
      ] } as T, backend: 'codex', model: 'fixture', ms: 0 }
    },
  }
  const get = vi.fn<() => Housekeeper | null>(() => provider)
  const run = (stopped = () => false, retry?: { id: string; revision: number }) => upgradeManagedPlans({
    retry,
    db, agents, stopped, changed, organizer: { provider: get, jobs: { limited: work => work() } },
  })
  return { send, get, run }
}

it('organizes wrapped drafts once after a completed local upgrade and reviews configured plans before changing approval', async () => {
  const unbound = agents.save(prose)
  const configured = agents.save(prose)
  const skipped = asStructured(prose)
  skipped.plan.sources = ['Already structured']
  agents.save(skipped)
  agents.save(calendarPlan)
  const renamed = agents.save({ ...calendarPlan, name: 'Work hours' })
  setSetting(db, CALENDAR_KEY, renamed.id)
  agents.save(REVIEWER)
  agents.save(prose, undefined, true)
  agents.archive(agents.save(prose))
  const managed = new ManagedRuns(agents, sessions(() => true), changed, () => false)
  managed.configure(configured, null, { provider: 'claude', model: DEFAULT_MODEL.claude.model, folder: home, time: '09:15' }, undefined, true)
  await upgrade()
  const run = investigation()
  const initial = managed.state(configured)
  const batch = organizer()
  changed.mockClear()
  await Promise.all([batch.run(), batch.run()])
  expect(batch.send).toHaveBeenCalledTimes(2)
  expect(batch.send).toHaveBeenCalledWith('organize_plan', expect.stringContaining(prose.instructions))
  expect(agents.get(unbound.id)).toMatchObject({ revision: 2, definition: {
    instructions: '', plan: { objective: 'Inspect releases.', boundaries: ['Never publish.'] },
  } })
  expect(agents.history(unbound.id)[1]?.definition).toEqual(asStructured(prose))
  expect(agents.get(configured.id).revision).toBe(1)
  expect(managed.state(configured)).toEqual(initial)
  expect(changed.mock.calls.filter(([e]) => e.kind === 'portable')).toHaveLength(1)
  expect(investigation().id).toBe(run.id)
  expect(planUpgradeReport(db, run.id)).toContain('ready for review')
  expect(planUpgradeReport(db, run.id)).not.toContain(prose.name)
  reopen()
  const next = new ManagedRuns(agents, sessions(() => true), changed, () => false)
  const scan = vi.spyOn(agents, 'planUpgradeCandidates')
  const read = vi.spyOn(agents, 'get')
  await batch.run()
  expect(scan).not.toHaveBeenCalled()
  expect(read).not.toHaveBeenCalled()
  expect(batch.send).toHaveBeenCalledTimes(2)
  expect(planUpgradeStatus(db, agents.list().drafts).planReviews).toEqual({ [configured.id]: true })
  const review = reviewPlan(db, agents, configured)
  expect(review.plan).toEqual(agents.get(unbound.id).definition)
  expect(() => answerPlan(db, agents, next, configured, { ...review, plan: skipped }, true)).toThrow(/changed/)
  next.schedule(configured, review.token, false)
  expect(() => answerPlan(db, agents, next, configured, review, true)).toThrow(/changed/)
  const refreshed = reviewPlan(db, agents, configured)
  answerPlan(db, agents, next, configured, refreshed, true)
  expect(agents.get(configured.id)).toMatchObject({ revision: 2, definition: review.plan })
  expect(next.state(agents.get(configured.id)).binding).toMatchObject({ approved: true, enabled: false, time: '09:15', provider: 'claude' })
  expect(planUpgradeStatus(db, agents.list().drafts).planReviews).toBeUndefined()
})

it('preserves concurrent edits and archives, and retries only the failed record without exposing provider errors', async () => {
  const drafts = [agents.save(prose), agents.save(prose), agents.save(prose), agents.save(prose)]
    .sort((a, b) => a.id.localeCompare(b.id))
  let index = 0
  const batch = organizer(() => {
    const current = drafts[index++]!
    if (index === 1) agents.save({ ...prose, instructions: 'New wording.' }, current)
    if (index === 2) agents.archive(current)
    if (index === 3) throw new Error('synthetic private provider error')
  })
  await batch.run()
  expect(batch.send).toHaveBeenCalledTimes(4)
  expect(agents.get(drafts[0]!.id).definition.instructions).toBe('New wording.')
  expect(agents.get(drafts[2]!.id).revision).toBe(1)
  expect(agents.get(drafts[3]!.id).revision).toBe(2)
  const run = investigation()
  expect(run.status).toBe('failed')
  expect(planUpgradeReport(db, run.id)).not.toContain('synthetic private')
  reopen()
  const read = vi.spyOn(agents, 'get')
  await batch.run()
  expect(new Set(read.mock.calls.map(([id]) => id))).toEqual(new Set([drafts[2]!.id]))
  expect(batch.send).toHaveBeenCalledTimes(5)
  expect(investigation().status).toBe('completed')
})

it('sends nothing without the default provider and discards a response after shutdown', async () => {
  const draft = agents.save(prose)
  let stopped = false
  const batch = organizer(() => { stopped = true })
  batch.get.mockReturnValueOnce(null).mockReturnValueOnce(null)
  await batch.run()
  expect(batch.send).not.toHaveBeenCalled()
  expect(planUpgradeReport(db, investigation().id)).toContain('default provider')
  reopen()
  const read = vi.spyOn(agents, 'get')
  await batch.run()
  expect(read).not.toHaveBeenCalled()
  for (let launch = 0; launch < 2; launch++) {
    stopped = false
    await batch.run(() => stopped)
    expect(agents.get(draft.id).revision).toBe(1)
    reopen()
  }
  await batch.run()
  expect(agents.get(draft.id).revision).toBe(2)
})

it('bounds provider attempts for an unconvertible agent and leaves its original available', async () => {
  const draft = agents.save(plan)
  const batch = organizer()
  await batch.run()
  reopen()
  await batch.run()
  reopen()
  const read = vi.spyOn(agents, 'get')
  await batch.run()
  expect(read).not.toHaveBeenCalled()
  expect(batch.send).toHaveBeenCalledTimes(2)
  expect(agents.get(draft.id).definition).toEqual(asStructured(plan))
  expect(planUpgradeReport(db, investigation().id)).toContain('two attempts')
})

it('does not send a first draft created after startup on a fresh profile', async () => {
  const batch = organizer()
  await batch.run()
  const later = agents.save(asStructured(prose))
  reopen()
  await batch.run()
  expect(batch.send).not.toHaveBeenCalled()
  expect(agents.get(later.id)).toEqual(later)
})

it('keeps an enabled schedule and the original revision when declining a comparison', async () => {
  const draft = agents.save(asStructured(prose))
  const managed = new ManagedRuns(agents, sessions(() => true), changed, () => false)
  managed.configure(draft, null, { provider: 'claude', model: DEFAULT_MODEL.claude.model, folder: home, time: '09:15' }, undefined, true)
  const before = managed.state(draft).binding
  const batch = organizer()
  await batch.run()
  const proposal = reviewPlan(db, agents, draft)
  answerPlan(db, agents, managed, draft, proposal, false)
  expect(() => answerPlan(db, agents, managed, draft, proposal, true)).toThrow(/no longer available/)
  expect(managed.state(draft).binding).toEqual(before)
  expect(agents.history(draft.id)).toEqual([draft])
  reopen()
  await batch.run()
  expect(batch.send).toHaveBeenCalledTimes(1)
})

it('retries a local write from the checked result even when the provider is no longer available', async () => {
  const draft = agents.save(asStructured(prose))
  const batch = organizer()
  for (let launch = 0; launch < 2; launch++) {
    vi.spyOn(agents, 'save').mockImplementationOnce(() => { throw new Error('Synthetic disk failure') })
    await batch.run()
    expect(investigation().status).toBe('failed')
    reopen()
    batch.get.mockReturnValue(null)
  }
  await batch.run()
  expect(agents.get(draft.id)).toMatchObject({ revision: 2, definition: { plan: { objective: 'Inspect releases.' } } })
  expect(batch.send).toHaveBeenCalledTimes(1)
  expect(investigation().status).toBe('completed')
})

it('reopens only old failures once and hands off exactly one active schedule on acceptance', async () => {
  const managed = new ManagedRuns(agents, sessions(() => true), changed, () => false)
  const failed = agents.save(prose)
  const ready = agents.save(prose)
  for (const draft of [failed, ready]) managed.configure(draft, null, {
    provider: 'claude', model: DEFAULT_MODEL.claude.model, folder: home, time: '09:15',
  }, undefined, true)
  const batch = organizer()
  await batch.run()
  const initial = managed.state(failed).binding
  const preserved = reviewPlan(db, agents, ready)
  db.exec(`ALTER TABLE managed_instruction_upgrade DROP COLUMN compact;
    UPDATE managed_plan_upgrade SET complete = 2`)
  stmt(db, "UPDATE managed_instruction_upgrade SET state='failed', attempts=2, proposal=NULL WHERE id=?").run(failed.id)
  const later = agents.save(prose)
  reopen()
  const next = new ManagedRuns(agents, sessions(() => true), changed, () => false)
  batch.send.mockClear()
  await batch.run()
  expect(batch.send).toHaveBeenCalledTimes(1)
  expect(reviewPlan(db, agents, ready)).toEqual(preserved)
  expect(agents.get(later.id)).toEqual(later)
  expect(next.state(failed).binding).toEqual(initial)
  const review = reviewPlan(db, agents, failed)
  db.exec("CREATE TRIGGER fail_handoff BEFORE UPDATE ON managed_runs BEGIN SELECT RAISE(ABORT, 'handoff failed'); END")
  expect(() => answerPlan(db, agents, next, failed, review, true)).toThrow('handoff failed')
  expect(next.state(failed).binding).toEqual(initial)
  expect(reviewPlan(db, agents, failed)).toEqual(review)
  expect(agents.history(failed.id)).toHaveLength(1)
  db.exec('DROP TRIGGER fail_handoff')
  answerPlan(db, agents, next, failed, review, true)
  const migrated = agents.get(failed.id)
  expect(migrated.revision).toBe(failed.revision + 1)
  expect(next.state(migrated).binding).toMatchObject({ enabled: true, approved: true, time: '09:15' })
  expect(stmt(db, 'SELECT agent_id FROM managed_runs WHERE agent_id=?').all(failed.id)).toHaveLength(1)
  expect(agents.history(failed.id)[1]?.definition.instructions).toBe(prose.instructions)
  expect(startRun).not.toHaveBeenCalled()
  reopen()
  await batch.run()
  expect(batch.send).toHaveBeenCalledTimes(1)
})

it('uses a compact rewrite after validation fails and retries a selected failure only on request', async () => {
  const first = agents.save(plan)
  const second = agents.save(plan)
  const batch = organizer()
  await batch.run()
  expect(planUpgradeReport(db, investigation().id)).toContain('every instruction line')
  reopen()
  await batch.run()
  expect(batch.send.mock.calls.map(([, input]) => JSON.parse(input).compact)).toEqual([false, false, true, true])
  expect(Object.keys(planUpgradeStatus(db, agents.list().drafts).planRetryIssues!)).toHaveLength(2)
  const response = batch.get()!
  vi.spyOn(response, 'run').mockImplementationOnce(async (_task, _input, atSend) => {
    atSend?.()
    return { value: { passages: [{ lineIds: [1, 2], section: 'objective', text: 'Keep the layout.', outcome: null }] },
      backend: 'codex', model: 'fixture', ms: 1 }
  })
  const retry = batch.run(undefined, first)
  await expect(batch.run(undefined, first)).rejects.toThrow(/in progress/)
  await retry
  expect(agents.get(first.id).definition).toMatchObject({ plan: { objective: 'Keep the layout.' } })
  expect(Object.keys(planUpgradeStatus(db, agents.list().drafts).planRetryIssues!)).toEqual([second.id])
  await expect(batch.run(undefined, first)).rejects.toThrow(/changed/)
  expect(batch.send).toHaveBeenCalledTimes(4)
})

it('keeps compact recovery pending when the provider disappears before dispatch', async () => {
  const draft = agents.save(plan)
  const batch = organizer()
  await batch.run()
  const provider = batch.get()!
  batch.get.mockReturnValueOnce(provider).mockReturnValueOnce(null)
  await batch.run()
  expect(batch.send).toHaveBeenCalledTimes(1)
  expect(stmt(db, 'SELECT compact, attempts FROM managed_instruction_upgrade').get()).toEqual({ compact: 1, attempts: 1 })
  vi.spyOn(provider, 'run').mockImplementationOnce(async (_task, _input, atSend) => {
    expect(JSON.parse(atSend!()).compact).toBe(true)
    return { value: { passages: [{ lineIds: [1, 2], section: 'objective', text: 'Retain the layout.', outcome: null }] },
      backend: 'codex', model: 'fixture', ms: 1 }
  })
  reopen()
  await batch.run()
  expect(agents.get(draft.id).definition).toMatchObject({ plan: { objective: 'Retain the layout.' } })
  expect(investigation().status).toBe('completed')
})

it('recovers a file written before the schedule committed, without undoing a subsequent edit', async () => {
  const managed = new ManagedRuns(agents, sessions(() => true), changed, () => false)
  const interrupted = agents.save(asStructured(prose))
  const edited = agents.save(asStructured(prose))
  for (const draft of [interrupted, edited]) managed.configure(draft, null, {
    provider: 'claude', model: DEFAULT_MODEL.claude.model, folder: home, time: '09:15',
  }, undefined, true)
  const before = managed.state(interrupted).binding
  const batch = organizer()
  await batch.run()
  const proposal = reviewPlan(db, agents, interrupted)
  db.exec("UPDATE managed_instruction_upgrade SET state='applying'")
  agents.save(proposal.plan, interrupted)
  agents.save({ ...prose, instructions: 'A user edit.' }, edited)
  reopen()
  recoverPlanHandoffs(db, agents)
  recoverPlanHandoffs(db, agents)
  const next = new ManagedRuns(agents, sessions(() => true), changed, () => false)
  expect(agents.get(interrupted.id)).toEqual(interrupted)
  expect(next.state(interrupted).binding).toEqual(before)
  expect(reviewPlan(db, agents, interrupted)).toEqual(proposal)
  expect(agents.get(edited.id).definition.instructions).toBe('A user edit.')
  expect(startRun).not.toHaveBeenCalled()
})

it('never sends a draft added after the format snapshot if interrupted before organizer inventory', async () => {
  const original = agents.save(prose)
  const batch = organizer()
  let checks = 0
  await batch.run(() => ++checks > 1)
  expect(stmt(db, 'SELECT scanned FROM managed_plan_upgrade').get()?.scanned).toBe(1)
  const later = agents.save(prose)
  reopen()
  await batch.run()
  expect(batch.send).toHaveBeenCalledTimes(1)
  expect(agents.get(later.id)).toEqual(later)
  expect(agents.get(original.id).revision).toBe(2)
})

it('refreshes Retry when consecutive provider failures have the same reason', async () => {
  const draft = agents.save(prose)
  const batch = organizer(() => { throw new Error('synthetic private error') })
  await batch.run()
  changed.mockClear()
  await batch.run()
  expect(changed).toHaveBeenCalledWith({ kind: 'portable' })
  expect(planUpgradeStatus(db, agents.list().drafts).planRetryIssues?.[draft.id]).toContain('default provider')
  changed.mockClear()
  await batch.run(undefined, draft)
  expect(changed).not.toHaveBeenCalledWith({ kind: 'portable' })
})

it('keeps a validated configured proposal when the review status write fails', async () => {
  const draft = agents.save(asStructured(prose))
  const managed = new ManagedRuns(agents, sessions(() => true), changed, () => false)
  managed.configure(draft, null, { provider: 'claude', model: DEFAULT_MODEL.claude.model, folder: home, time: '09:15' }, undefined, true)
  const batch = organizer()
  batch.get.mockReturnValueOnce(null)
  await batch.run()
  db.exec("CREATE TRIGGER fail_review BEFORE UPDATE ON managed_instruction_upgrade WHEN NEW.state='review' BEGIN SELECT RAISE(ABORT, 'write failed'); END")
  await batch.run()
  expect(batch.send).toHaveBeenCalledTimes(1)
  db.exec('DROP TRIGGER fail_review')
  reopen()
  batch.get.mockReturnValue(null)
  await batch.run()
  expect(reviewPlan(db, agents, draft).plan.plan.objective).toBe('Inspect releases.')
  expect(batch.send).toHaveBeenCalledTimes(1)
})

it('never rolls back a revision approved while recovery was deferred', async () => {
  const draft = agents.save(asStructured(prose))
  const managed = new ManagedRuns(agents, sessions(() => true), changed, () => false)
  const config = { provider: 'claude', model: DEFAULT_MODEL.claude.model, folder: home, time: '09:15' }
  managed.configure(draft, null, config, undefined, true)
  await organizer().run()
  const review = reviewPlan(db, agents, draft)
  db.exec("UPDATE managed_instruction_upgrade SET state='applying'")
  const saved = agents.save(review.plan, draft)
  managed.configure(saved, review.token, config, undefined, true)
  reopen()
  recoverPlanHandoffs(db, agents)
  expect(agents.get(saved.id)).toEqual(saved)
  const next = new ManagedRuns(agents, sessions(() => true), changed, () => false)
  expect(next.state(saved).binding).toMatchObject({ enabled: true, approved: true })
  expect(stmt(db, "SELECT id FROM managed_instruction_upgrade WHERE state='applying'").get()).toBeUndefined()
})
