import { describe, expect, it, vi } from 'vitest'
import type { ConnectorHint } from '../../../src/main/providers/types'
import { recordTrackerRefusal } from '../../../src/main/tickets/policy'
import type { SessionsDeps } from '../../../src/main/sessions'
import { bindSessionTools } from '../../../src/main/sessionTools/bind'
import { answerMcp, exposedToolNames, NATIVE_PROJECT_TOOL, type SessionToolHandlers } from '../../../src/main/sessionTools/mcp'
import { TurnWaits } from '../../../src/main/sessionTools/waits'
import { openDb } from '../../../src/main/store/db'
import { editProject, onProjectChange, projectForSession, projectList } from '../../../src/main/store/nativeProjects'
import { appendEvent, createRun, setNativeRef, setRunStatus } from '../../../src/main/store/runs'

const linearUrl = 'https://linear.app/trail-studio/project/trail-map-a1b2c3d4e5f6'
const otherLinearUrl = 'https://linear.app/trail-studio/project/offline-maps-b1c2d3e4f5a6'
const unknownProject = 'orbit://project/local_aaaaaaaa-0000-4000-8000-000000000002'
const create = { action: 'create', name: 'Trail Map' }

function setup(db: ReturnType<typeof openDb>) {
  function start(ref: string, parentRef?: string, interactive = true) {
    const { id } = createRun(db, {
      provider: 'codex', nativeRef: ref, parentRef, folder: '/fixture', model: 'fixture',
      instruction: 'Fixture instructions', permissionProfile: 'auto', effort: null,
    })
    setRunStatus(db, id, 'running')
    const text = 'Put this session in the Trail Map project.'
    appendEvent(db, id, { type: 'message', role: 'user', text, final: true, ...(interactive && { composerRequest: text }) })
    appendEvent(db, id, { type: 'turn.started' })
    return { id, url: `orbit://session/codex/${ref}` }
  }
  const lead = start('lead')
  const agentLive = vi.fn(() => true)
  const connectorSnapshot = vi.fn(async (): Promise<ConnectorHint[]> => [{ name: 'Linear', callable: true }])
  const confirm = vi.fn(async () => { throw new Error('Unexpected tracker approval') })
  const notUsed = () => { throw new Error('Unexpected dependency') }
  function bind() {
    let tools!: SessionToolHandlers
    bindSessionTools({ db } as SessionsDeps, {
      ready: Promise.resolve(), server: { bind: handlers => { tools = handlers } },
      waits: new TurnWaits(db, () => false), readUsage: notUsed, supervisor: { agentLive, connectorSnapshot },
      saveAgent: notUsed, listDrafts: notUsed, conversation: { call: notUsed }, confirmProjectApproval: confirm,
    })
    return tools
  }
  const tools = bind()
  const call = (args: unknown, runId = lead.id, signal?: AbortSignal) =>
    answerMcp(runId, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: NATIVE_PROJECT_TOOL, arguments: args } }, tools, '1', signal)
  return { start, lead, agentLive, connectorSnapshot, confirm, bind, call }
}

