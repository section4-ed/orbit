// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { StatementSync } from 'node:sqlite'
import { setImmediate as settle } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { expect, it, onTestFinished, vi } from 'vitest'
import { MAX_ATTACHMENTS, MAX_IMAGE_BYTES, MAX_MESSAGE_FILE_BYTES } from '../../../src/shared/attachments'
import type { CliProvider, NormalizedEvent } from '../../../src/shared/types'
import * as attachments from '../../../src/main/attachments'
import { macOSBlocks } from '../../../src/main/folderGrant'
import { answerStartProposal, managedRequests, proposeStart, startProposals, type Pending } from '../../../src/main/managedRequests'
import { dropWaitingFollowUps, wakeFollowUps } from '../../../src/main/mobile/controls'
import { mobileHome } from '../../../src/main/mobile/home'
import * as mobileMessages from '../../../src/main/mobile/message'
import { mobileRun, selected, targetOf, type MobileDeps } from '../../../src/main/mobile/run'
import { approval as copilotApproval, form as copilotForm } from '../../../src/main/providers/copilot/requests'
import { DeliveryCancelledError } from '../../../src/main/providers/types'
import { ClaudeAdapter } from '../../../src/main/providers/claude/adapter'
import { FakeClaude, liveModelFixture } from '../providers/fakeClaude'
import { noSkills } from '../providers/fakeAppServer'
import { FakeAdapter } from '../../../src/main/providers/fake'
import { currentComposerRequest } from '../../../src/main/sessionTools/directedChild'
import { openDb } from '../../../src/main/store/db'
import { appendEvent, createRun, getRun, openDelivery, setRunDone, setRunModel } from '../../../src/main/store/runs'
import { RunSupervisor } from '../../../src/main/supervisor'
import { deferred } from '../../deferred'
import { msg } from '../helpers'

const queuedFile = { mediaType: 'text/plain', name: 'totals.txt', data: 'dGVzdA==' }

class BoundFake extends FakeAdapter {
  private turn?: string
  private deliveries = new Map<string, { request: unknown; generation: string }>()

  override emit(id: string, event: NormalizedEvent) {
    if (event.type === 'turn.started') this.turn = event.turnId
    else if (event.type === 'turn.completed') this.turn = undefined
    else if (event.type === 'request.opened') {
      this.deliveries.set(event.providerRequestId, { request: event.prompt,
        generation: this.provider === 'copilot' ? event.providerRequestId : randomUUID() })
    } else if (event.type === 'request.closed') this.deliveries.delete(event.providerRequestId)
    super.emit(id, event)
  }

  currentRequest(_id: string, key: string) { return this.deliveries.get(key) }
  currentStopTurn(_id: string, _ref: string) { return this.turn }
  async interruptCurrentTurn(id: string, _ref: string, turn: string, beforeWrite: () => void) {
    if (this.turn !== turn) return false
    beforeWrite()
    await this.interrupt(id)
    return true
  }
}

async function setup(provider: CliProvider = 'codex') {
  const root = mkdtempSync('/private/tmp/orbit721-controls-test-')
  vi.stubEnv('ORBIT_HOME', root)
  const db = openDb(join(root, 'state.db'))
  let active = true
  let interactive = true
  onTestFinished(() => {
    active = false
    db.close()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })
  const agents = {
    codex: new BoundFake('codex'), claude: new FakeAdapter('claude'),
    gemini: new BoundFake('gemini'), copilot: new BoundFake('copilot'), dot: new FakeAdapter('dot'),
  }
  const agent = agents[provider]
  const wake = (id: string) => wakeFollowUps(db, [id])
  const supervisor = new RunSupervisor(db, agents, wake, {}, { onDeliveryIdle: wake })
  const run = await supervisor.startRun(provider, msg('Check the totals'), { folder: root })
  const deps: MobileDeps = { db, supervisor, home: root, sources: [], folderChecks: macOSBlocks(),
    interactive: () => interactive, claude: { currentRequest: () => undefined },
    codex: agents.codex, gemini: agents.gemini, copilot: agents.copilot, copilotHome: () => provider === 'copilot' }
  const emit = (event: NormalizedEvent) => agent.emit(run.id, event)
  emit({ type: 'turn.started', turnId: 'turn-a' })
  const target = targetOf(run, true, provider === 'copilot')!
  const card = 'opaque-card'
  const send = (raw: object, peer = 'phone') => mobileRun(deps, target, 'phone', () => active, card)(peer, { session: card, ...raw })
  const read = async () => {
    const result = await send({ action: 'read' })
    if (!('controls' in result) || !result.controls) throw new Error('Missing active turn controls')
    return result.controls.generation
  }
  const home = mobileHome(deps, 'phone', () => active)
  return { run, deps, agent, emit, send, read, target, root, supervisor, home,
    optOut: () => { interactive = false }, revoke: () => { active = false } }
}

it('requires an opted-in Home card, an authenticated peer and the same confirmed turn to stop', async () => {
  const h = await setup()
  const generation = await h.read()
  const request = { action: 'stop', id: 'stop', generation, confirmed: true }
  expect(await h.send(request, 'stranger')).toEqual({ status: 'denied' })
  const single = mobileRun(h.deps, h.target, 'phone', () => true)
  expect(await single('phone', { ...request, session: h.run.id })).toEqual({ status: 'denied' })
  expect(await single('phone', { action: 'read' })).not.toHaveProperty('controls')
  expect(await single('phone', { action: 'read' })).not.toHaveProperty('queueAttachments')
  expect(await h.send({ ...request, confirmed: false })).toEqual({ status: 'invalid' })
  h.emit({ type: 'turn.completed' })
  h.emit({ type: 'turn.started', turnId: 'turn-b' })
  expect(await h.send(request)).toEqual({ status: 'stale' })
  const fresh = { ...request, generation: await h.read() }
  expect(await h.send(fresh)).toEqual({ status: 'stopRequested' })
  expect(await h.send(fresh)).toEqual({ status: 'stopRequested' })
  expect(await h.send({ ...fresh, confirmed: false })).toEqual({ status: 'conflict' })
  expect(h.agent.callsOf('interrupt')).toHaveLength(1)
  h.optOut()
  expect(await h.send({ ...fresh, id: 'another' })).toEqual({ status: 'denied' })
})

it('keeps managed-agent and start proposals on the Mac and blocks stale queue and steer offers', async () => {
  const h = await setup()
  const steer = vi.fn()
  h.deps.steer = { current: () => true, send: steer }
  const generation = await h.read()
  const queued = { action: 'queue', id: 'queue', generation, text: 'Keep this draft' }
  const steering = { ...queued, action: 'steer', id: 'steer' }
  const pending = managedRequests(h.deps.db)
  pending.set(h.run.id, { expiresAt: Date.now() + 60_000 } as Pending)
  const blocked = { blocked: 'Review this proposal on your Mac.', controls: { queue: false, steer: false, stop: true } }
  expect(await h.send({ action: 'read' })).toMatchObject(blocked)
  expect(await h.send({ action: 'read' })).not.toHaveProperty('settings')
  expect(await h.send(queued)).toEqual({ status: 'busy' })
  expect(await h.send(steering)).toEqual({ status: 'stale' })
  expect(await h.send({ ...queued, action: 'reply' })).toEqual({ status: 'busy' })
  pending.delete(h.run.id)

  const proposed = proposeStart(h.deps.db, h.run.id, { topLevel: true, provider: 'codex', model: 'fixture',
    folder: h.root, task: 'Private synthetic proposal' }, 60_000)
  const [proposal] = startProposals(h.deps.db, h.run.id)
  onTestFinished(() => { answerStartProposal(h.deps.db, h.run.id, proposal!.id, false) })
  const page = await h.send({ action: 'read' })
  expect(page).toMatchObject(blocked)
  expect(JSON.stringify(page)).not.toContain('Private synthetic proposal')
  expect(await h.send(queued)).toEqual({ status: 'busy' })
  expect(await h.send(steering)).toEqual({ status: 'stale' })
  expect(steer).not.toHaveBeenCalled()
  expect(h.agent.callsOf('send')).toHaveLength(0)
  expect(await h.send({ action: 'receipt', id: queued.id })).toEqual({ status: 'missing' })
  expect(answerStartProposal(h.deps.db, h.run.id, proposal!.id, false)).toBe(true)
  await expect(proposed).resolves.toBe('dismissed')
  expect(await h.send({ action: 'read' })).toMatchObject({ controls: { queue: true, steer: true, stop: true } })
})

