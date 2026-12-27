// @vitest-environment node
import { expect, it, onTestFinished, vi } from 'vitest'
import { savedReplyDrafts } from '../../../src/main/outside/sessionSearch'
import { openDb, transaction } from '../../../src/main/store/db'
import { readReplyDraft, saveReplyDraft } from '../../../src/main/store/replyDrafts'
import { setNativeRef } from '../../../src/main/store/runs'

it('lists only nonempty saved replies, with off-board metadata and exact named reads', () => {
  const db = openDb(':memory:')
  onTestFinished(() => db.close())
  const insert = db.prepare('INSERT INTO runs (id, instruction, provider, folder, status, started_at) VALUES (?, ?, ?, ?, ?, ?)')
  const candidates = ['kept', 'retired', 'unrelated', 'blank', 'unopened']
  for (const id of candidates) insert.run(id, `Project ${id}`, 'claude', '/home/synthetic/project', 'completed', 1)
  const save = (id: string, text: string) => saveReplyDraft(db, { id }, readReplyDraft(db, { id }).revision, text)
  save('kept', 'Retained reply')
  save('retired', 'Previously sent')
  save('retired', '')
  save('unrelated', 'Another reply')
  save('blank', '  \n ')
  expect(savedReplyDrafts(db, '/home/synthetic').map(reply => reply.session.id).sort()).toEqual(['kept', 'unrelated'])
  expect(savedReplyDrafts(db, '/home/synthetic', ['kept', 'retired', 'unknown'])).toMatchObject([{
    text: 'Retained reply', session: { kind: 'run', id: 'kept', title: 'Project kept', folder: '~/project' },
  }])
  expect(savedReplyDrafts(db, '/home/synthetic', [])).toEqual([])
  expect(db.prepare("EXPLAIN QUERY PLAN SELECT run_id FROM reply_drafts WHERE text <> ''").all())
    .toEqual([expect.objectContaining({ detail: expect.stringContaining('reply_drafts_unsent') })])
})

it('announces a replacement revision after commit, without announcing the first provider ref', () => {
  const db = openDb(':memory:')
  onTestFinished(() => db.close())
  const id = 'draft-owner'
  db.prepare("INSERT INTO runs (id, instruction, provider, status) VALUES (?, 'Example', 'claude', 'starting')").run(id)
  saveReplyDraft(db, { id }, 'empty', 'Kept text')
  const changed = vi.fn()
  setNativeRef(db, id, 'first', changed)
  expect(changed).not.toHaveBeenCalled()
  expect(() => transaction(db, () => {
    setNativeRef(db, id, 'rollback', changed)
    throw Error('rollback')
  })).toThrow('rollback')
  expect(changed).not.toHaveBeenCalled()
  expect(savedReplyDrafts(db, '/home/synthetic')).toHaveLength(1)
  setNativeRef(db, id, 'replacement', changed)
  expect(changed.mock.calls).toEqual([[id, readReplyDraft(db, { id }).revision]])
  expect(savedReplyDrafts(db, '/home/synthetic')).toEqual([])
})
