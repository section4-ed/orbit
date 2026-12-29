import { describe, expect, it, vi } from 'vitest'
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
  const confirm = vi.fn(async (_detail: string, _signal?: AbortSignal) => true)
  const notUsed = () => { throw new Error('Unexpected dependency') }
  function bind(withConfirmation = true) {
    let tools!: SessionToolHandlers
    bindSessionTools({ db } as SessionsDeps, {
      ready: Promise.resolve(), server: { bind: handlers => { tools = handlers } },
      waits: new TurnWaits(db, () => false), readUsage: notUsed, supervisor: { agentLive, connectorSnapshot: notUsed },
      saveAgent: notUsed, conversation: { call: notUsed }, confirmProjectApproval: notUsed,
      ...(withConfirmation && { confirmNativeProject: confirm }),
    })
    return tools
  }
  const tools = bind()
  const call = (args: unknown, runId = lead.id, signal?: AbortSignal) =>
    answerMcp(runId, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: NATIVE_PROJECT_TOOL, arguments: args } }, tools, '1', signal)
  return { start, lead, agentLive, confirm, bind, call }
}

describe('reviewing a native project change', () => {
  it('lists the tool only with a confirmation binding and saves an approved create with its local Linear link', async () => {
    using db = openDb(':memory:')
    const { lead, confirm, bind, call } = setup(db)
    expect(exposedToolNames(bind(false))).not.toContain(NATIVE_PROJECT_TOOL)
    expect(exposedToolNames(bind())).toContain(NATIVE_PROJECT_TOOL)
    const broadcast = vi.fn()
    onProjectChange(db, broadcast)
    const { signal } = new AbortController()
    confirm.mockImplementationOnce(async (detail, actualSignal) => {
      expect(detail).toContain('Create the Orbit project "Trail Map"')
      expect(detail).toContain(lead.url)
      expect(detail).toContain(linearUrl)
      expect(detail).toContain('A Linear link grants no tracker access or permissions.')
      expect(actualSignal).toBe(signal)
      expect(projectList(db, '')).toEqual([])
      expect(broadcast).not.toHaveBeenCalled()
      return true
    })
    const response = await call({ ...create, linearUrl }, lead.id, signal)
    expect(confirm).toHaveBeenCalledOnce()
    const [project] = projectList(db, 'Trail Map')
    expect(project).toMatchObject({ name: 'Trail Map', linearUrl, url: expect.stringMatching(/^orbit:\/\/project\/local_/) })
    expect(projectForSession(db, lead.url, project!.url)).toEqual(project)
    expect(response).toMatchObject({ result: { content: [{ text: expect.stringContaining(`${project!.url}\nLocal Linear link: ${linearUrl}`) }] } })
    expect(broadcast).toHaveBeenCalledExactlyOnceWith({ kind: 'sessionProjects', url: lead.url, projectIds: [project!.id],
      members: [{ url: lead.url, role: 'member' }] })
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
    expect(await call(bind)).toMatchObject({ result: { isError: true, content: [{ text: expect.stringContaining('must belong') }] } })
    expect(confirm).not.toHaveBeenCalled()
    expect(await call({ action: 'join', projectUrl: unknownProject })).toMatchObject({ result: { isError: true } })
    expect(await call({ action: 'join', projectUrl: project.url })).toMatchObject({
      result: { content: [{ text: expect.stringContaining(project.url) }] },
    })
    expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining(project.url), undefined)
    expect(projectForSession(db, lead.url, project.url)).toEqual(project)
    expect(projectForSession(db, unrelated.url, project.url)).toBeNull()
    expect(await call(bind)).toMatchObject({
      result: { content: [{ text: expect.stringContaining(`${project.url}\nLocal Linear link: ${linearUrl}`) }] },
    })
    expect(projectForSession(db, owner.url, project.url)?.linearUrl).toBe(linearUrl)
    expect(projectForSession(db, lead.url, project.url)?.linearUrl).toBe(linearUrl)
  })

  it('rejects malformed, cross-session and unsupported arguments before review', async () => {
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

  it.each(['declined', 'aborted', 'ended', 'ref changed', 'new turn'] as const)('does not save after review when %s', async outcome => {
    using db = openDb(':memory:')
    const { lead, agentLive, call, confirm } = setup(db)
    const controller = new AbortController()
    confirm.mockImplementationOnce(async () => {
      if (outcome === 'declined') return false
      if (outcome === 'aborted') controller.abort()
      if (outcome === 'ended') agentLive.mockReturnValue(false)
      if (outcome === 'ref changed') setNativeRef(db, lead.id, 'replacement')
      if (outcome === 'new turn') {
        appendEvent(db, lead.id, { type: 'turn.completed' })
        appendEvent(db, lead.id, { type: 'message', role: 'user', text: 'Another request', composerRequest: 'Another request', final: true })
        appendEvent(db, lead.id, { type: 'turn.started' })
      }
      return true
    })
    const response = await call(create, lead.id, controller.signal)
    if (outcome === 'declined') expect(response).toMatchObject({ result: { content: [{ text: expect.stringContaining('declined') }] } })
    else expect(response).toMatchObject({ result: { isError: true } })
    expect(confirm).toHaveBeenCalledOnce()
    expect(projectList(db, '')).toEqual([])
  })

  it('preserves a newer Linear link when the project changes during review', async () => {
    using db = openDb(':memory:')
    const { lead, call, confirm } = setup(db)
    const project = editProject(db, lead.url, { action: 'create', name: 'Trail Map' })
    confirm.mockImplementationOnce(async () => {
      editProject(db, lead.url, { action: 'bind', projectUrl: project.url, linearUrl: otherLinearUrl })
      return true
    })
    expect(await call({ action: 'bind', projectUrl: project.url, linearUrl })).toMatchObject({
      result: { isError: true, content: [{ text: expect.stringContaining('changed during review') }] },
    })
    expect(projectForSession(db, lead.url, project.url)?.linearUrl).toBe(otherLinearUrl)
  })

  it('allows only one pending review per session and clears it after a decline', async () => {
    using db = openDb(':memory:')
    const { call, confirm } = setup(db)
    confirm.mockImplementationOnce(async () => {
      expect(await call(create)).toMatchObject({
        result: { isError: true, content: [{ text: expect.stringContaining('already open for this session') }] },
      })
      return false
    })
    await call(create)
    expect(confirm).toHaveBeenCalledOnce()
    expect(projectList(db, '')).toEqual([])
    expect(await call(create)).toMatchObject({ result: { content: [{ text: expect.stringContaining('belongs to the local Orbit project') }] } })
    expect(confirm).toHaveBeenCalledTimes(2)
  })
})