it('keeps conflicting, incomplete and expired plan reviews off the phone and rejects a stale decision', async () => {
  const h = await setup()
  const answer = vi.fn()
  h.deps.planReviews = () => true
  h.deps.answerManaged = answer
  const pending = managedRequests(h.deps.db)
  const draft = { id: randomUUID(), revision: 1, definition: { schemaVersion: 2 as const, name: 'Digest', instructions: 'Read notes.' } }
  const request = (instructions: string) => ({
    expiresAt: Date.now() + 30_000, project: { folder: h.root },
    view: { action: 'revise', id: randomUUID(), draft, config: null,
      proposed: { ...draft, revision: 2, definition: { ...draft.definition, instructions } } },
  } as Pending)
  const read = () => h.send({ action: 'read', planGeneration: '' })
  for (const text of ['Hide\u202ethis', '界'.repeat(18_000)]) {
    pending.set(h.run.id, request(text))
    expect(await read()).toMatchObject({ reviewOnMac: true })
    expect(await read()).not.toHaveProperty('prompt')
  }
  const live = request('Summarize the notes.')
  pending.set(h.run.id, live)
  const page = await read()
  if (!('prompt' in page) || !page.prompt) throw new Error('Expected a plan')
  const save = { action: 'savePlan', id: 'plan', generation: page.prompt.generation }
  const controller = new AbortController()
  const concurrent = proposeStart(h.deps.db, h.run.id, { topLevel: true, provider: 'codex', model: 'fixture',
    folder: h.root, task: 'Separate proposal' }, 30_000, controller.signal)
  expect(await read()).not.toHaveProperty('prompt')
  expect(await h.send(save)).toEqual({ status: 'stale' })
  controller.abort()
  await concurrent
  h.deps.approvals = { forSession: (provider, sessionId) => [{
    id: 'external', provider, sessionId, tool: 'Read', details: [], reason: null, cwd: null, always: null,
    cut: null, expandable: false, at: '', expiresAt: '',
  }] }
  expect(await read()).not.toHaveProperty('prompt')
  expect(await h.send(save)).toEqual({ status: 'stale' })
  delete h.deps.approvals
  live.expiresAt = Date.now() - 1
  expect(await h.send(save)).toEqual({ status: 'stale' })
  expect(answer).not.toHaveBeenCalled()
})

it('allows Copilot only through an opted-in Home target and stops only its exact native turn', async () => {
  const h = await setup('copilot')
  expect(targetOf(h.run)).toBeUndefined()
  expect(targetOf({ ...h.run, extraFolders: [h.root] }, true)).toBeUndefined()
  expect(targetOf({ ...h.run, permissionProfile: 'full' }, true)).toBeUndefined()
  expect(await mobileRun(h.deps, h.target, 'phone', () => true)('phone', { action: 'read' })).toEqual({ status: 'denied' })
  expect(await h.send({ action: 'read' })).toMatchObject({ controls: { queue: true, steer: false, stop: true } })
  const old = { action: 'stop', id: 'stop', generation: await h.read(), confirmed: true }
  h.emit({ type: 'turn.completed' })
  h.emit({ type: 'turn.started', turnId: 'turn-b' })
  expect(await h.send(old)).toEqual({ status: 'stale' })
  const generation = await h.read()
  expect(await h.send({ action: 'steer', id: 'steer', text: 'Focus', generation })).toEqual({ status: 'stale' })
  expect(await h.send({ ...old, generation, confirmed: false })).toEqual({ status: 'invalid' })
  expect(await h.send({ ...old, generation })).toEqual({ status: 'stopRequested' })
  expect(await h.send({ ...old, generation })).toEqual({ status: 'stopRequested' })
  expect(h.agent.callsOf('interrupt')).toHaveLength(1)
  h.optOut()
  expect(selected(h.deps, h.target, undefined, true, true)).toBeUndefined()
  expect(await h.send({ action: 'read' })).toEqual({ status: 'denied' })
})

it('answers only the current Copilot approval and moves incomplete tool reviews to the Mac', async () => {
  const h = await setup('copilot')
  const open = (rawInput: object, options: object[], kind = 'execute') => {
    const view = copilotApproval({ toolCall: { toolCallId: 'call', kind, title: 'Run fixture', rawInput }, options })!
    const providerRequestId = randomUUID()
    h.emit({ type: 'request.opened', kind: 'approval', providerRequestId, prompt: view.prompt })
    return providerRequestId
  }
  const once = { kind: 'allow_once', optionId: 'allow' }
  const incomplete = open({ fileName: '/fixture/notes.txt' }, [once], 'edit')
  const fallback = await h.send({ action: 'read' })
  expect(fallback).toMatchObject({ blocked: 'Review this request on your Mac.', controls: { queue: false, stop: true } })
  expect(fallback).not.toHaveProperty('prompt')
  h.emit({ type: 'request.closed', providerRequestId: incomplete })
  const denyOnly = open({ command: 'printf one\t\u200b' }, [{ kind: 'allow_always', optionId: 'always' }])
  const first = await h.send({ action: 'read' })
  if (!('prompt' in first) || !first.prompt || first.prompt.kind !== 'approval') throw new Error('Missing Copilot approval')
  expect(first.prompt).toMatchObject({ allow: false, deny: true })
  expect(first.prompt.details).toContain('\\t\\u200b')
  const allow = { action: 'allowOnce', id: 'decision', generation: first.prompt.generation }
  expect(await h.send(allow)).toEqual({ status: 'invalid' })
  h.emit({ type: 'request.closed', providerRequestId: denyOnly })
  const freshId = open({ command: 'printf one\t\u200b' }, [once])
  expect(await h.send(allow)).toEqual({ status: 'stale' })
  const page = await h.send({ action: 'read' })
  if (!('prompt' in page) || !page.prompt) throw new Error('Missing replacement approval')
  expect(await h.send({ ...allow, generation: page.prompt.generation })).toEqual({ status: 'answered' })
  expect(h.agent.callsOf('answer')).toMatchObject([{ providerRequestId: freshId, answer: { kind: 'approval', decision: 'accept' } }])
})

it('answers the visible fields of a Copilot native form through the existing answer path', async () => {
  const h = await setup('copilot')
  const view = copilotForm({ mode: 'form', message: 'Which format?', requestedSchema: { type: 'object', properties: {
    nativeKey: { title: 'Choose a format', type: 'string', enum: ['Text', 'CSV'] },
  } } })!
  const providerRequestId = randomUUID()
  h.emit({ type: 'request.opened', kind: 'question', providerRequestId, prompt: view.prompt })
  const page = await h.send({ action: 'read' })
  if (!('prompt' in page) || !page.prompt) throw new Error('Missing Copilot question')
  expect(page.prompt).toMatchObject({ kind: 'question', questions: [{ text: 'Choose a format', header: 'Which format?', freeText: false }] })
  expect(JSON.stringify(page.prompt)).not.toContain('nativeKey')
  const answer = { action: 'answer', id: 'copilot-form', generation: page.prompt.generation }
  expect(await h.send({ ...answer, answers: [{ choices: [], text: 'PDF' }] })).toEqual({ status: 'invalid' })
  expect(await h.send({ ...answer, answers: [{ choices: [1], text: '' }] })).toEqual({ status: 'answered' })
  expect(h.agent.callsOf('answer')).toMatchObject([{ providerRequestId, answer: { kind: 'question', answers: { nativeKey: 'CSV' } } }])
  h.optOut()
  expect(await h.send({ action: 'read' })).toEqual({ status: 'denied' })
})

it.each(['queue', 'steer'])('accepts a full-length %s without draft sync and still bounds metadata', async action => {
  const h = await setup()
  const send = vi.fn(async () => ({ turnId: 'turn-a' }))
  h.deps.steer = { current: () => true, send }
  const text = '界'.repeat(100_000)
  const request = { action, generation: await h.read(), text, id: 'plain' }
  expect(await h.send({ ...request, generation: 'x'.repeat(8192) })).toEqual({ status: 'invalid' })
  expect(await h.send({ ...request, text: text + 'x' })).toEqual({ status: 'invalid' })
  if (action === 'queue') {
    expect(await h.send(request)).toEqual({ status: 'queued' })
    h.emit({ type: 'turn.completed' })
    await vi.waitFor(() => expect(h.agent.callsOf('send')).toMatchObject([{ text }]))
  } else {
    expect(await h.send(request)).toEqual({ status: 'accepted' })
    expect(send).toHaveBeenCalledExactlyOnceWith(h.run.id, expect.objectContaining({
      input: [expect.objectContaining({ type: 'text', text })],
    }), expect.any(Function))
  }
})