describe('automatic local project changes', () => {
  it('creates and links without a confirmation binding or tracker approval, once across retries', async () => {
    using db = openDb(':memory:')
    const { lead, confirm, bind, call } = setup(db)
    expect(exposedToolNames(bind())).toContain(NATIVE_PROJECT_TOOL)
    const broadcast = vi.fn()
    onProjectChange(db, broadcast)
    const { signal } = new AbortController()
    const response = await call({ ...create, linearUrl }, lead.id, signal)
    expect(confirm).not.toHaveBeenCalled()
    const [project] = projectList(db, 'Trail Map')
    expect(project).toMatchObject({ name: 'Trail Map', linearUrl, url: expect.stringMatching(/^orbit:\/\/project\/local_/) })
    expect(projectForSession(db, lead.url, project!.url)).toEqual(project)
    expect(response).toMatchObject({ result: { content: [{ text: expect.stringContaining(`${project!.url}\nLocal Linear link: ${linearUrl}`) }] } })
    expect(broadcast).toHaveBeenCalledExactlyOnceWith({ kind: 'sessionProjects', url: lead.url, projectIds: [project!.id],
      members: [{ url: lead.url, role: 'member', source: 'agent' }] })
    expect(await call({ ...create, linearUrl })).toEqual(response)
    expect(projectList(db, '')).toEqual([project])
    expect(broadcast).toHaveBeenCalledTimes(1)
  })

  it('joins by exact Orbit URL and binds only a project the calling session belongs to', async () => {
    using db = openDb(':memory:')
    const { lead, start, call, confirm } = setup(db)
    const owner = start('owner')
    const unrelated = start('unrelated')
    const project = editProject(db, owner.url, { action: 'create', name: 'Trail Map' })
    const bind = { action: 'bind', projectUrl: project.url, linearUrl }
    expect(await call(bind)).toMatchObject({ result: { isError: true, content: [{ text: expect.stringContaining('Join this Orbit project') }] } })
    expect(confirm).not.toHaveBeenCalled()
    expect(await call({ action: 'join', projectUrl: unknownProject })).toMatchObject({ result: { isError: true } })
    expect(await call({ action: 'join', projectUrl: project.url })).toMatchObject({
      result: { content: [{ text: expect.stringContaining(project.url) }] },
    })
    expect(confirm).not.toHaveBeenCalled()
    expect(projectForSession(db, lead.url, project.url)).toEqual(project)
    expect(projectForSession(db, unrelated.url, project.url)).toBeNull()
    expect(await call(bind)).toMatchObject({
      result: { content: [{ text: expect.stringContaining(`${project.url}\nLocal Linear link: ${linearUrl}`) }] },
    })
    expect(projectForSession(db, owner.url, project.url)?.linearUrl).toBe(linearUrl)
    expect(projectForSession(db, lead.url, project.url)?.linearUrl).toBe(linearUrl)
  })

  it('rejects malformed, cross-session and unsupported arguments before saving', async () => {
    using db = openDb(':memory:')
    const { call, confirm } = setup(db)
    for (const args of [
      [], null, {}, { action: 'leave', projectUrl: unknownProject },
      { ...create, sessionUrl: 'orbit://session/codex/other' }, { ...create, projectUrl: unknownProject },
      { ...create, name: ' ' }, { ...create, name: 'Wrong\nline' }, { ...create, name: 'x'.repeat(161) },
      { ...create, linearUrl: linearUrl.replace('https:', 'http:') }, { ...create, linearUrl: linearUrl + '#details' },
      { ...create, linearUrl: linearUrl.replace('/project/', '/issue/') }, { ...create, linearUrl: linearUrl.replace('linear.app', 'linear.app.example.com') },
      { action: 'join', projectUrl: 'Trail Map' }, { action: 'join', projectUrl: unknownProject + ' ' },
      { action: 'join', projectUrl: unknownProject, linearUrl },
      { action: 'bind', linearUrl }, { action: 'bind', projectUrl: unknownProject, linearUrl: null },
      { action: 'bind', projectUrl: unknownProject, linearUrl, name: 'Rename' },
    ]) expect(await call(args)).toMatchObject({ result: { isError: true } })
    expect(confirm).not.toHaveBeenCalled()
    expect(projectList(db, '')).toEqual([])
  })

  it('refuses children, delegated workers, unattended turns and inactive callers', async () => {
    using db = openDb(':memory:')
    const { lead, start, agentLive, call, confirm } = setup(db)
    const child = start('child', 'codex:lead')
    const worker = start('worker')
    db.prepare("INSERT INTO delegation_workers (run_id, lead_id, seq, role) VALUES (?, ?, 1, 'execute')").run(worker.id, lead.id)
    const background = start('background', undefined, false)
    for (const run of [child, worker, background]) {
      expect(await call(create, run.id)).toMatchObject({
        result: { isError: true, content: [{ text: expect.stringContaining('live top-level session from the Mac composer') }] },
      })
    }
    agentLive.mockReturnValue(false)
    expect(await call(create)).toMatchObject({ result: { isError: true } })
    expect(confirm).not.toHaveBeenCalled()
  })

  it.each(['aborted', 'ended', 'new message', 'replay'] as const)('does not write on a stale or invalid turn (%s)', async outcome => {
    using db = openDb(':memory:')
    const { lead, call, confirm } = setup(db)
    const controller = new AbortController()
    if (outcome === 'aborted') controller.abort()
    else {
      appendEvent(db, lead.id, { type: 'turn.completed' })
      if (outcome !== 'ended')
        appendEvent(db, lead.id, { type: 'message', role: 'user', text: 'Another request', composerRequest: 'Another request', final: true })
      if (outcome === 'replay') appendEvent(db, lead.id, { type: 'turn.started', replayed: true })
    }
    expect(await call(create, lead.id, controller.signal)).toMatchObject({ result: { isError: true } })
    expect(confirm).not.toHaveBeenCalled()
    expect(projectList(db, '')).toEqual([])
  })

  it('follows the current session address and never replaces a different Linear link', async () => {
    using db = openDb(':memory:')
    const { lead, call, confirm } = setup(db)
    const project = editProject(db, lead.url, { ...create, action: 'create', linearUrl: otherLinearUrl })
    setNativeRef(db, lead.id, 'replacement')
    expect(await call({ action: 'bind', projectUrl: project.url, linearUrl })).toMatchObject({
      result: { isError: true, content: [{ text: expect.stringContaining('different Linear link') }] },
    })
    expect(projectForSession(db, 'orbit://session/codex/replacement', project.url)?.linearUrl).toBe(otherLinearUrl)
    expect(confirm).not.toHaveBeenCalled()
  })

  it('reuses a verified external identity after a rename, without reviving a dismissed membership', async () => {
    using db = openDb(':memory:')
    const { lead, start, call, confirm } = setup(db)
    const peer = start('peer')
    const changed = vi.fn()
    onProjectChange(db, changed)
    const args = { ...create, linearUrl }
    const renamed = { ...args, name: 'New title', linearUrl: linearUrl.replace('trail-map', 'new-title') }
    await Promise.all([call(args), call(args)])
    const [project] = projectList(db, '')
    expect(changed).toHaveBeenCalledOnce()
    expect(await call(renamed, peer.id)).toMatchObject({
      result: { content: [{ text: expect.stringContaining(project!.url) }] },
    })
    expect(projectList(db, '')).toEqual([project])
    expect(changed).toHaveBeenCalledTimes(2)
    expect(projectForSession(db, peer.url, project!.url)).toEqual(project)
    editProject(db, peer.url, { action: 'leave', projectUrl: project!.url })
    expect(await call(renamed, peer.id)).toMatchObject({ result: { isError: true } })
    expect(projectForSession(db, peer.url, project!.url)).toBeNull()
    expect(projectForSession(db, lead.url, project!.url)).toEqual(project)
    expect(changed).toHaveBeenCalledTimes(3)
    expect(confirm).not.toHaveBeenCalled()
  })

  it('keeps a deliberate unlink across retries and renames until the user restores the link', async () => {
    using db = openDb(':memory:')
    const { lead, call, start } = setup(db)
    const peer = start('peer')
    await call({ ...create, linearUrl })
    const [p] = projectList(db, '')
    const bind = { action: 'bind' as const, projectUrl: p!.url, linearUrl }
    editProject(db, lead.url, { ...bind, linearUrl: null })
    expect(await call(bind)).toMatchObject({ result: { isError: true } })
    expect(await call({ ...create, linearUrl: linearUrl.replace('trail-map', 'renamed') }, peer.id))
      .toMatchObject({ result: { isError: true } })
    expect(projectList(db, '')).toEqual([{ id: p!.id, name: create.name, url: p!.url }])
    editProject(db, lead.url, bind)
    await call({ ...create, linearUrl }, peer.id)
    expect(projectForSession(db, peer.url, p!.url)).toEqual(p)
  })

  it('does not claim a shared project based on its title or recreate a dismissed local membership', async () => {
    using db = openDb(':memory:')
    const { lead, call, start, connectorSnapshot } = setup(db)
    const peer = start('peer')
    await call(create)
    const [p] = projectList(db, '')
    await call({ action: 'join', projectUrl: p!.url }, peer.id)
    expect(connectorSnapshot).not.toHaveBeenCalled()
    expect(await call({ ...create, linearUrl })).toMatchObject({ result: { isError: true } })
    expect(projectForSession(db, peer.url, p!.url)?.linearUrl).toBeUndefined()
    editProject(db, lead.url, { action: 'leave', projectUrl: p!.url })
    expect(await call(create)).toMatchObject({ result: { isError: true } })
    expect(projectList(db, '')).toEqual([p])
    expect(projectForSession(db, lead.url, p!.url)).toBeNull()
    const replacement = editProject(db, lead.url, { action: 'create', name: create.name })
    expect(await call(create)).toMatchObject({
      result: { content: [{ text: expect.stringContaining(replacement.url) }] },
    })
    expect(projectForSession(db, lead.url, p!.url)).toBeNull()
    expect(projectList(db, '')).toEqual([replacement, p])
  })

  it('honors disabled connectors and refusals without blocking local projects', async () => {
    using db = openDb(':memory:')
    const { call, connectorSnapshot } = setup(db)
    for (const flag of [{ enabled: false }, { needsAuth: true }, { callable: false }]) {
      connectorSnapshot.mockResolvedValueOnce([{ name: 'Linear', ...flag }])
      expect(await call({ ...create, linearUrl })).toMatchObject({ result: { isError: true } })
    }
    connectorSnapshot.mockResolvedValueOnce([{ name: 'Linear', enabled: false }, { name: 'Linear', enabled: false }])
    expect(await call({ ...create, linearUrl })).toMatchObject({ result: { isError: true } })
    recordTrackerRefusal(db, 'codex', 'lead')
    expect(await call({ ...create, linearUrl })).toMatchObject({ result: { isError: true } })
    expect(projectList(db, '')).toEqual([])
    await call(create)
    expect(projectList(db, '')).toHaveLength(1)
    expect(connectorSnapshot).toHaveBeenCalledTimes(4)
  })

  it.each(['ref', 'turn', 'refusal', 'abort'])('rejects a connector result after a change in %s', async change => {
    using db = openDb(':memory:')
    const { lead, call, connectorSnapshot } = setup(db)
    const controller = new AbortController()
    connectorSnapshot.mockImplementationOnce(async () => {
      if (change === 'ref') setNativeRef(db, lead.id, 'replacement')
      if (change === 'turn') {
        appendEvent(db, lead.id, { type: 'turn.completed' })
        appendEvent(db, lead.id, { type: 'message', role: 'user', text: 'New turn', composerRequest: 'New turn', final: true })
        appendEvent(db, lead.id, { type: 'turn.started' })
      }
      if (change === 'refusal') recordTrackerRefusal(db, 'codex', 'lead')
      if (change === 'abort') controller.abort()
      return [{ name: 'Linear', callable: true }]
    })
    expect(await call({ ...create, linearUrl }, lead.id, controller.signal)).toMatchObject({ result: { isError: true } })
    expect(projectList(db, '')).toEqual([])
  })
})
