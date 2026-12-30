// @vitest-environment node
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { ReplyDraft } from '../../../src/shared/thread'
import { mobileHome } from '../../../src/main/mobile/home'
import { openDb, transaction } from '../../../src/main/store/db'
import { readReplyDraft, reserveReplyDraft, saveReplyDraft } from '../../../src/main/store/replyDrafts'
import { getRun, setNativeRef, setRunDone } from '../../../src/main/store/runs'
import { pilot } from './host'

async function setup() {
  const h = await pilot()
  onTestFinished(h.dispose)
  const { db } = h.deps
  const run = getRun(db, h.runId)!
  let active = true, interactive = true
  const changed = vi.fn()
  const handle = mobileHome({ ...h.deps, claude: { currentRequest: () => undefined },
    interactive: () => interactive, replyDrafts: () => true, saveSessionDone: () => {}, replyDraftChanged: changed }, 'phone', () => active)
  const board = await handle('phone', { action: 'read' }) as { status: string; cards: { session: string }[] }
  const session = board.cards[0]!.session
  const send = (request: object, peer = 'phone') => handle(peer, { session, ...request }) as
    Promise<{ status: string; replyDraft?: ReplyDraft; transcriptDigest?: string }>
  const read = (draftRevision = '') => send({ action: 'read', draftRevision, longText: true, trackTranscript: true, includeDone: true })
  const save = (draftRevision: string, text: string) => send({ action: 'saveDraft', draftRevision, text, longText: true })
  const local = () => readReplyDraft(db, run)
  return { ...h, db, run, changed, send, save, read, local, controls: (value: boolean) => { interactive = value },
    revoke: () => { active = false } }
}

it('resumes in both directions, skipping unchanged text and avoiding writes on reads, retries and conflicts', async () => {
  const h = await setup()
  const first = await h.read()
  const initial = first.replyDraft!
  expect(initial).toEqual({ text: '', revision: expect.any(String) })
  expect(h.db.prepare('SELECT count(*) AS n FROM reply_drafts').get()?.n).toBe(0)
  const mac = saveReplyDraft(h.db, h.run, initial.revision, 'From the Mac')
  const read = { action: 'read', trackTranscript: true, transcriptDigest: first.transcriptDigest }
  expect(await h.send({ ...read, draftRevision: initial.revision })).toMatchObject({ transcriptUnchanged: true, replyDraft: mac })
  expect(await h.read(mac.revision)).not.toHaveProperty('replyDraft')
  expect(await h.send(read)).not.toHaveProperty('replyDraft')
  const phone = await h.save(mac.revision, 'Edited on iPhone')
  expect(phone).toEqual({ status: 'ok', replyDraft: h.local() })
  expect(await h.save(mac.revision, 'Edited on iPhone')).toEqual(phone)
  expect(await h.save(mac.revision, 'Old edit')).toEqual({ status: 'conflict', replyDraft: phone.replyDraft })
  expect(saveReplyDraft(h.db, h.run, mac.revision, 'Other edit')).toEqual(phone.replyDraft)
  expect(h.changed.mock.calls).toEqual([[h.runId, phone.replyDraft!.revision]])
  expect(h.agent.callsOf('send')).toHaveLength(0)
  const reopened = openDb(join(h.root, 'pilot.db'))
  try { expect(readReplyDraft(reopened, h.run)).toEqual(phone.replyDraft) } finally { reopened.close() }
  expect(() => transaction(h.db, () => {
    saveReplyDraft(h.db, h.run, h.local().revision, 'rollback', h.changed)
    throw Error('cancel')
  })).toThrow('cancel')
  expect(h.changed).toHaveBeenCalledTimes(1)
  expect(h.local()).toEqual(phone.replyDraft)
})

it('retains a draft across initial provider assignment and fences subsequent replacements', async () => {
  const h = await setup()
  h.db.prepare("INSERT INTO runs (id, instruction, provider, status) VALUES ('starting', '', 'claude', 'starting')").run()
  const run = { id: 'starting' }
  const first = readReplyDraft(h.db, run)
  const saved = saveReplyDraft(h.db, run, first.revision, 'While starting')
  setNativeRef(h.db, run.id, 'first')
  expect(readReplyDraft(h.db, run)).toEqual(saved)
  setNativeRef(h.db, run.id, 'second')
  const fresh = readReplyDraft(h.db, run)
  expect(fresh.text).toBe('')
  expect(saveReplyDraft(h.db, run, first.revision, 'Stale')).toEqual(fresh)
  expect(saveReplyDraft(h.db, run, saved.revision, 'Stale')).toEqual(fresh)
})