it.each(['queue', 'steer'])('checks shared text separately from the %s control envelope and clears only once', async action => {
  const h = await setup()
  const changed = vi.fn()
  h.deps.replyDrafts = () => true
  h.deps.replyDraftChanged = changed
  h.deps.steer = { current: () => true, send: async () => ({ turnId: 'turn-a' }) }
  const generation = await h.read()
  const read = async () => {
    const result = await h.send({ action: 'read', draftRevision: '', longText: true })
    if (!('replyDraft' in result) || !result.replyDraft) throw Error('Draft not returned')
    return result.replyDraft
  }
  const text = '界'.repeat(100_000)
  const draftRevision = (await read()).revision
  expect(await h.send({ action: 'saveDraft', text, draftRevision, longText: true })).toMatchObject({ status: 'ok' })
  const request = { action, generation, text, draftRevision: (await read()).revision, id: 'long' }
  expect(await h.send({ ...request, generation: 'x'.repeat(8192) })).toEqual({ status: 'invalid' })
  expect(await h.send({ ...request, text: 'different' })).toEqual({ status: 'stale' })
  expect((await read()).text).toBe(text)
  const receipt = { status: action === 'queue' ? 'queued' : 'accepted' }
  expect(await h.send(request)).toEqual(receipt)
  expect(await h.send(request)).toEqual(receipt)
  expect((await read()).text).toBe('')
  expect(changed).toHaveBeenCalledTimes(2)
  if (action === 'queue') {
    h.emit({ type: 'turn.completed' })
    await vi.waitFor(async () => expect(await h.send({ action: 'receipt', id: request.id })).toEqual({ status: 'accepted' }))
  }
})

it.each([false, true])('restores a dropped queued draft only when no new edit replaced it (%s)', async changed => {
  const h = await setup()
  h.deps.replyDrafts = () => true
  const read = async () => {
    const result = await h.send({ action: 'read', draftRevision: '' })
    if (!('replyDraft' in result) || !result.replyDraft) throw Error('Missing draft')
    return result.replyDraft
  }
  const text = 'Keep this follow-up'
  await h.send({ action: 'saveDraft', draftRevision: (await read()).revision, text })
  expect(await h.send({ action: 'queue', generation: await h.read(), id: 'queued', text, draftRevision: (await read()).revision }))
    .toEqual({ status: 'queued' })
  expect((await read()).text).toBe('')
  if (changed) await h.send({ action: 'saveDraft', draftRevision: (await read()).revision, text: 'New' })
  dropWaitingFollowUps(h.deps.db)
  expect((await read()).text).toBe(changed ? 'New' : text)
})

it('retires the dispatched steer even if controls change before its acknowledgement', async () => {
  const h = await setup()
  let enabled = true
  h.deps.replyDrafts = () => enabled
  h.deps.steer = { current: () => true, send: async () => {
    enabled = false
    return { turnId: 'turn-a' }
  } }
  const generation = await h.read()
  const text = 'Continue'
  const result = await h.send({ action: 'saveDraft', draftRevision: 'empty', text })
  if (!('replyDraft' in result) || !result.replyDraft) throw Error('Draft not returned')
  expect(await h.send({ action: 'steer', generation, text, draftRevision: result.replyDraft.revision, id: 'accepted' }))
    .toEqual({ status: 'accepted' })
  enabled = true
  expect(await h.send({ action: 'read', draftRevision: '' })).toMatchObject({ replyDraft: { text: '' } })
})

it('stores an accepted steer receipt after losing the gateway but fences the old connection', async () => {
  const h = await setup()
  h.deps.replyDrafts = () => true
  h.deps.steer = { current: () => true, send: async () => {
    h.revoke()
    return { turnId: 'turn-a' }
  } }
  const generation = await h.read()
  const text = 'Continue'
  const result = await h.send({ action: 'saveDraft', draftRevision: 'empty', text })
  if (!('replyDraft' in result) || !result.replyDraft) throw Error('Draft not returned')
  const request = { action: 'steer', generation, text, draftRevision: result.replyDraft.revision, id: 'ack' }
  expect(await h.send(request)).toEqual({ status: 'denied' })
  const reconnect = mobileRun(h.deps, h.target, 'phone', () => true, 'opaque-card')
  expect(await reconnect('phone', { session: 'opaque-card', action: 'receipt', id: 'ack' })).toEqual({ status: 'accepted' })
  expect(await reconnect('phone', { session: 'opaque-card', action: 'read', draftRevision: '' })).toMatchObject({ replyDraft: { text: '' } })
})

it('queues a single text follow-up behind the named turn and tracks final delivery', async () => {
  const h = await setup()
  const request = { action: 'queue', id: 'queue', generation: await h.read(), text: 'Check another total' }
  expect(await h.send({ ...request, images: [] })).toEqual({ status: 'invalid' })
  expect(await h.send({ ...request, padding: 'x'.repeat(8192) })).toEqual({ status: 'invalid' })
  expect(await h.send(request)).toEqual({ status: 'queued' })
  expect(await h.send(request)).toEqual({ status: 'queued' })
  expect(await h.send({ ...request, id: 'second' })).toEqual({ status: 'busy' })
  expect(h.agent.callsOf('send')).toHaveLength(0)
  h.emit({ type: 'turn.completed' })
  await vi.waitFor(async () => expect(await h.send({ action: 'receipt', id: request.id })).toEqual({ status: 'accepted' }))
  expect(h.agent.callsOf('send')).toEqual([{ method: 'send', runId: h.run.id, text: request.text }])
  const requestNow = () => currentComposerRequest(h.deps.db, getRun(h.deps.db, h.run.id)!, 'parent')
  expect(requestNow()).toBeUndefined()
  h.emit({ type: 'turn.started', turnId: 'turn-b' })
  expect(requestNow()?.text).toBe(request.text)
})

it('advertises queued attachments with controls and saves an attachment-only follow-up at dispatch', async () => {
  const h = await setup()
  const bytes = Buffer.alloc(12 * 1024, 1)
  const image = { mediaType: 'image/png', data: bytes.toString('base64') }
  const request = { action: 'queue', id: 'uploads', generation: await h.read(), text: '', images: [image, queuedFile] }
  expect(await h.send({ action: 'read' })).toMatchObject({ queueAttachments: true, controls: { queue: true } })
  expect(await h.send(request)).toEqual({ status: 'queued' })
  expect(await h.send(request)).toEqual({ status: 'queued' })
  expect(await h.send({ ...request, images: [image, { ...queuedFile, data: 'YQ==' }] })).toEqual({ status: 'conflict' })
  expect(await h.send({ ...request, images: [image, { ...queuedFile, name: 'renamed.txt' }] })).toEqual({ status: 'conflict' })
  await expect(readdir(join(h.root, 'attachments'))).rejects.toHaveProperty('code', 'ENOENT')
  h.emit({ type: 'turn.completed' })
  await vi.waitFor(async () => expect(await h.send({ action: 'receipt', id: request.id })).toEqual({ status: 'accepted' }))
  expect(await h.send(request)).toEqual({ status: 'accepted' })
  expect(h.agent.callsOf('send')).toMatchObject([{ text: '', images: [
    { mediaType: 'image/png' }, { mediaType: 'text/plain', name: queuedFile.name },
  ] }])
  const [sentImage, sentFile] = h.agent.callsOf('send')[0]!.images!
  expect(await readFile(sentImage!.path)).toEqual(bytes)
  expect(await readFile(sentFile!.path, 'utf8')).toBe('test')
  expect(await h.send({ action: 'read' })).not.toHaveProperty('queueAttachments')
})

it('rejects invalid queued uploads before reserving or saving anything', async () => {
  const h = await setup()
  const request = { action: 'queue', id: 'invalid-uploads', generation: await h.read(), text: 'Check this file' }
  const payloads = [
    { text: ' ', images: [] },
    { text: '/command', images: [queuedFile] },
    { images: [queuedFile], confirmed: true },
    { images: [queuedFile], generation: 'x'.repeat(8192) },
    { images: [{ ...queuedFile, path: '/private/host.txt' }] },
    { images: [{ ...queuedFile, data: 'bad!' }] },
    { images: Array.from({ length: MAX_ATTACHMENTS + 1 }, () => queuedFile) },
    { images: [{ mediaType: 'image/png', data: Buffer.alloc(MAX_IMAGE_BYTES + 1).toString('base64') }] },
    { images: [queuedFile, { ...queuedFile, data: Buffer.alloc(MAX_MESSAGE_FILE_BYTES).toString('base64') }] },
  ]
  for (const payload of payloads) expect(await h.send({ ...request, ...payload })).toEqual({ status: 'invalid' })
  expect(await h.send({ action: 'receipt', id: request.id })).toEqual({ status: 'missing' })
  await expect(readdir(join(h.root, 'attachments'))).rejects.toHaveProperty('code', 'ENOENT')
})

