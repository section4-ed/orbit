import { StatementSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CAPABILITIES, CAPABILITY_VERSION, EVENT_TOOLS, capabilityById, capabilityVersion, findCapabilities, isAutomationCapability,
} from '../../../src/shared/capabilities'
import { CLI_PROVIDERS } from '../../../src/shared/types'
import { discoveryAnswer, sessionCapabilities, type DiscoverySources } from '../../../src/main/sessionTools/capabilities'
import { answerMcp, exposedToolNames, FIND_RELATED_WORK_TOOL, LAUNCHES_TOOL, NATIVE_PROJECT_TOOL, type SessionToolHandlers } from '../../../src/main/sessionTools/mcp'
import { openDb } from '../../../src/main/store/db'
import { createRun } from '../../../src/main/store/runs'
import { setSetting } from '../../../src/main/store/settings'
import { linearCapabilities, linearOperation } from '../../../src/shared/linearCapabilities'
import { trackerWrite } from '../../../src/main/tickets/trackerWrite'
import { recordTrackerRefusal } from '../../../src/main/tickets/policy'

const unexpected = vi.fn(async (): Promise<never> => { throw new Error('unexpected action') })
const handlers: SessionToolHandlers = {
  start: unexpected, send: unexpected, wait: unexpected, read: unexpected, list: unexpected, cost: unexpected, notify: unexpected,
  findRelatedWork: unexpected, launches: unexpected, attention: unexpected,
  trackerPolicy: () => { throw new Error('unexpected policy text') }, projectApproval: unexpected, preferences: unexpected, nativeProject: unexpected,
  draft: unexpected, managed: unexpected, reminder: unexpected, update: unexpected, capabilities: unexpected,
}

const exposed = exposedToolNames(handlers)
const eventTools = Object.values(EVENT_TOOLS)
afterEach(() => {
  expect(unexpected).not.toHaveBeenCalled()
  vi.restoreAllMocks()
})