it('guards session, peer, controls, completion and pairing on reads and writes', async () => {
  const h = await setup()
  const saved = saveReplyDraft(h.db, h.run, h.local().revision, 'Private')
  const request = { action: 'saveDraft', draftRevision: saved.revision, text: 'Replacement' }
  expect(await h.send(request, 'other')).toEqual({ status: 'denied' })
  expect(await h.send({ ...request, session: 'unknown' })).toEqual({ status: 'unavailable' })
  h.controls(false)
  expect(await h.read()).toMatchObject({ replyDraftsDisabled: true })
  expect(await h.read()).not.toHaveProperty('replyDraft')
  expect(await h.send(request)).toEqual({ status: 'denied' })
  h.controls(true)
  setRunDone(h.db, h.runId, true)
  expect(await h.send(request)).toEqual({ status: 'unavailable' })
  expect(await h.read()).toMatchObject({ replyDraft: saved })
  expect(await h.send(request)).toMatchObject({ status: 'ok' })
  setNativeRef(h.db, h.runId, 'replacement')
  expect(readReplyDraft(h.db, getRun(h.db, h.runId)!).text).toBe('')
  expect(await h.read()).not.toHaveProperty('replyDraft')
  h.revoke()
  expect(await h.send(request)).toEqual({ status: 'denied' })
  expect(h.changed).toHaveBeenCalledTimes(1)
})

it('supports long Unicode replies, rejects stale sends and clears the submitted revision just once', async () => {
  const h = await setup()
  const empty = h.local()
  const text = '界'.repeat(100_000)
  for (const invalid of [text + 'x', ' /command', '!echo', 'a\0b']) {
    expect(await h.save(empty.revision, invalid)).toEqual({ status: 'invalid' })
  }
  const draft = (await h.save(empty.revision, text)).replyDraft!
  const legacy = await h.send({ action: 'read', draftRevision: '' })
  expect(legacy).toMatchObject({ status: 'ok', replyDraftsDisabled: true })
  expect(legacy).not.toHaveProperty('replyDraft')
  expect(await h.send({ action: 'saveDraft', draftRevision: empty.revision, text: 'Old edit' })).toEqual({ status: 'conflict' })
  expect((await h.read()).replyDraft).toEqual(draft)
  const request = { action: 'reply', id: 'long', text, draftRevision: draft.revision }
  expect(await h.send({ ...request, draftRevision: empty.revision })).toEqual({ status: 'stale' })
  expect(await h.send({ ...request, text: text + 'x' })).toEqual({ status: 'invalid' })
  expect(h.local()).toEqual(draft)
  expect(await h.send(request)).toEqual({ status: 'accepted' })
  expect(h.local().text).toBe('')
  expect(await h.save(empty.revision, 'Offline edit')).toMatchObject({ status: 'conflict' })
  const next = await h.save(h.local().revision, 'Next reply')
  expect(await h.send(request)).toEqual({ status: 'accepted' })
  expect(h.local()).toEqual(next.replyDraft)
  expect(h.agent.callsOf('send')).toMatchObject([{ text }])
  expect(h.changed).toHaveBeenCalledTimes(3)
})

it('rejects a simultaneous Mac submission and retires a confirmed phone send after disconnect', async () => {
  const h = await setup()
  const draft = (await h.save(h.local().revision, 'Shared reply')).replyDraft!
  const request = { action: 'reply', id: 'both', text: draft.text, draftRevision: draft.revision }
  const release = reserveReplyDraft(h.db, h.run, draft.revision, draft.text)!
  expect(await h.send(request)).toEqual({ status: 'stale' })
  release()
  const send = h.agent.send.bind(h.agent)
  vi.spyOn(h.agent, 'send').mockImplementationOnce(async (...args) => {
    await send(...args)
    expect(reserveReplyDraft(h.db, h.run, draft.revision, draft.text)).toBeUndefined()
    h.revoke()
  })
  expect(await h.send(request)).toEqual({ status: 'denied' })
  expect(h.local().text).toBe('')
  expect(h.agent.callsOf('send')).toHaveLength(1)
})

it('keeps a newer edit made while delivery is in progress', async () => {
  const h = await setup()
  const draft = (await h.save(h.local().revision, 'Ready')).replyDraft!
  const delivery = h.send({ action: 'reply', id: 'send', text: draft.text, draftRevision: draft.revision })
  const next = saveReplyDraft(h.db, h.run, draft.revision, 'Keep this')
  expect(await delivery).toEqual({ status: 'accepted' })
  expect(h.local()).toEqual(next)
})