it.each(['before recording', 'after recording', 'after dispatch'] as const)('handles the saved queued attachment when delivery fails %s', async when => {
  const h = await setup()
  if (when === 'before recording') h.agent.checkMessage = () => { h.optOut() }
  else if (when === 'after recording') h.agent.beforeResume = async () => { h.optOut() }
  else h.agent.sendError = new Error('No acknowledgement')
  const request = { action: 'queue', id: 'cleanup', generation: await h.read(), text: '', images: [queuedFile] }
  expect(await h.send(request)).toEqual({ status: 'queued' })
  h.emit({ type: 'turn.completed' })
  const status = when === 'after dispatch' ? 'unknown' : 'dropped'
  await vi.waitFor(async () => expect(await h.send({ action: 'receipt', id: request.id })).toEqual({ status }))
  expect(h.agent.callsOf('send')).toHaveLength(when === 'after dispatch' ? 1 : 0)
  if (when !== 'after dispatch') expect(openDelivery(h.deps.db, h.run.id)).toBeNull()
  expect(await readdir(join(h.root, 'attachments'))).toHaveLength(when === 'before recording' ? 0 : 1)
})

it('does not reuse a later controls grant for a waiting follow-up', async () => {
  const h = await setup()
  let revision = 1
  h.deps.controlRevision = () => revision
  const generation = await h.read()
  expect(await h.send({ action: 'queue', id: 'old', generation, text: 'Old grant', images: [queuedFile] })).toEqual({ status: 'queued' })
  revision += 2
  h.emit({ type: 'turn.completed' })
  await vi.waitFor(async () => expect(await h.send({ action: 'receipt', id: 'old' })).toEqual({ status: 'dropped' }))
  expect(h.agent.callsOf('send')).toHaveLength(0)
  await expect(readdir(join(h.root, 'attachments'))).rejects.toHaveProperty('code', 'ENOENT')
})

it.each(['stop', 'opt-out', 'replacement'] as const)('drops a queued follow-up after %s', async reason => {
  const h = await setup()
  const generation = await h.read()
  expect(await h.send({ action: 'queue', id: 'queue', generation, text: 'Check totals' })).toEqual({ status: 'queued' })
  if (reason === 'stop') {
    expect(await h.send({ action: 'stop', id: 'stop', generation, confirmed: true })).toEqual({ status: 'stopRequested' })
  } else {
    h.emit({ type: 'turn.completed' })
    if (reason === 'opt-out') h.optOut()
    else h.emit({ type: 'turn.started', turnId: 'turn-b' })
  }
  await vi.waitFor(async () => expect(await h.send({ action: 'receipt', id: 'queue' })).toEqual({ status: 'dropped' }))
  expect(h.agent.callsOf('send')).toHaveLength(0)
})

it('rechecks the turn and authorization in the strict native steer and reserves uncertain delivery', async () => {
  const h = await setup()
  const generation = await h.read()
  const input = { action: 'steer', id: 'steer', generation, text: 'Focus on the first result' }
  expect(await h.send(input)).toEqual({ status: 'stale' })
  const send = vi.fn<NonNullable<MobileDeps['steer']>['send']>(async (_id, _params, current) => {
    expect(current()).toBe(true)
    throw new Error('No provider receipt')
  })
  const recorded = vi.fn()
  h.deps.steer = { current: (_id, _ref, turn) => turn === 'turn-a', send, recorded }
  expect(await h.send({ ...input, images: [queuedFile] })).toEqual({ status: 'invalid' })
  expect(await h.send(input)).toEqual({ status: 'unknown' })
  expect(await h.send(input)).toEqual({ status: 'unknown' })
  expect(send).toHaveBeenCalledTimes(1)
  send.mockResolvedValueOnce({ turnId: 'turn-a' })
  const accepted = { ...input, id: 'accepted' }
  expect(await h.send(accepted)).toEqual({ status: 'accepted' })
  expect(await h.send(accepted)).toEqual({ status: 'accepted' })
  expect(recorded).toHaveBeenCalledExactlyOnceWith(h.run.id)
  expect(await h.send({ action: 'read' })).toMatchObject({ messages: ['Check the totals', input.text] })
  send.mockImplementationOnce(async (_id, params, current) => {
    h.revoke()
    return current() ? { turnId: params.expectedTurnId } : undefined
  })
  expect(await h.send({ ...input, id: 'revoked' })).toEqual({ status: 'denied' })
  expect(send).toHaveBeenLastCalledWith(h.run.id, {
    threadId: h.run.nativeRef, expectedTurnId: 'turn-a',
    input: [expect.objectContaining({ type: 'text', text: input.text })],
  }, expect.any(Function))
  expect(h.agent.callsOf('send')).toHaveLength(0)
})

it.each(['decline', 'cancel'])('binds the offered %s decision to the exact mobile request', async (negativeDecision) => {
  const h = await setup()
  const prompt = { method: 'item/commandExecution/requestApproval', params: {
    threadId: h.run.nativeRef, itemId: 'command', turnId: 'turn-a', command: 'pwd\u200b', cwd: h.root,
    availableDecisions: ['acceptForSession', negativeDecision],
  } }
  const providerRequestId = h.run.nativeRef + ':command'
  const open = () => h.emit({ type: 'request.opened', providerRequestId, kind: 'approval', prompt })
  open()
  const first = await h.send({ action: 'read' })
  if (!('prompt' in first) || !first.prompt) throw new Error('Missing approval')
  expect(first.prompt).toMatchObject({ kind: 'approval', allow: false, deny: true })
  expect(first.prompt).toMatchObject({ details: expect.stringContaining('pwd\\u200b') })
  const request = { action: 'denyRequest', id: 'decision', generation: first.prompt.generation }
  expect(await h.send({ ...request, action: 'allowOnce' })).toEqual({ status: 'invalid' })
  expect(await h.send({ ...request, action: 'acceptForSession' })).toEqual({ status: 'invalid' })
  h.emit({ type: 'request.closed', providerRequestId })
  open()
  expect(await h.send(request)).toEqual({ status: 'stale' })
  const second = await h.send({ action: 'read' })
  if (!('prompt' in second) || !second.prompt) throw new Error('Missing replacement approval')
  const fresh = { ...request, generation: second.prompt.generation }
  expect(await Promise.all([h.send(fresh), h.send(fresh)])).toContainEqual({ status: 'answered' })
  expect(await h.send(fresh)).toEqual({ status: 'answered' })
  expect(h.agent.callsOf('answer')).toMatchObject([{ answer: { kind: 'approval', decision: 'decline' } }])
})

it('answers only the visible options of the current provider question', async () => {
  const h = await setup()
  const providerRequestId = h.run.nativeRef + ':question'
  const params = {
    threadId: h.run.nativeRef, turnId: 'turn-a', itemId: 'question',
    questions: [{ id: 'native-key', question: 'Which total?', options: [{ label: 'Net' }, { label: 'Gross' }] }],
  }
  h.emit({ type: 'request.opened', providerRequestId, kind: 'question', prompt: { method: 'item/tool/requestUserInput', params } })
  const page = await h.send({ action: 'read' })
  if (!('prompt' in page) || !page.prompt) throw new Error('Missing question')
  expect(page.prompt).toMatchObject({ kind: 'question', questions: [{ text: 'Which total?' }] })
  expect(JSON.stringify(page.prompt)).not.toContain('native-key')
  const request = { action: 'answer', id: 'choice', generation: page.prompt.generation }
  expect(await h.send({ ...request, answers: [{ choices: [2], text: '' }] })).toEqual({ status: 'invalid' })
  expect(await h.send({ ...request, answers: [{ choices: [], text: 'Other' }] })).toEqual({ status: 'invalid' })
  expect(await h.send({ ...request, answers: [{ choices: [0, 1], text: '' }] })).toEqual({ status: 'invalid' })
  expect(await h.send({ ...request, answers: [{ choices: [1], text: '' }] })).toEqual({ status: 'answered' })
  expect(h.agent.callsOf('answer')).toMatchObject([{ answer: { kind: 'question', answers: { 'native-key': 'Gross' } } }])
})

it('rechecks Claude question generation and opt-in after the phone confirms', async () => {
  const h = await setup('claude')
  const request = { subtype: 'can_use_tool' as const, tool_name: 'AskUserQuestion', input: {
    questions: [{ question: 'Which reports?', multiSelect: true, options: [{ label: 'Daily' }, { label: 'Weekly' }] }],
  } }
  let generation = 'original'
  h.deps.claude.currentRequest = () => ({ request, generation })
  h.emit({ type: 'request.opened', providerRequestId: 'question', kind: 'question', prompt: request })
  const read = async () => {
    const page = await h.send({ action: 'read' })
    if (!('prompt' in page) || !page.prompt) throw new Error('Missing question')
    return page.prompt.generation
  }
  const answer = { action: 'answer', id: 'answer', generation: await read(),
    answers: [{ choices: [0, 1], text: 'Monthly' }] }
  generation = 'replacement'
  expect(await h.send(answer)).toEqual({ status: 'stale' })
  const send = h.deps.supervisor.answer.bind(h.deps.supervisor)
  h.deps.supervisor.answer = async (...args) => {
    h.optOut()
    return send(...args)
  }
  expect(await h.send({ ...answer, generation: await read() })).toEqual({ status: 'stale' })
  expect(h.agent.callsOf('answer')).toHaveLength(0)
})