describe('capability registry', () => {
  it('covers every callable tool exactly once and only links to known entries', () => {
    const ids = CAPABILITIES.map(c => c.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(CAPABILITIES.filter(c => c.owner === 'Orbit tool').map(c => c.id).sort()).toEqual([...exposed].sort())
    for (const entry of CAPABILITIES) {
      expect(entry.revision).toBeGreaterThan(0)
      expect(findCapabilities(entry.title)[0]?.id).toBe(entry.id)
      for (const related of entry.related) expect(ids).toContain(related)
    }
    expect(capabilityVersion(CAPABILITIES.slice(1))).not.toBe(CAPABILITY_VERSION)
    expect(capabilityVersion(CAPABILITIES.map((c, i) => i ? c : { ...c, revision: c.revision + 1 }))).not.toBe(CAPABILITY_VERSION)
  })

  it('discovers launch receipts from the binding without reading receipt data or executing a tool', async () => {
    const db = openDb(':memory:')
    try {
      const { id } = createRun(db, { provider: 'codex', nativeRef: 'example', folder: '/fixture', model: 'fixture',
        instruction: 'test', permissionProfile: 'auto', effort: null })
      const gets = vi.spyOn(StatementSync.prototype, 'get')
      const scans = vi.spyOn(StatementSync.prototype, 'all')
      const capabilities: SessionToolHandlers['capabilities'] = async (runId, args, bound) =>
        sessionCapabilities(db, runId, args, bound, {})
      for (const launches of [handlers.launches, undefined]) {
        const answer = await answerMcp(id, {
          method: 'tools/call', id: 1, params: { name: 'orbit_capabilities', arguments: { id: LAUNCHES_TOOL } },
        }, { ...handlers, launches, capabilities }, '0.0.1') as { result: { content: [{ text: string }] } }
        expect(JSON.parse(answer.result.content[0].text).matches).toMatchObject([{
          id: LAUNCHES_TOOL, exposure: launches ? 'listed' : 'absent', access: launches ? 'available' : 'setup',
        }])
      }
      expect(findCapabilities('check session launch receipts')[0]?.id).toBe(LAUNCHES_TOOL)
      expect(gets.mock.calls).toEqual([[id], [id]])
      expect(scans).not.toHaveBeenCalled()
    } finally {
      db.close()
    }
  })

  it('uses the exact same Linear operations for provider names, registry IDs and requirements', () => {
    for (const entry of linearCapabilities) {
      expect(capabilityById(entry.id)).toBe(entry)
      expect(entry.id).toBe('connector.linear.' + entry.name)
      for (const name of [entry.name, ...entry.aliases]) {
        for (const spelling of [name, name.replaceAll('_', '')]) {
          expect(linearOperation(spelling)).toBe(entry)
          const effect = entry.effect === 'read' ? undefined : entry.effect
          expect(trackerWrite('mcp__linear__' + spelling)).toBe(effect)
          expect(trackerWrite('linear.' + spelling)).toBe(effect)
        }
      }
    }
    expect(trackerWrite('linear.CreateProjectUpdate')).toBe('project update posting')
    expect(trackerWrite('linear.PreviewCreateProject')).not.toBe('project creation')
    expect(trackerWrite('linear.create_project_label')).not.toBe('project creation')
    expect(trackerWrite('linear.BulkUpdateIssuePreview')).not.toBe('ticket change')
    expect(capabilityById('connector.linear.create_projects')).toBeUndefined()
    expect(findCapabilities('create a Linear project').slice(0, 5).map(c => c.id)).toContain('connector.linear.create_project')
    expect(findCapabilities('link a session to a Linear issue').some(c => c.id === 'connector.linear.create_issue')).toBe(false)
  })

  it('separates project creation from a scoped ticket denial and honors subsequent refusals by exact ID', () => {
    const db = openDb(':memory:')
    try {
      const run = createRun(db, { provider: 'codex', nativeRef: 'lead', folder: '/demo', model: 'fixture', instruction: 'test', permissionProfile: 'auto', effort: null })
      const lookup = (id: string) => JSON.parse(sessionCapabilities(db, run.id, { id }, exposed, {})).matches[0]
      const id = 'connector.linear.create_project'
      expect(lookup(id)).toMatchObject({ owner: 'Provider', access: 'unverified' })
      recordTrackerRefusal(db, 'codex', 'lead', trackerWrite('linear.UpdateIssue', { input: { issue: { id: crypto.randomUUID() }, state: { type: 'completed' } } }))
      expect(lookup(id)).toMatchObject({ access: 'unverified', guidance: expect.stringContaining('explicit user request') })
      expect(lookup('connector.linear.save_project').access).toBe('denied')
      recordTrackerRefusal(db, 'codex', 'lead', 'project creation')
      expect(lookup(id).access).toBe('denied')
      expect(lookup('connector.linear.create_project_update').access).toBe('unverified')
      recordTrackerRefusal(db, 'codex', 'lead')
      expect(lookup('connector.linear.create_project_update').access).toBe('denied')
    } finally { db.close() }
  })

  it.each([
    ['live MCP progress', 'live-mcp-progress'], ['conversation style', 'conversation-style'], ['open terminal', 'session-terminal'], ['pair iPhone', 'pair-iphone'],
    ['send a response to a new session', 'response-actions'], ['copy markdown', 'response-actions'], ['find bookmarks', 'saved-replies'], ['previous prompt', 'thread-navigation'],
    ['sync reply drafts', 'reply-drafts'], ['iPhone camera', 'iphone-camera'],
    ['mobile Linear badge', 'iphone-ticket-badges'], ['Today and Copilot on iPhone', 'iphone-work'], ['iPhone agent plan reviews', 'iphone-work'],
    ['run a shift', 'shifts'], ['release notes', 'release-notes'], ['voice', 'voice'], ['approval hooks', 'session-approvals'],
    ['workflow', 'managed-workflows'], ['workflows', 'managed-workflows'], ['workflow run decision', 'managed-workflows'],
    ['managed workflow', 'managed-workflows'], ['agent workflow', 'managed-workflows'],
    ['approve or decline a workflow run', 'managed-workflows'], ['add a result to a workflow run', 'managed-workflows'],
    ['group agent cards', 'agent-groups'], ['Plan your day', 'day-plan'], ['day composer', 'day-plan'], ['sync calendar', 'calendar-agent'], ['Link related work', 'linked-work'],
    ['Find related work', FIND_RELATED_WORK_TOOL],
    ['create an Orbit project', NATIVE_PROJECT_TOOL], ['join an Orbit project', NATIVE_PROJECT_TOOL], ['bind my Orbit project to Linear', NATIVE_PROJECT_TOOL],
    ['automatically mark successful runs as done', 'managed-auto-done'],
    ['inline link previews', 'linked-work'],
    ['failed agent run', 'managed-failure'], ['previous reports', 'managed-history'], ['weekly checks', 'managed-schedule'], ['agent triggers', 'managed-triggers'], ['linked work', 'linear-projects'],
    ['new parent session', 'start_parent_session'], ['separate conversation', 'start_parent_session'],
    ['send that issue to a new session', 'start_parent_session'], ['remind me', 'set_reminder'], ['send a notification', 'notify'], ['quiet Slack checks', 'managed-slack'],
    ['link a session to a Linear issue', 'linear-projects'], ['tracker operations', 'connectors'],
    ['create a Linear project', 'connectors'], ['update Linear projects', 'connectors'],
    ['browse Linear projects', 'linear-projects'], ['create a Linear issue', 'connectors'], ['complete a Linear ticket', 'connectors'], ['close a Jira issue', 'connectors'],
  ])('ranks %s by purpose', (topic, id) => {
    expect(findCapabilities(topic)[0]?.id).toBe(id)
  })

  // Each owner has the word in its title. Equal owners keep catalog order: schedules, blockers, feature,
  // trackers, conversations, plans, iphones and site.
  it.each([
    ['schedules', 'managed-schedule'], ['blockers', 'request_attention'], ['terminals', 'session-terminal'],
    ['feature', 'orbit_capabilities'], ['permission', 'tracker_permissions'], ['trackers', 'tracker_permissions'],
    ['conversations', 'conversation-style'], ['channels', 'managed-slack'], ['calendars', 'calendar-agent'],
    ['plans', 'day-plan'], ['briefings', 'personal-briefing'], ['iphones', 'pair-iphone'],
    ['file', 'export-history'], ['note', 'release-notes'], ['video', 'iphone-camera'], ['site', 'sites'],
    ['priority', 'personal-briefing'], ['searches', 'iphone-work'],
  ])('finds %s in either the singular or the plural', (topic, id) => {
    expect(findCapabilities(topic)[0]?.id).toBe(id)
  })

  it('ranks the typed form first, then the other form in a title, then search terms', () => {
    const ids = (topic: string) => findCapabilities(topic).map(entry => entry.id)
    const titled = ['request_managed_folder_repair', 'request_project_tracker_approval', NATIVE_PROJECT_TOOL]
    expect(ids('projects').slice(0, 5)).toEqual(['home-projects', ...titled, 'linear-projects'])
    expect(ids('project').slice(0, 5)).toEqual([...titled, 'home-projects', 'tracker_permissions'])
    expect(ids('tasks').slice(0, 3)).toEqual(['task-preferences', 'task-cleanup', 'start_side_session'])
    expect(ids('task').slice(0, 3)).toEqual(['start_side_session', 'task-preferences', 'task-cleanup'])
    expect(ids('site')).toEqual(['sites', 'site-pins', 'linked-work', 'iphone-work'])
  })

  it('keeps short words and words that only end in s whole', () => {
    expect(findCapabilities('ups').map(entry => entry.id)).toEqual(['task-preferences'])
    for (const topic of ['acces', 'statu', 'progres', 'diagnosi']) expect(findCapabilities(topic)).toEqual([])
  })

  it('reports related work only from its actual binding and saved launch evidence', () => {
    const db = openDb(':memory:')
    try {
      const fixture = { provider: 'codex', folder: '/fixture-project', model: 'fixture-model', instruction: 'Fixture instructions',
        permissionProfile: 'auto', effort: null } as const
      const { id } = createRun(db, { ...fixture, nativeRef: 'fixture-ref' })
      const discover = (names: readonly string[]) => JSON.parse(sessionCapabilities(db, id, { id: FIND_RELATED_WORK_TOOL }, names, {})).matches[0]
      expect(discover([])).toMatchObject({ exposure: 'absent', access: 'setup' })
      expect(discover(exposed)).toMatchObject({ exposure: 'listed', access: 'unverified' })
      db.prepare('INSERT INTO tracker_run_folders (run_id, directory) VALUES (?, ?)').run(id, 'fixture-identity')
      expect(discover(exposed)).toMatchObject({ exposure: 'listed', access: 'available', approval: 'scope' })
      const lead = createRun(db, { ...fixture, nativeRef: 'fixture-lead' })
      db.prepare("INSERT INTO delegation_workers (run_id, lead_id, seq, role) VALUES (?, ?, 1, 'execute')").run(id, lead.id)
      expect(discover(exposed)).toMatchObject({ exposure: 'listed', access: 'denied' })
    } finally {
      db.close()
    }
  })

  it('reports the native project tool from its binding and leaves composer eligibility for execution', () => {
    using db = openDb(':memory:')
    const fixture = { provider: 'codex', folder: '/fixture', model: 'fixture', instruction: 'test',
      permissionProfile: 'auto', effort: null } as const
    const lead = createRun(db, { ...fixture, nativeRef: 'lead' })
    const child = createRun(db, { ...fixture, nativeRef: 'child', parentRef: 'codex:lead' })
    const worker = createRun(db, { ...fixture, nativeRef: 'worker' })
    db.prepare("INSERT INTO delegation_workers (run_id, lead_id, seq, role) VALUES (?, ?, 1, 'execute')").run(worker.id, lead.id)
    const lookup = (runId: string, names = exposed) =>
      JSON.parse(sessionCapabilities(db, runId, { id: NATIVE_PROJECT_TOOL }, names, {})).matches[0]
    expect(lookup(lead.id, [])).toMatchObject({ exposure: 'absent', access: 'setup' })
    expect(lookup(lead.id)).toMatchObject({
      exposure: 'listed', access: 'unverified', approval: 'none',
      guidance: expect.stringContaining('verify the existing project, account and workspace'),
    })
    for (const run of [child, worker]) expect(lookup(run.id)).toMatchObject({ exposure: 'listed', access: 'denied' })
    recordTrackerRefusal(db, 'codex', 'lead')
    expect(lookup(lead.id)).toMatchObject({ exposure: 'listed', access: 'unverified' })
  })

  it.each([
    ['Have the briefing wait for the research report', 'managed-triggers'],
    ['Wait for Market Scan and Support Digest until 8 AM local time', 'managed-triggers'],
    ['Have my briefing wait for both reports', 'managed-triggers'],
    ['After each scheduled Night shift succeeds, have Release Review check the test results', 'managed-triggers'],
    ['when my research finishes start my morning briefing', 'managed-triggers'],
    ['replace the 8 AM schedule with a dependency on research', 'managed-triggers'],
    ['When our research completes, then start the briefing', 'managed-triggers'],
    ['configure dependent agents', 'managed-triggers'], ['When the report is done prepare a digest', 'managed-triggers'],
    ['Have the editor trigger my reviewer once it finishes', 'managed-triggers'],
    ['Run Briefing after the report', 'managed-triggers'], ['Have Briefing wait for research', 'managed-triggers'],
    ['chain two agents', 'managed-triggers'], ['sequence a pair of managed agents', 'managed-triggers'],
    ['connect two managed agents', 'managed-triggers'],
    ['use the output of another agent', 'managed-triggers'], ['reuse the upstream agent’s final answer', 'managed-triggers'],
    ['start B when A is done', 'managed-triggers'], ['Once Cedar finishes, launch Birch', 'managed-triggers'],
    ['wait until the report is ready', 'managed-triggers'], ['Wait for the inventory report from Cedar', 'managed-triggers'],
    ['send research results into newsletter', 'managed-triggers'], ['Feed the audit findings to the digest agent', 'managed-triggers'],
    ['When I approve a workflow, start Rollout plan', 'managed-triggers'], ['run an agent after a workflow decision', 'managed-triggers'],
    ['start the archive agent when a workflow is declined', 'managed-triggers'], ['workflow.decision.recorded', EVENT_TOOLS.catalog],
    ['notify if agent fails', EVENT_TOOLS.request], ['Alert me when the inventory agent has failed', EVENT_TOOLS.request],
    ['tell me when night shift finishes', EVENT_TOOLS.request], ['Once a project task is completed, let me know', EVENT_TOOLS.request],
    ['let me know when the briefing succeeds', EVENT_TOOLS.request],
    ['why did briefing not run', EVENT_TOOLS.explain], ['Why didn’t the inventory agent start?', EVENT_TOOLS.explain],
    ['event namespaces', EVENT_TOOLS.catalog], ['event topics', EVENT_TOOLS.catalog],
    ['Events', EVENT_TOOLS.catalog], ['event actions', EVENT_TOOLS.catalog],
    ['agent.output.ready', EVENT_TOOLS.catalog], ['notification.create', EVENT_TOOLS.catalog],
    ['subscribe', EVENT_TOOLS.request], ['subscribing', EVENT_TOOLS.request], ['subscribe to events', EVENT_TOOLS.request],
    ['show subscriptions', EVENT_TOOLS.list], ['verify the dependency', EVENT_TOOLS.verify],
    ['did the trigger fire?', EVENT_TOOLS.history],
  ])('ranks local automation intent in %s', (topic, id) => {
    expect(findCapabilities(topic)[0]?.id).toBe(id)
  })

  it.each([
    'run the tests', 'create another reminder', 'wait for the worker reply', 'run the tests after lunch',
    'start the app when the download is done', 'wait until the build output is ready', 'explain chain of thought to an agent',
    'use the agent to write a report', 'connect an agent to Slack', 'send research results to Slack', 'email me if the agent fails',
    'tell me when the package arrives', 'do not notify me if the agent fails', 'notify me if the agent does not finish',
    'start the digest when the report is not ready', 'why did my script not run',
    'add a calendar event tomorrow', 'subscribe to the newsletter',
  ])('keeps automation out of %s', (topic) => {
    const matches = findCapabilities(topic)
    expect(matches.some(({ id }) => isAutomationCapability(id))).toBe(false)
    if (topic.includes('reminder')) expect(matches[0]?.id).toBe('set_reminder')
  })

  it('offers reciprocal paths between agent triggers, the schedule, and each event tool', () => {
    const trigger = capabilityById('managed-triggers')
    expect(trigger?.limitation).toContain('A report’s final answer, or a workflow decision with its note and the reviewer’s brief, goes to the receiving provider.')
    for (const id of [...eventTools, 'managed-schedule', 'managed-history']) {
      expect(trigger?.related).toContain(id)
      expect(capabilityById(id)?.related).toContain('managed-triggers')
    }
    const { matches, automation } = discoveryAnswer({ id: 'managed-triggers', alternatives: true }, { provider: 'codex', exposed: eventTools })
    expect(matches.map(({ id }) => id)).toEqual(['managed-triggers', EVENT_TOOLS.catalog, EVENT_TOOLS.request, EVENT_TOOLS.verify, 'managed-schedule'])
    expect(matches.find(({ id }) => id === EVENT_TOOLS.request)).toMatchObject({ approval: 'review', limitation: expect.stringContaining('only proposes') })
    expect(automation?.examples).toContain('Have the briefing wait for the research report')
  })

  it.each(CLI_PROVIDERS)('reports actual automation bindings for %s without claiming execution or eligibility', (provider) => {
    const workflow = { id: 'managed-triggers' }
    const automation = { explainable: true, configurable: false, executable: false, verifiable: false }
    expect(discoveryAnswer(workflow, { provider, exposed: [] }).automation).toMatchObject(automation)
    expect(discoveryAnswer(workflow, { provider, exposed: [EVENT_TOOLS.request] }).automation)
      .toMatchObject({ ...automation, configurable: true })
    expect(discoveryAnswer(workflow, { provider, exposed: [EVENT_TOOLS.verify] }).automation)
      .toMatchObject({ ...automation, verifiable: true })
    expect(discoveryAnswer(workflow, { provider }).automation)
      .toMatchObject({ ...automation, configurable: 'unverified', verifiable: 'unverified' })
    expect(discoveryAnswer(workflow, { provider: 'dot', exposed: eventTools }).automation).toMatchObject(automation)
    expect(discoveryAnswer({ id: EVENT_TOOLS.request, available: true }, { provider, exposed: [EVENT_TOOLS.catalog] }).matches).toEqual([])
    const matches = discoveryAnswer(workflow, { provider, exposed: eventTools }).matches
    expect(matches[0]).toMatchObject({ exposure: 'built-in', access: 'unverified' })
  })

  it('repeats automation discovery with one keyed caller read and no writes, scans or provider hints', () => {
    const db = openDb(':memory:')
    try {
      const { id } = createRun(db, { provider: 'codex', folder: '/fixture-project', nativeRef: 'fixture-ref', model: 'fixture-model',
        instruction: 'fixture-instructions', permissionProfile: 'auto', effort: null })
      const skillHint = vi.fn()
      const sites = vi.fn()
      const linear = vi.fn()
      const updater = vi.fn()
      const get = vi.spyOn(StatementSync.prototype, 'get')
      const all = vi.spyOn(StatementSync.prototype, 'all')
      const iterate = vi.spyOn(StatementSync.prototype, 'iterate')
      const run = vi.spyOn(StatementSync.prototype, 'run')
      const topics = [
        ['have the briefing wait for the research report from example-research', 'managed-triggers'],
        ['start example-summarizer agent when example-collector agent is done', 'managed-triggers'],
        ['alert me if the example-collector agent fails', EVENT_TOOLS.request],
        ['tell me when night shift finishes', EVENT_TOOLS.request],
        ['why did the example-summarizer agent not run', EVENT_TOOLS.explain],
      ]
      for (const [topic, expected] of [...topics, ...topics]) {
        const result = sessionCapabilities(db, id, { topic, alternatives: true }, eventTools,
          { commands: { skillHint }, sites, linear, updater })
        const { matches, automation } = JSON.parse(result)
        expect(matches[0].id).toBe(expected)
        expect(automation).toMatchObject({ explainable: true, configurable: true, executable: false, verifiable: true })
        expect(result).not.toMatch(/fixture-|example-(research|summarizer|collector)/)
      }
      expect(get.mock.calls).toEqual(Array.from({ length: topics.length * 2 }, () => [id]))
      expect(all).not.toHaveBeenCalled()
      expect(iterate).not.toHaveBeenCalled()
      expect(run).not.toHaveBeenCalled()
      for (const hint of [skillHint, sites, linear, updater]) expect(hint).not.toHaveBeenCalled()
    } finally {
      db.close()
    }
  })

  it('finds the on-demand dot briefing in Tasks without claiming a connected dot or a callable tool', () => {
    const scope = { provider: 'codex' as const, exposed }
    const id = 'dot-briefing'
    expect(findCapabilities('Brief me with Bluebird')[0]).toMatchObject({ id, destination: 'tasks' })
    expect(discoveryAnswer({ topic: 'ChatGPT dot briefing' }, scope).matches[0]).toMatchObject({
      id, owner: 'Orbit', supported: true, exposure: 'built-in', access: 'unverified', approval: 'review',
      purpose: expect.stringContaining('Preview shows the exact message with source links'),
      guidance: expect.stringMatching(/connected ChatGPT dot.*Tasks → Brief me.*Send.*existing conversation/),
      limitation: expect.stringContaining('independent of the update batches'),
      related: ['experimental'],
    })
    expect(discoveryAnswer({ id, available: true }, scope).matches).toEqual([])
  })

  it('finds template search without claiming a callable installer', () => {
    const scope = { provider: 'codex' as const, exposed: [] }
    const id = 'agent-templates'
    expect(discoveryAnswer({ topic: 'search agent templates' }, scope).matches[0]).toMatchObject({
      id, exposure: 'built-in', access: 'unverified', guidance: expect.stringContaining('Agents → Templates'),
      limitation: expect.stringContaining('grants no access'),
    })
    expect(discoveryAnswer({ id, available: true }, scope).matches).toEqual([])
  })

  it('describes the session paths for templates, automatic completion and saved errors only as listed tools', () => {
    const none = { provider: 'codex' as const, exposed: [] }
    const guided = (id: string) => discoveryAnswer({ id }, none).matches[0]
    expect(guided('agent-templates')).toMatchObject({
      exposure: 'built-in', access: 'unverified', related: expect.arrayContaining(['draft_agent']),
      guidance: expect.stringContaining('In a session, use draft_agent with a template key if listed.'),
      limitation: expect.stringContaining('A session cannot draft Calendar Agent or a saved Plan copy.'),
    })
    expect(guided('managed-auto-done')).toMatchObject({
      exposure: 'built-in', access: 'unverified', related: expect.arrayContaining(['request_managed_agent_action']),
      guidance: expect.stringContaining('configure autoDone alone with request_managed_agent_action if listed'),
    })
    expect(guided('managed-failure')).toMatchObject({
      exposure: 'built-in', access: 'unverified', related: expect.arrayContaining(['read_managed_agent']),
      guidance: expect.stringContaining('read_managed_agent returns each recent failed attempt’s saved error if listed'),
    })
    for (const id of ['agent-templates', 'managed-auto-done', 'managed-failure'])
      expect(discoveryAnswer({ id, available: true }, none).matches).toEqual([])
    const listed = (id: string) => discoveryAnswer({ id }, { provider: 'codex' as const, exposed }).matches[0]
    expect(listed('draft_agent')).toMatchObject({
      exposure: 'listed', purpose: expect.stringContaining('built-in template key'), related: expect.arrayContaining(['agent-templates']),
      limitation: expect.stringContaining('does not grant access'),
    })
    expect(listed('read_managed_agent')).toMatchObject({
      purpose: expect.stringContaining('saved error of each failed attempt'), limitation: expect.stringContaining('masked and shortened'),
    })
    expect(listed('verify_managed_agent')?.purpose).toMatch(/automatic completion.*saved error of each recent failed attempt/)
    expect(listed('request_managed_agent_action')).toMatchObject({
      purpose: expect.stringContaining('Turn automatic completion of successful runs on or off.'), approval: 'review',
      related: expect.arrayContaining(['managed-auto-done']),
    })
    expect(discoveryAnswer({ id: 'draft_agent' }, none).matches[0]).toMatchObject({ exposure: 'absent' })
  })

  it('finds an editable personal briefing template without claiming automatic history access', () => {
    const scope = { provider: 'codex' as const, exposed: [] }
    expect(discoveryAnswer({ topic: 'personal briefing template' }, scope).matches[0]).toMatchObject({
      id: 'personal-briefing', access: 'unverified', exposure: 'built-in',
      guidance: expect.stringContaining('install as draft'), limitation: expect.stringContaining('grants no access'),
    })
    expect(discoveryAnswer({ id: 'personal-briefing', available: true }, scope).matches).toEqual([])
  })

  it('finds the local upgrade cleanup in Tasks without claiming eligibility or a callable tool', () => {
    const id = 'task-cleanup'
    const scope = { provider: 'codex' as const, exposed: [] }
    const topic = 'task cleanup after upgrade'
    expect(findCapabilities(topic)[0]).toMatchObject({ id, destination: 'tasks' })
    expect(discoveryAnswer({ topic }, scope).matches[0]).toMatchObject({
      id, owner: 'Orbit', supported: true, exposure: 'built-in', access: 'unverified', approval: 'review',
      purpose: expect.stringContaining('use Undo to restore them'),
      guidance: expect.stringMatching(/eligible tasks.*one-time review from Home or Tasks.*without calling a dot or an AI provider/),
      limitation: expect.stringContaining('tasks with pending reminders are excluded'),
      related: ['task-preferences'],
    })
    expect(discoveryAnswer({ id, available: true }, scope).matches).toEqual([])
  })

  it('describes provider updates without probing the local installation during discovery', () => {
    const scope = { provider: 'claude' as const, exposed: [] }
    const id = 'cli-updates'
    expect(discoveryAnswer({ id }, scope).matches[0]).toMatchObject({ id, access: 'unverified', approval: 'review' })
    expect(discoveryAnswer({ id, available: true }, scope).matches).toEqual([])
  })

  it('limits live MCP progress to supported adapters without claiming a particular tool is reporting', () => {
    for (const provider of ['claude', 'codex', 'gemini'] as const) {
      const answer = discoveryAnswer({ id: 'live-mcp-progress' }, { provider, exposed })
      expect(answer.matches[0]).toMatchObject({ supported: provider !== 'gemini', access: 'unverified', approval: 'none' })
    }
  })

  it.each(['create_linear_ticket', 'complete_linear_ticket'])('reports retired capability %s as unknown even with a cached binding', (id) => {
    const evidence = vi.fn()
    const scope = { provider: 'codex' as const, exposed: [...exposed, id], evidence }
    expect(discoveryAnswer({ id, topic: 'Linear', alternatives: true }, scope)).toMatchObject({
      matches: [], note: 'Unknown or removed feature. Search by topic.',
    })
    expect(discoveryAnswer({ topic: 'native Linear reporting', alternatives: true }, scope).matches)
      .not.toContainEqual(expect.objectContaining({ id }))
    expect(evidence).not.toHaveBeenCalledWith(id)
  })

  it.each(CLI_PROVIDERS)('resolves only relevant evidence and distinguishes unbound tools for %s', (provider) => {
    const evidence = vi.fn()
    const scope = { provider, exposed, evidence }
    for (let i = 0; i < 10; i++) expect(discoveryAnswer({ id: 'notify' }, scope).matches[0]).toMatchObject({
      supported: true, exposure: 'listed', access: 'available', approval: 'scope',
    })
    expect(evidence.mock.calls).toEqual(Array.from({ length: 10 }, () => ['notify']))
    expect(discoveryAnswer({ id: 'notify' }, { ...scope, exposed: [] }).matches[0]).toMatchObject({ exposure: 'absent', access: 'setup' })
    expect(evidence).toHaveBeenCalledTimes(10)
    expect(discoveryAnswer({ topic: 'needs you' }, scope).matches[0]).toMatchObject({ id: 'request_attention', access: 'available' })
    expect(discoveryAnswer({ topic: 'resolve and resume' }, scope).matches[0]).toMatchObject({
      id: 'blocker-response', owner: 'Orbit', approval: 'review',
    })
    expect(discoveryAnswer({ id: 'request_attention' }, { provider, exposed: [] }).matches[0]?.exposure).toBe('absent')
    expect(discoveryAnswer({ id: 'session-approvals' }, scope).matches[0]?.supported).toBe(provider === 'claude' || provider === 'codex')
    expect(discoveryAnswer({ id: 'chrome' }, scope).matches[0]?.supported).toBe(provider === 'claude' || provider === 'codex')
    expect(discoveryAnswer({ id: 'browser' }, scope).matches[0]?.access).toBe('unverified')
    expect(discoveryAnswer({ id: 'missing' }, scope)).toMatchObject({ matches: [], note: expect.stringContaining('removed') })
    expect(discoveryAnswer({ id: 'notify', alternatives: true }, scope).matches.map(m => m.id)).toEqual(['notify', 'set_reminder'])
    expect(discoveryAnswer({ available: true }, scope).matches).toHaveLength(5)
    expect(discoveryAnswer({ available: true }, { provider, exposed: [] }).matches).toEqual([])
    expect(discoveryAnswer({ id: 'notify' }, { provider: 'dot', exposed: [] }).matches[0]?.supported).toBe(false)
  })

  it('calls discovery through MCP using the actual binding, without running another tool', async () => {
    const capabilities = vi.fn(async (_id: string, args: Record<string, unknown>, names: readonly string[]) =>
      JSON.stringify(discoveryAnswer(args, { provider: 'codex', exposed: names })))
    const result = await answerMcp('example', {
      method: 'tools/call', id: 8, params: { name: 'orbit_capabilities', arguments: { topic: 'reminder' } },
    }, { ...handlers, reminder: undefined, capabilities }, '0.0.1')
    expect(capabilities).toHaveBeenCalledTimes(1)
    expect(capabilities.mock.calls[0]![2]).not.toContain('set_reminder')
    expect(result).toMatchObject({ result: { content: [{ text: expect.stringContaining('"exposure":"absent"') }] } })
  })

  it('discovers event proposals and verification only while the managed MCP binding is present', async () => {
    const capabilities = vi.fn(async (_id: string, args: Record<string, unknown>, names: readonly string[]) =>
      JSON.stringify(discoveryAnswer(args, { provider: 'codex', exposed: names })))
    const request = { method: 'tools/call', id: 8, params: { name: 'orbit_capabilities', arguments: { id: EVENT_TOOLS.request } } }
    for (const managed of [handlers.managed, undefined]) {
      const bound = Boolean(managed)
      const result = await answerMcp('example', request, { ...handlers, managed, capabilities }, '0.0.1')
      const names = capabilities.mock.lastCall![2]
      for (const name of [...eventTools, 'request_managed_agent_action']) expect(names.includes(name)).toBe(bound)
      const availability = `"configurable":${bound},"executable":false,"verifiable":${bound}`
      expect(result).toMatchObject({ result: { content: [{ text: expect.stringContaining(availability) }] } })
    }
    expect(capabilities).toHaveBeenCalledTimes(2)
  })

  it('keeps bound top-level tools and delegation out of a restricted worker’s available results', () => {
    const db = openDb(':memory:')
    try {
      const opts = { provider: 'codex', folder: '/workspace', model: 'fixture', instruction: 'test', permissionProfile: 'auto', effort: null } as const
      const lead = createRun(db, { ...opts, nativeRef: 'lead' })
      const child = createRun(db, { ...opts, nativeRef: 'worker', parentRef: 'codex:lead' })
      db.prepare("INSERT INTO delegation_workers(run_id, lead_id, seq, role) VALUES (?, ?, 1, 'execute')").run(child.id, lead.id)
      for (const id of ['start_side_session', 'send_to_session', 'request_project_tracker_approval', 'request_orbit_preferences', 'request_orbit_restart']) {
        const matches = (run: string, available?: boolean) =>
          JSON.parse(sessionCapabilities(db, run, { id, available }, exposed, { updater: () => ({ staged: true }) })).matches
        expect(matches(child.id)[0]).toMatchObject({ id, exposure: 'listed', access: 'denied' })
        expect(matches(child.id, true)).toEqual([])
        expect(matches(lead.id, true)).toHaveLength(1)
      }
      const handoff = () => JSON.parse(sessionCapabilities(db, child.id, { id: 'start_parent_session' }, exposed, {})).matches[0]
      expect(handoff()).toMatchObject({
        exposure: 'listed', approval: 'scope', access: 'unverified',
        limitation: expect.stringContaining('Each task needs direct user authorization'),
      })
      expect(JSON.parse(sessionCapabilities(db, child.id, { id: 'start_parent_session' }, [], {})).matches[0])
        .toMatchObject({ exposure: 'absent', access: 'setup' })
      db.prepare('INSERT INTO shift_items(id, task, folder, position, run_id) VALUES (?, ?, ?, ?, ?)')
        .run('sample-shift', 'Check the export', opts.folder, 0, lead.id)
      expect(handoff()).toMatchObject({ access: 'denied', guidance: expect.stringContaining('Shift') })
      const updater = vi.fn<NonNullable<DiscoverySources['updater']>>(() => undefined)
      for (const id of ['request_orbit_restart', 'check_orbit_update']) {
        expect(JSON.parse(sessionCapabilities(db, lead.id, { id, available: true }, exposed, { updater })).matches).toEqual([])
      }
      updater.mockReturnValue({ staged: false })
      expect(JSON.parse(sessionCapabilities(db, lead.id, { id: 'request_orbit_restart' }, exposed, { updater })).matches[0].access).toBe('setup')
      expect(updater).toHaveBeenCalledTimes(3)
      recordTrackerRefusal(db, 'codex', 'lead', 'project change')
      const independent = JSON.parse(sessionCapabilities(db, child.id, { topic: 'create a Linear issue' }, exposed, {}))
      expect(independent.note).toContain('Check tracker_permissions for independent ticket work')
      expect(independent.matches).toContainEqual(expect.objectContaining({ id: 'connectors' }))
      recordTrackerRefusal(db, 'codex', 'lead')
      const topic = JSON.parse(sessionCapabilities(db, child.id, { topic: 'create a Linear issue', alternatives: true }, exposed, {}))
      expect(topic.note).toContain('stop the tracker operation')
      for (const id of ['connectors', 'linear-projects']) {
        expect(topic.matches).not.toContainEqual(expect.objectContaining({ id }))
      }
      const linear = vi.fn(() => 'enabled' as const)
      const generic = JSON.parse(sessionCapabilities(db, child.id, { id: 'connectors', alternatives: true }, exposed, { linear }))
      expect(generic.note).toContain('stop the tracker operation')
      expect(generic.matches).not.toContainEqual(expect.objectContaining({ id: 'linear-projects' }))
      expect(linear).not.toHaveBeenCalled()
      const plugin = JSON.parse(sessionCapabilities(db, child.id, { id: 'linear-projects', alternatives: true }, exposed, {}))
      expect(plugin.note).toContain('stop the tracker operation')
      expect(plugin.matches).not.toContainEqual(expect.objectContaining({ id: 'linear-projects' }))
      expect(plugin.matches).not.toContainEqual(expect.objectContaining({ id: 'connectors' }))
      for (const query of ['set a reminder about a Jira ticket', 'set a reminder to buy concert tickets']) {
        const mixed = JSON.parse(sessionCapabilities(db, child.id, { topic: query }, exposed, {}))
        expect(mixed.matches).toContainEqual(expect.objectContaining({ id: 'set_reminder' }))
      }
      const exact = JSON.parse(sessionCapabilities(db, child.id, { id: 'set_reminder', topic: 'Linear' }, exposed, {}))
      expect(exact.matches[0].id).toBe('set_reminder')
      const close = JSON.parse(sessionCapabilities(db, child.id, { topic: 'close the issue' }, exposed, {}))
      expect(close.note).toContain('stop the tracker operation')
      expect(close.matches).not.toContainEqual(expect.objectContaining({ id: 'connectors' }))
      for (const id of ['create_linear_ticket', 'complete_linear_ticket']) {
        const removed = sessionCapabilities(db, child.id, { id }, exposed, {})
        expect(JSON.parse(removed)).toMatchObject({ matches: [], note: 'Unknown or removed feature. Search by topic.' })
      }
      const result = sessionCapabilities(db, child.id, { id: 'request_project_tracker_approval' }, exposed, {})
      expect(JSON.parse(result).matches[0]).toMatchObject({ access: 'denied', guidance: expect.stringContaining('Stop the tracker operation') })
    } finally {
      db.close()
    }
  })

  it('uses only caller metadata and relevant local state, honors denials, and never returns private identifiers', () => {
    const db = openDb(':memory:')
    try {
      const folder = '/private-project'
      const { id } = createRun(db, { provider: 'codex', folder, nativeRef: 'private-ref', model: 'private-model',
        instruction: 'private-text', permissionProfile: 'auto', effort: null })
      setSetting(db, 'codex.chrome', 'off')
      const linear = vi.fn<NonNullable<DiscoverySources['linear']>>(() => 'setup')
      const skillHint = vi.fn(() => true)
      const sites = vi.fn(() => undefined)
      const reads = vi.spyOn(StatementSync.prototype, 'get')
      const scans = vi.spyOn(StatementSync.prototype, 'all')
      const lookup = (key: string) => {
        const answer = sessionCapabilities(db, id, { id: key }, exposed, { linear, commands: { skillHint }, sites })
        expect(answer).not.toMatch(/private-|\/Users\/|secret|@|https?:\/\//)
        return JSON.parse(answer).matches[0]
      }
      for (let i = 0; i < 20; i++) expect(lookup('managed-history').access).toBe('unverified')
      expect(reads.mock.calls).toEqual(Array.from({ length: 20 }, () => [id]))
      expect(scans).not.toHaveBeenCalled()
      expect(linear).not.toHaveBeenCalled()
      expect(sites).not.toHaveBeenCalled()
      expect(skillHint).not.toHaveBeenCalled()
      const repair = 'request_managed_folder_repair'
      expect(lookup(repair)).toMatchObject({ access: 'setup', approval: 'review' })
      db.prepare('INSERT INTO managed_investigations (run_id, agent_id, token, scratch_id) VALUES (?, ?, ?, ?)')
        .run(id, 'private-agent', 'private-token', 'private-folder')
      reads.mockClear()
      expect(lookup(repair)).toMatchObject({ exposure: 'listed', access: 'unverified', approval: 'review' })
      expect(reads.mock.calls).toEqual([[id], [id]])
      expect(scans).not.toHaveBeenCalled()
      expect(lookup('chrome').access).toBe('denied')
      expect(lookup('site-pins')).toMatchObject({ approval: 'none', guidance: expect.stringContaining('⌘P') })
      expect(lookup('skills').access).toBe('unverified')
      expect(skillHint).toHaveBeenCalledWith(id, 'codex', folder)
      reads.mockClear()
      expect(lookup('linear-projects')).toMatchObject({ access: 'setup', guidance: expect.stringContaining('Settings → Plugins') })
      const setupReads = reads.mock.calls.slice()
      reads.mockClear()
      linear.mockReturnValue('enabled')
      expect(lookup('linear-projects')).toMatchObject({
        access: 'unverified', guidance: expect.stringContaining('Linear tab to verify the connection and account'),
        limitation: expect.stringContaining('For tracker operations, check this session’s provider tools'),
      })
      expect(reads.mock.calls).toEqual(setupReads)
      expect(scans).not.toHaveBeenCalled()
      expect(lookup('connectors')).toMatchObject({
        access: 'unverified', guidance: expect.stringContaining('this session’s provider tools and tool search'),
      })
      expect(sites).not.toHaveBeenCalled()
      linear.mockReturnValue('revoked')
      expect(lookup('linear-projects').access).toBe('denied')
      expect(lookup('session_cost')).toMatchObject({
        access: 'available', limitation: 'Usage may be partial. Orbit’s Linear cost ban is lifted. Post session_cost to Linear when requested and authorized.',
      })
      expect(lookup('tracker_permissions')).toMatchObject({
        access: 'available', approval: 'none', purpose: expect.stringContaining('optional Linear issue estimates'),
      })
      expect(lookup('tracker_permissions').purpose).toContain('matching existing projects')
      recordTrackerRefusal(db, 'codex', 'private-ref')
      expect(lookup('request_project_tracker_approval').access).toBe('denied')
      reads.mockClear()
      const approval = JSON.parse(sessionCapabilities(db, id, { topic: 'tracker approval' }, exposed, {}))
      expect(approval.matches).toContainEqual(expect.objectContaining({ id: 'request_project_tracker_approval', access: 'denied' }))
      expect(reads.mock.calls.filter(([key]: unknown[]) => key === 'codex:private-ref')).toHaveLength(1)
      expect(reads.mock.calls.flat()).not.toContain('global')
      expect(() => sessionCapabilities(db, 'unknown', {}, exposed, {})).toThrow(/No local/)
    } finally {
      db.close()
    }
  })
})