it('does not widen a Gemini approval beyond its allow-once option', async () => {
  const h = await setup('gemini')
  const open = (options: object[]) => h.emit({ type: 'request.opened', providerRequestId: 'g1:7', kind: 'approval',
    prompt: { method: 'session/request_permission', params: { sessionId: h.run.nativeRef, options,
      toolCall: { kind: 'execute', rawInput: { CommandLine: 'pwd' } } } } })
  const read = async () => {
    const page = await h.send({ action: 'read' })
    if (!('prompt' in page) || !page.prompt) throw new Error('Missing approval')
    return page.prompt
  }
  open([{ optionId: 'always', kind: 'allow_always' }])
  const first = await read()
  expect(first).toMatchObject({ kind: 'approval', allow: false, deny: true })
  open([{ optionId: 'once', kind: 'allow_once' }])
  const second = await read()
  expect(second).toMatchObject({ kind: 'approval', allow: true })
  expect(second.generation).not.toBe(first.generation)
  expect(await h.send({ action: 'allowOnce', id: 'allow', generation: second.generation })).toEqual({ status: 'answered' })
  expect(h.agent.callsOf('answer')).toMatchObject([{ answer: { kind: 'approval', decision: 'accept' } }])
})

it.each(['turn replacement', 'Mac opt-out', 'pairing revocation'] as const)('refuses a Stop after %s during takeBack', async reason => {
  const h = await setup()
  const generation = await h.read()
  const handoff = h.supervisor as unknown as { takeBack(): Promise<void> }
  const prepare = vi.spyOn(handoff, 'takeBack').mockImplementationOnce(async () => {
    await Promise.resolve()
    if (reason === 'turn replacement') {
      h.emit({ type: 'turn.completed' })
      h.emit({ type: 'turn.started', turnId: 'turn-b' })
    } else if (reason === 'Mac opt-out') h.optOut()
    else h.revoke()
  })
  expect(await h.send({ action: 'stop', id: 'stop', generation, confirmed: true }))
    .toEqual({ status: reason === 'pairing revocation' ? 'denied' : 'stale' })
  expect(prepare).toHaveBeenCalledTimes(1)
  expect(h.agent.callsOf('interrupt')).toHaveLength(0)
  expect(getRun(h.deps.db, h.run.id)).toMatchObject({ status: 'running' })
  expect(getRun(h.deps.db, h.run.id)?.stopping).toBeUndefined()
})

it.each(['finish', 'remark'])('keeps a completed thread queue bound to its mark through %s', async change => {
  const h = await setup()
  h.deps.saveSessionDone = vi.fn()
  let now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => ++now)
  onTestFinished(() => { clock.mockRestore() })
  const board = await h.home('phone', { action: 'read' })
  if (!('cards' in board) || !Array.isArray(board.cards)) throw new Error('Missing Home cards')
  const session = board.cards[0]!.session
  setRunDone(h.deps.db, h.run.id, true)
  const send = (raw: object) => h.home('phone', { session, ...raw })
  const read = { action: 'read', includeDone: true }
  const get = vi.spyOn(StatementSync.prototype, 'get')
  const all = vi.spyOn(StatementSync.prototype, 'all')
  onTestFinished(() => { get.mockRestore(); all.mockRestore() })
  const page = await send(read) as { status: string; controls: { generation: string } }
  const pendingReads = (statement: unknown) => (statement as StatementSync).sourceSQL.includes('FROM pending_requests WHERE run_id')
  expect(get.mock.contexts.filter(pendingReads)).toHaveLength(1)
  expect(all.mock.contexts.filter(pendingReads)).toHaveLength(0)
  expect(page).toMatchObject({ completion: { done: true }, controls: { queue: true, stop: false, generation: expect.any(String) } })
  const generation = page.controls.generation
  expect(await send({ action: 'stop', generation, id: 'stop', confirmed: true })).toEqual({ status: 'unavailable' })
  const queue = { action: 'queue', id: 'queue', generation, text: 'Check another total' }
  const pending = managedRequests(h.deps.db)
  pending.set(h.run.id, { expiresAt: Date.now() + 60_000 } as Pending)
  expect(await send(read)).toMatchObject({ blocked: 'Review this proposal on your Mac.', controls: { queue: false } })
  expect(await send(queue)).toEqual({ status: 'busy' })
  pending.delete(h.run.id)
  expect(await send(queue)).toEqual({ status: 'queued' })
  if (change === 'remark') {
    setRunDone(h.deps.db, h.run.id, false)
    setRunDone(h.deps.db, h.run.id, true)
    wakeFollowUps(h.deps.db, [h.run.id])
    await vi.waitFor(async () => expect(await send({ action: 'receipt', id: 'queue' })).toEqual({ status: 'dropped' }))
    expect(h.agent.callsOf('send')).toHaveLength(0)
    return
  }
  h.emit({ type: 'turn.completed' })
  await vi.waitFor(async () => expect(await send({ action: 'receipt', id: 'queue' })).toEqual({ status: 'accepted' }))
  expect(h.agent.callsOf('send')).toEqual([{ method: 'send', runId: h.run.id, text: queue.text }])
})

it('keeps a dropped follow-up receipt accessible after archiving its card', async () => {
  const h = await setup()
  const board = await h.home('phone', { action: 'read' })
  if (!('cards' in board) || !Array.isArray(board.cards)) throw new Error('Missing Home cards')
  const session = board.cards[0]!.session
  const page = await h.home('phone', { action: 'read', session }) as { controls?: { generation: string } }
  const queue = { session, action: 'queue', id: 'recover', generation: page.controls?.generation, text: 'Recover this draft' }
  expect(await h.home('phone', queue)).toEqual({ status: 'queued' })
  setRunDone(h.deps.db, h.run.id, true)
  expect(await h.home('phone', { action: 'read', session })).toEqual({ status: 'unavailable' })
  expect(await h.home('phone', queue)).toEqual({ status: 'unavailable' })
  const receipt = { action: 'receipt', session, id: queue.id }
  expect(await h.home('stranger', receipt)).toEqual({ status: 'denied' })
  await vi.waitFor(async () => expect(await h.home('phone', receipt)).toEqual({ status: 'dropped' }), { timeout: 2500 })
  expect(await h.home('phone', { ...receipt, session: session + ':recover' })).toEqual({ status: 'denied' })
  expect(await h.home('phone', { ...receipt, id: 'other' })).toEqual({ status: 'missing' })
  expect(h.agent.callsOf('send')).toHaveLength(0)
  h.revoke()
  expect(await h.home('phone', receipt)).toEqual({ status: 'denied' })
})

it.each(['queue', 'reply'])('delivers one phone %s on the confirmed Claude model while background work continues', async action => {
  const root = mkdtempSync('/private/tmp/orbit-model-')
  vi.stubEnv('ORBIT_HOME', root)
  const db = openDb(join(root, 'state.db'))
  const child = new FakeClaude(liveModelFixture(), { holdAfter: m => m.type === 'system' })
  const spawn = vi.fn(() => child)
  const claude = new ClaudeAdapter({ spawn, binPath: '/fake/claude', env: {}, injectSkills: noSkills,
    pendingJobs: async () => [{ id: 'job', kind: 'agent', name: 'Review', startedAt: null, activity: null }] })
  onTestFinished(async () => {
    await claude.dispose()
    db.close()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })
  const wake = (id: string) => wakeFollowUps(db, [id])
  const supervisor = new RunSupervisor(db, { claude, codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'),
    copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }, wake, {}, { onDeliveryIdle: wake })
  const from = 'claude-fable-5-2'
  const model = 'claude-opus-5-5'
  const run = await supervisor.startRun('claude', msg('Make a plan'), { folder: root, model: from, effort: 'high' })
  await vi.waitFor(() => expect(child.holding).toBe(true))
  const handle = mobileRun({ db, supervisor, home: root, sources: [], folderChecks: macOSBlocks(), claude, interactive: () => true },
    targetOf(run, true)!, 'phone', () => true, 'card')
  const send = (request: object) => handle('phone', { session: 'card', ...request })
  const page = await send({ action: 'read' })
  if (!('settings' in page) || !page.settings || !page.controls) throw Error('Missing settings')
  const follow = { action, text: 'Check the plan', id: 'follow', ...(action === 'queue' ? { generation: page.controls.generation } : {}) }
  if (action === 'queue') expect(await send(follow)).toEqual({ status: 'queued' })
  child.modelReply = 'ignore'
  const switching = send({ action: 'sessionSetting', model, generation: page.settings.generation, id: 'pick' })
  await vi.waitFor(() => expect(child.controlRequests('set_model')).toHaveLength(1))
  expect(await send({ action: 'read' })).toMatchObject({ settings: { model: from } })
  const control = child.controlRequests('set_model')[0]!
  expect(control.request).toMatchObject({ model })
  child.emitLine({ type: 'control_response', response: { request_id: control.request_id, subtype: 'success', response: { model } } })
  await switching
  await vi.waitFor(async () => expect(await send({ action: 'receipt', id: 'pick' })).toEqual({ status: 'updated' }))
  expect(await send({ action: 'read' })).toMatchObject({ settings: { model, effort: 'high' } })
  child.release()
  if (action === 'reply') {
    await vi.waitFor(() => expect(getRun(db, run.id)?.status).toBe('idle'))
    expect(await send(follow)).toEqual({ status: 'accepted' })
  }
  await vi.waitFor(async () => expect(await send({ action: 'receipt', id: 'follow' })).toEqual({ status: 'accepted' }))
  expect(await send(follow)).toEqual({ status: 'accepted' })
  expect(child.userMessages).toHaveLength(2)
  expect(spawn).toHaveBeenCalledOnce()
  expect(child.killed).toBe(false)
  expect(getRun(db, run.id)?.nativeRef).toBe(run.nativeRef)
})

it('reports a guarded model race as stale without repeating or clearing a phone draft', async () => {
  const h = await setup('codex')
  h.emit({ type: 'turn.completed' })
  h.deps.replyDrafts = () => true
  const text = 'Check the totals again'
  const saved = await h.send({ action: 'saveDraft', draftRevision: 'empty', text })
  if (!('replyDraft' in saved) || !saved.replyDraft) throw Error('Missing draft')
  const send = vi.spyOn(h.agent, 'send').mockRejectedValue(new DeliveryCancelledError('Settings changed'))
  const request = { action: 'reply', id: 'changed', text, draftRevision: saved.replyDraft.revision, pendingReceipt: true }
  expect(await h.send(request)).toEqual({ status: 'stale' })
  expect(await h.send(request)).toEqual({ status: 'stale' })
  expect(await h.send({ action: 'receipt', id: request.id })).toEqual({ status: 'stale' })
  expect(await h.send({ action: 'read', draftRevision: '' })).toMatchObject({ replyDraft: { text }, messages: ['Check the totals'] })
  expect(send).toHaveBeenCalledOnce()
})

it('removes a withheld reply from cached and fresh phone transcripts without rereading messages', async () => {
  const { deps, target, run } = await setup('claude')
  const handle = mobileRun(deps, target, 'phone', () => true, 'card')
  const read = { session: 'card', action: 'read', trackTranscript: true }
  const messageSeq = appendEvent(deps.db, run.id, { type: 'message', role: 'user', text: 'Withheld', final: true })
  const page = await handle('phone', read)
  if (!('transcriptDigest' in page)) throw Error('Missing transcript')
  expect(page).toMatchObject({ messages: ['Check the totals', 'Withheld'] })
  appendEvent(deps.db, run.id, { type: 'delivery.uncertain', resend: 'none', messageSeq, text: 'Withheld' })
  appendEvent(deps.db, run.id, { type: 'delivery.resolved', withheldMessageSeq: messageSeq })
  const details = vi.spyOn(mobileMessages, 'messageDetail')
  onTestFinished(() => { details.mockRestore() })
  const changed = await handle('phone', { ...read, transcriptDigest: page.transcriptDigest })
  expect(changed).toMatchObject({ messages: ['Check the totals'] })
  expect(details).not.toHaveBeenCalled()
  expect(await mobileRun(deps, target, 'phone', () => true, 'card')('phone', read)).toMatchObject({ messages: ['Check the totals'] })
  // Dismissing an uncertain delivery does not prove that the provider never received it.
  const unknown = appendEvent(deps.db, run.id, { type: 'message', role: 'user', text: 'Uncertain', final: true })
  appendEvent(deps.db, run.id, { type: 'delivery.uncertain', resend: 'none', messageSeq: unknown, text: 'Uncertain' })
  appendEvent(deps.db, run.id, { type: 'delivery.resolved' })
  expect(await handle('phone', read)).toMatchObject({ messages: ['Check the totals', 'Uncertain'] })
})

it('changes only the offered session model and effort while working and idle, once per request', async () => {
  const h = await setup()
  const read = async () => {
    const page = await h.send({ action: 'read' })
    if (!('settings' in page) || !page.settings) throw new Error('Missing session settings')
    return page.settings
  }
  const defaults = vi.fn(() => h.run)
  h.deps.startingChoice = defaults
  const initial = await read()
  expect(defaults).not.toHaveBeenCalled()
  expect(initial.model).toBe(h.run.model)
  const model = initial.models.find(m => m.id !== initial.model)!.id
  const request = { action: 'sessionSetting', id: 'switch', generation: initial.generation, model }
  const change = vi.fn()
  h.agent.setModel = change
  for (const extra of [{ model: 'unlisted' }, { effort: 'low' }, { images: [] }, { text: 'send' }]) {
    expect(await h.send({ ...request, ...extra })).toEqual({ status: 'invalid' })
  }
  expect(await h.send(request, 'stranger')).toEqual({ status: 'denied' })
  expect(await h.send(request)).toEqual({ status: 'updated' })
  expect(await h.send(request)).toEqual({ status: 'updated' })
  expect(await h.send({ ...request, model: initial.model })).toEqual({ status: 'conflict' })
  expect(change).toHaveBeenCalledExactlyOnceWith(h.run.id, model, expect.any(Function))
  expect(await h.send({ ...request, id: 'old' })).toEqual({ status: 'stale' })
  h.emit({ type: 'turn.completed' })
  const next = await read()
  expect(next.model).toBe(model)
  const effort = next.efforts.find(level => level !== next.effort)!
  const pick = { action: 'sessionSetting', generation: next.generation, id: 'level', effort }
  expect(await h.send({ ...pick, effort: 'invalid' })).toEqual({ status: 'invalid' })
  expect(await h.send(pick)).toEqual({ status: 'updated' })
  expect(getRun(h.deps.db, h.run.id)).toMatchObject({ model, effort, provider: h.run.provider, nativeRef: h.run.nativeRef })
  expect(h.agent.callsOf('send')).toHaveLength(0)
  h.optOut()
  expect(await h.send({ action: 'read' })).not.toHaveProperty('settings')
  expect(await h.send(pick)).toEqual({ status: 'denied' })
})

it('rechecks access after an earlier model change and restores the model on provider refusal', async () => {
  const h = await setup()
  const page = await h.send({ action: 'read' })
  if (!('settings' in page) || !page.settings) throw new Error('Missing settings')
  const model = page.settings.models.find(m => m.id !== h.run.model)!.id
  const request = { action: 'sessionSetting', id: 'model', generation: page.settings.generation, model }
  h.agent.setModel = () => { throw new Error('Refused') }
  expect(await h.send(request)).toEqual({ status: 'refused' })
  expect(getRun(h.deps.db, h.run.id)?.model).toBe(h.run.model)
  const hold = deferred()
  h.agent.setModel = () => hold.promise
  const changing = h.supervisor.setModel(h.run.id, model)
  const current = await h.send({ action: 'read' })
  if (!('settings' in current) || !current.settings) throw new Error('Missing settings')
  const waiting = h.send({ ...request, id: 'pending', generation: current.settings.generation, model: h.run.model })
  h.optOut()
  hold.resolve()
  await changing
  expect(await waiting).toEqual({ status: 'stale' })
  expect(getRun(h.deps.db, h.run.id)?.model).toBe(model)
})

it.each(['opt-out', 'gateway restart', 'expiry'])('drops the follow-up and removes files after %s during a save', async reason => {
  const h = await setup()
  const restored = mobileRun(h.deps, h.target, 'phone', () => true, 'opaque-card')
  const clock = vi.spyOn(Date, 'now')
  const save = attachments.saveAttachments
  const spy = vi.spyOn(attachments, 'saveAttachments').mockImplementationOnce(async files => {
    const saved = await save(files)
    if (reason === 'opt-out') h.optOut()
    else if (reason === 'gateway restart') h.revoke()
    else clock.mockReturnValue(Date.now() + 30 * 60_000)
    return saved
  })
  onTestFinished(() => {
    clock.mockRestore()
    spy.mockRestore()
  })
  const request = { action: 'queue', id: 'revoked', generation: await h.read(), text: '', images: [queuedFile] }
  expect(await h.send(request)).toEqual({ status: 'queued' })
  h.emit({ type: 'turn.completed' })
  const receipt = { action: 'receipt', id: request.id, session: 'opaque-card' }
  await vi.waitFor(async () => expect(await restored('phone', receipt)).toEqual({ status: 'dropped' }))
  expect(h.agent.callsOf('send')).toHaveLength(0)
  expect(await readdir(join(h.root, 'attachments'))).toEqual([])
})

it('reports a dropped follow-up if the attachment store fails before dispatch', async () => {
  const h = await setup()
  await writeFile(join(h.root, 'attachments'), 'not a directory')
  const request = { action: 'queue', id: 'unsaved', generation: await h.read(), text: '', images: [queuedFile] }
  expect(await h.send(request)).toEqual({ status: 'queued' })
  h.emit({ type: 'turn.completed' })
  await vi.waitFor(async () => expect(await h.send({ action: 'receipt', id: request.id })).toEqual({ status: 'dropped' }))
  expect(h.agent.callsOf('send')).toHaveLength(0)
})

it('keeps the confirmed settings receipt when the phone reconnects during the provider write', async () => {
  const h = await setup()
  const page = await h.send({ action: 'read' })
  if (!('settings' in page) || !page.settings) throw Error('Missing settings')
  const model = page.settings.models.find(m => m.id !== h.run.model)!.id
  const hold = deferred()
  const writing = deferred()
  h.agent.setModel = () => { writing.resolve(); return hold.promise }
  const pick = h.send({ action: 'sessionSetting', id: 'pick', model, generation: page.settings.generation })
  await writing.promise
  h.revoke()
  hold.resolve()
  await pick
  const reconnect = mobileRun(h.deps, h.target, 'phone', () => true, 'opaque-card')
  await vi.waitFor(async () => expect(await reconnect('phone', { session: 'opaque-card', action: 'receipt', id: 'pick' }))
    .toEqual({ status: 'updated' }))
})

it('keeps the gateway available for Stop while a model change awaits its provider', async () => {
  const h = await setup()
  const page = await h.send({ action: 'read' })
  if (!('settings' in page) || !page.settings || !page.controls) throw new Error('Missing settings')
  const model = page.settings.models.find(m => m.id !== h.run.model)!.id
  const request = { action: 'sessionSetting', id: 'slow', generation: page.settings.generation, model }
  const receipt = { action: 'receipt', id: request.id }
  const hold = deferred()
  h.agent.setModel = () => hold.promise
  try {
    expect(await h.send(request)).toEqual({ status: 'updating' })
    expect(await h.send(receipt)).toEqual({ status: 'updating' })
    expect(await h.send({ action: 'stop', id: 'stop', generation: page.controls.generation, confirmed: true }))
      .toEqual({ status: 'stopRequested' })
  } finally {
    hold.resolve()
  }
  await vi.waitFor(async () => expect(await h.send(receipt)).toEqual({ status: 'updated' }))
})

it('keeps an unchanged queued turn asleep until its one expiry alarm', async () => {
  const h = await setup()
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  onTestFinished(() => { vi.useRealTimers() })
  const id = 'waiting'
  const queue = { action: 'queue', generation: await h.read(), text: 'Follow up', id }
  const before = vi.getTimerCount()
  expect(await h.send(queue)).toEqual({ status: 'queued' })
  await settle()
  expect(vi.getTimerCount()).toBe(before + 1)
  const reads = vi.spyOn(StatementSync.prototype, 'get')
  onTestFinished(() => { reads.mockRestore() })
  wakeFollowUps(h.deps.db, ['other'])
  await settle()
  vi.advanceTimersByTime(30 * 60_000 - 1)
  await settle()
  expect(reads).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  await settle()
  expect(vi.getTimerCount()).toBe(before)
  expect(await h.send({ action: 'receipt', id })).toEqual({ status: 'dropped' })
  expect(h.agent.callsOf('send')).toHaveLength(0)
})

it('delivers when a live voice hold ends after the completion wake', async () => {
  const h = await setup()
  const id = 'voice'
  expect(await h.send({ action: 'queue', generation: await h.read(), text: 'After voice', id })).toEqual({ status: 'queued' })
  const resume = deferred()
  const started = deferred()
  h.agent.resume = async () => { started.resolve(); await resume.promise }
  const hold = h.supervisor.holdForVoice(h.run.id, h.run.nativeRef!)
  await started.promise
  h.emit({ type: 'turn.completed' })
  wakeFollowUps(h.deps.db, [h.run.id])
  await settle()
  expect(h.agent.callsOf('send')).toHaveLength(0)
  resume.resolve()
  await hold
  await vi.waitFor(async () => expect(await h.send({ action: 'receipt', id })).toEqual({ status: 'accepted' }))
  expect(h.agent.callsOf('send')).toHaveLength(1)
})

it('coalesces named queue wakeups and rechecks held messages before dispatch', async () => {
  const h = await setup()
  const id = 'held'
  expect(await h.send({ action: 'queue', generation: await h.read(), text: 'After review', id })).toEqual({ status: 'queued' })
  await settle()
  h.emit({ type: 'turn.completed' })
  const held = vi.spyOn(h.supervisor, 'heldFor').mockReturnValue([{ ...msg('Wait'), shells: [], error: null }])
  const wake = () => wakeFollowUps(h.deps.db, [h.run.id])
  wake()
  wake()
  await settle()
  expect(held).toHaveBeenCalledTimes(1)
  expect(h.agent.callsOf('send')).toHaveLength(0)
  held.mockRestore()
  wake()
  wake()
  await vi.waitFor(async () => expect(await h.send({ action: 'receipt', id })).toEqual({ status: 'accepted' }))
  expect(h.agent.callsOf('send')).toHaveLength(1)
})

it('refits the cached transcript for a large live approval and restores it when the approval closes', async () => {
  const h = await setup()
  const { db } = h.deps
  for (let i = 0; i < 12; i++) appendEvent(db, h.run.id, {
    type: 'message', role: 'assistant', text: `## Fixture ${i}\n\n`.padEnd(2500, 'x'), final: true,
  })
  const send = (request: object): Promise<unknown> => h.home('phone', request)
  const board = await send({ action: 'read' }) as { cards: { session: string }[] }
  const request = { action: 'read', session: board.cards[0]!.session, trackTranscript: true }
  const all = vi.spyOn(StatementSync.prototype, 'all')
  const details = vi.spyOn(mobileMessages, 'messageDetail')
  onTestFinished(() => { all.mockRestore(); details.mockRestore() })
  const payloadRows = () => all.mock.results.reduce((total, result, i) => total + (result.type === 'return' &&
    (all.mock.contexts[i] as StatementSync).sourceSQL.startsWith('SELECT seq, payload, CASE WHEN seq = 1')
    ? (result.value as unknown[]).length : 0), 0)
  type Thread = { transcriptDigest: string; messageKeys: string[]; settings: { model: string; models: { id: string }[] } }
  const before = await send(request) as Thread
  expect(before.messageKeys).toHaveLength(12)
  expect(details).toHaveBeenCalledTimes(12)
  expect(payloadRows()).toBe(12)
  const model = before.settings.models.find(option => option.id !== before.settings.model)!.id
  setRunModel(db, h.run.id, model)
  const refresh = { ...request, transcriptDigest: before.transcriptDigest }
  expect(await send(refresh)).toMatchObject({ transcriptUnchanged: true, settings: { model } })

  const providerRequestId = h.run.nativeRef + ':large-approval'
  const command = 'printf ' + 'x'.repeat(11_000)
  h.emit({ type: 'request.opened', providerRequestId, kind: 'approval', prompt: {
    method: 'item/commandExecution/requestApproval', params: { threadId: h.run.nativeRef, itemId: 'large-approval',
      turnId: 'turn-a', command, cwd: h.root, availableDecisions: ['accept', 'decline'] },
  } })
  const narrowed = await send(refresh) as Thread
  expect(narrowed).toMatchObject({ settings: { model }, prompt: { kind: 'approval', details: expect.stringContaining(command) } })
  expect(narrowed.messageKeys.length).toBeLessThan(12)
  expect(narrowed.messageKeys).toEqual(before.messageKeys.slice(-narrowed.messageKeys.length))
  expect(narrowed.transcriptDigest).not.toBe(before.transcriptDigest)
  expect(Buffer.byteLength(JSON.stringify(narrowed))).toBeLessThanOrEqual(64_000)
  expect(payloadRows()).toBe(12)
  expect(details).toHaveBeenCalledTimes(12)

  const fresh = mobileHome(h.deps, 'phone', () => true)
  expect(await fresh('phone', request)).toEqual({ ...narrowed, transcriptDigest: expect.any(String) })
  expect(payloadRows()).toBe(24)
  expect(details).toHaveBeenCalledTimes(24)
  h.emit({ type: 'request.closed', providerRequestId })
  const restored = await send({ ...request, transcriptDigest: narrowed.transcriptDigest })
  expect(restored).toEqual({ ...before, settings: expect.objectContaining({ model }) })
  expect(payloadRows()).toBe(24)
  expect(details).toHaveBeenCalledTimes(24)
})

it('reads exactly one scoped queue receipt with an unchanged conversation', async () => {
  const h = await setup()
  const send = (raw: object) => h.home('phone', raw)
  const board = await send({ action: 'read' }) as { cards?: { session: string }[] }
  if (!board.cards?.length) throw new Error('Missing card')
  const session = board.cards[0]!.session
  const read = { action: 'read', session, trackTranscript: true }
  const before = await send(read) as { controls?: { generation: string }; transcriptDigest?: string }
  if (!before.controls || !before.transcriptDigest) throw new Error('Missing thread')
  expect(before).toMatchObject({ fastQueue: true })
  const id = randomUUID()
  const queue = { action: 'queue', session, generation: before.controls.generation, id, text: 'Follow up' }
  const refresh = { ...read, transcriptDigest: before.transcriptDigest, receiptID: id }
  const reads = vi.spyOn(StatementSync.prototype, 'get')
  onTestFinished(() => reads.mockRestore())
  const receiptReads = () => reads.mock.contexts.filter(context => (context as StatementSync).sourceSQL.includes('FROM mobile_receipts')).length
  expect(await send(read)).not.toHaveProperty('receiptStatus')
  expect(await send({ ...refresh, receiptID: `${session}:${id}` })).not.toHaveProperty('receiptStatus')
  expect(receiptReads()).toBe(0)
  expect(await send(refresh)).toMatchObject({ transcriptUnchanged: true, receiptID: id, receiptStatus: 'missing' })
  expect(receiptReads()).toBe(1)
  expect(await send(queue)).toEqual({ status: 'queued' })
  expect(await send(queue)).toEqual({ status: 'queued' })
  expect(await send({ ...queue, text: 'Changed' })).toEqual({ status: 'conflict' })
  reads.mockClear()
  expect(await send(refresh)).toMatchObject({ transcriptUnchanged: true, receiptID: id, receiptStatus: 'queued' })
  expect(receiptReads()).toBe(1)
  expect(await h.home('other', refresh)).toEqual({ status: 'denied' })
  const hold = deferred()
  const sent = deferred()
  const deliver = h.agent.send.bind(h.agent)
  h.agent.send = async (...args) => {
    await deliver(...args)
    sent.resolve()
    await hold.promise
  }
  h.emit({ type: 'turn.completed' })
  await sent.promise
  try {
    expect(await send(refresh)).toMatchObject({ receiptID: id, receiptStatus: 'sending' })
  } finally { hold.resolve() }
  await settle()
  expect(await send(refresh)).toMatchObject({ receiptID: id, receiptStatus: 'accepted' })
  expect(h.agent.callsOf('send')).toHaveLength(1)
  h.optOut()
  expect(await send(refresh)).not.toHaveProperty('fastQueue')
  expect(await send(refresh)).not.toHaveProperty('receiptStatus')
  expect(await send({ action: 'receipt', session, id })).toEqual({ status: 'accepted' })
})

it('keeps Gemini Stop, Queue and later idle replies available beside a saved Mac retry', async () => {
  const h = await setup('gemini')
  const { db } = h.deps
  const id = h.run.id
  const messageSeq = appendEvent(db, id, { type: 'message', role: 'user', text: 'Saved', final: true })
  appendEvent(db, id, { type: 'delivery.uncertain', messageSeq, text: 'Saved', savedForRetry: true })
  h.emit({ type: 'turn.completed' })
  await h.supervisor.continueRun(id, msg('Another message'))
  h.emit({ type: 'turn.started', turnId: 'turn-b' })
  expect(await h.send({ action: 'read' })).toMatchObject({ controls: { queue: true, stop: true } })
  h.emit({ type: 'turn.completed' })
  expect(await h.send({ action: 'reply', text: 'Independent reply', id: 'later' })).toMatchObject({ status: 'accepted' })
  expect(openDelivery(db, id)?.event.messageSeq).toBe(messageSeq)
  h.emit({ type: 'turn.completed' })
  appendEvent(db, id, { type: 'delivery.uncertain', text: 'Unverified' })
  expect(await h.send({ action: 'reply', text: 'Wait', id: 'blocked' })).toMatchObject({ status: 'busy' })
})

it.each(['replacement', 'approval', 'failure'] as const)('rechecks a queued turn at native write after %s', async reason => {
  const h = await setup()
  h.deps.replyDrafts = () => true
  const text = 'Follow up'
  const saved = await h.send({ action: 'saveDraft', draftRevision: 'empty', text })
  if (!('replyDraft' in saved) || !saved.replyDraft) throw Error('Missing saved draft')
  const request = { action: 'queue', generation: await h.read(), text, id: 'guarded-queue', draftRevision: saved.replyDraft.revision }
  const deliver = h.agent.send.bind(h.agent)
  const reads = vi.spyOn(StatementSync.prototype, 'get')
  onTestFinished(() => reads.mockRestore())
  const count = () => reads.mock.contexts.filter(context => (context as StatementSync).sourceSQL.includes('AS failed,')).length
  const checked = deferred<number>()
  h.agent.send = (id, message, signal) => {
    if (reason === 'replacement') h.emit({ type: 'turn.started', turnId: 'next' })
    else if (reason === 'approval') h.emit({ type: 'request.opened', providerRequestId: 'decision', kind: 'approval', prompt: {} })
    else h.emit({ type: 'run.failed', message: 'Synthetic failure' })
    const before = count()
    return deliver(id, message, signal).finally(() => checked.resolve(count() - before))
  }
  expect(await h.send(request)).toEqual({ status: 'queued' })
  expect(count()).toBe(1)
  const turn = reads.mock.contexts.map(context => (context as StatementSync).sourceSQL).find(sql => sql.includes('AS failed,'))!
  const plan = h.deps.db.prepare('EXPLAIN QUERY PLAN ' + turn).all(h.run.id)
  expect(plan.some(row => String(row.detail).includes('SEARCH events USING INDEX idx_events_user'))).toBe(true)
  await settle()
  expect(count()).toBe(2)
  wakeFollowUps(h.deps.db, ['unrelated'])
  await settle()
  expect(count()).toBe(2)
  h.emit({ type: 'turn.completed' })
  expect(await checked.promise).toBe(1)
  await settle()
  expect(await h.send({ action: 'receipt', id: request.id })).toEqual({ status: 'dropped' })
  expect(h.agent.callsOf('send')).toHaveLength(0)
  expect(await h.send({ action: 'read', draftRevision: '' })).toMatchObject({ replyDraft: { text } })
})

it('bounds waiting follow-ups across sessions and admits one again after a drop', async () => {
  const h = await setup()
  const { db } = h.deps
  const offers = await Promise.all(Array.from({ length: 9 }, async (_, index) => {
    const run = createRun(db, { instruction: 'Fixture', provider: 'codex', folder: h.root, status: 'running',
      model: h.run.model, effort: null, permissionProfile: 'auto', nativeRef: `queue-${index}` })
    appendEvent(db, run.id, { type: 'turn.started', turnId: `turn-${index}` })
    const handle = mobileRun(h.deps, targetOf(run, true)!, 'phone', () => true, run.id)
    const send = (raw: object) => handle('phone', { session: run.id, ...raw })
    const view = await send({ action: 'read' })
    if (!('controls' in view) || !view.controls?.queue) throw new Error('Missing queue offer')
    return { send, request: { action: 'queue', id: randomUUID(), text: 'Fixture follow-up', generation: view.controls.generation } }
  }))
  try {
    for (const { send, request } of offers.slice(0, 8)) expect(await send(request)).toEqual({ status: 'queued' })
    const { send, request } = offers.at(-1)!
    expect(await send(request)).toEqual({ status: 'busy' })
    expect(await send({ action: 'receipt', id: request.id })).toEqual({ status: 'missing' })
    dropWaitingFollowUps(db)
    expect(await send(request)).toEqual({ status: 'queued' })
    expect(h.agent.callsOf('send')).toHaveLength(0)
  } finally { dropWaitingFollowUps(db) }
})
