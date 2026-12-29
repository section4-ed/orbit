// @vitest-environment node
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HIDDEN_KEY } from '../../../src/shared/agents'
import { sessionLink } from '../../../src/shared/orbitLinks'
import { siteMessageLinks } from '../../../src/shared/siteMessageLinks'
import type { Provider } from '../../../src/shared/types'
import { panelSites } from '../../../src/main/panelSites'
import { recordArtifacts } from '../../../src/main/store/claudeArtifacts'
import { noArtifactFinds } from '../../../src/main/tickets/claudeArtifacts'
import { openDb } from '../../../src/main/store/db'
import { appendEvent } from '../../../src/main/store/runs'
import { setSetting } from '../../../src/main/store/settings'
import { siteMessages } from '../../../src/main/store/siteMessages'

let db: DatabaseSync
const first = sessionLink('codex', 'first')
const second = sessionLink('claude', 'second')
const demo = 'https://demo.example/notes'

beforeEach(() => { db = openDb(':memory:') })
afterEach(() => { vi.restoreAllMocks(); db.close() })

function run(id: string, provider: Provider = 'codex', ref = id) {
  db.prepare(`INSERT INTO runs (id, provider, native_ref, instruction, status)
    VALUES (?, ?, ?, 'Synthetic prompt', 'completed')`).run(id, provider, ref)
}

function message(id: string, text: string, role: 'assistant' | 'user' = 'assistant', final = true) {
  appendEvent(db, id, { type: 'message', role, text, final })
}

it('extracts normalized HTTPS links with their verbatim destinations and plain labels', () => {
  const raw = 'HTTPS://DEMO.example/build_(a).'
  expect(siteMessageLinks(`Try [Release notes](${raw}) or (<https://demo.example/notes>).\n` +
    `**${demo}** and [*Formatted*](https://two.example/path) and [Angle](<https://three.example/a)b.>).`)).toEqual([
    { url: 'https://demo.example/build_(a).', snippet: raw, title: 'Release notes' },
    { url: demo, snippet: demo },
    { url: 'https://two.example/path', snippet: 'https://two.example/path' },
    { url: 'https://three.example/a)b.', snippet: 'https://three.example/a)b.', title: 'Angle' },
  ])
})

it('omits credentials, queries, fragments, malformed hosts and raw or encoded controls', () => {
  expect(siteMessageLinks([
    'http://demo.example', 'https://user:pass@demo.example/path', 'https://@demo.example/path',
    'https://demo.example/path?key=fixture', 'https://demo.example/path#fixture', 'https://demo.example/path?',
    'https://demo.example/path#', 'https://demo.example/path%00', 'https://demo.example/path%C2%85',
    'https://demo.exam\u0000ple/path', 'https://demo.exam\tple/path', 'https://demo.example/path\u202E',
    'https:///demo.example', 'https://demo.example\\path', 'https://demo.example/path&quest;secret=fixture',
    'https://demo.example/path)other', 'custom+https://demo.example/path',
  ].join('\n'))).toEqual([])
})

it('returns one result per source and URL, preferring the earliest completed assistant handoff', () => {
  run('first')
  run('continued', 'codex', 'first')
  run('second', 'claude')
  run('unrelated')
  message('unrelated', 'https://unrelated.example')
  message('first', 'https://user.example/', 'user')
  message('first', `Draft preview ${demo}`, 'assistant', false)
  message('first', '[First handoff](HTTPS://DEMO.example/notes)')
  message('continued', `[Repeated handoff](${demo}) and https://continued.example/`)
  message('second', `[Shared handoff](${demo})`)
  appendEvent(db, 'second', { type: 'run.started', nativeRef: 'https://event.example' })
  const addMessage = db.prepare(`INSERT INTO events (run_id, seq, type, payload, at)
    VALUES ('second', ?, 'message', ?, 1)`)
  addMessage.run(50, JSON.stringify({ type: 'message', role: 'assistant', text: 'https://unindexed.example' }))
  for (const [seq, role] of ['tool', 'system'].entries()) {
    const text = `https://${role}.example`
    const row = addMessage.run(51 + seq, JSON.stringify({ type: 'message', role, text }))
    db.prepare(`INSERT INTO message_search_fts (rowid, text, scope)
      SELECT ?, ?, 'r' || key || 'r' FROM message_search_runs WHERE run_id = 'second'`).run(row.lastInsertRowid, text)
  }

  expect(siteMessages(db, [first, second, first])).toEqual([
    { source: first, url: demo, snippet: 'HTTPS://DEMO.example/notes', title: 'First handoff' },
    { source: first, url: 'https://continued.example/', snippet: 'https://continued.example/' },
    { source: second, url: demo, snippet: demo, title: 'Shared handoff' },
  ])
})

it('rejects noncanonical addresses and skips hidden and dismissed sources', () => {
  run('first')
  run('second', 'claude')
  message('first', demo)
  message('second', demo)
  db.exec(`INSERT INTO external_sessions (id, provider, native_ref, first_message, last_activity_at, created_at, state)
    VALUES ('external', 'codex', 'first', 'Synthetic prompt', 1, 1, 'dismissed')`)
  setSetting(db, HIDDEN_KEY, JSON.stringify(['claude']))
  expect(siteMessages(db, [first, second])).toEqual([])
  db.exec("UPDATE external_sessions SET state = 'filed' WHERE id = 'external'")
  expect(siteMessages(db, [` ${first}`, first.replace(/^orbit/, 'ORBIT'), `${first}?`, `${first}/extra`,
    'orbit://task/first', 'orbit://session/unknown/first', 'orbit://session/codex/%66irst', second])).toEqual([])
  expect(siteMessages(db, [first])).toEqual([{ source: first, url: demo, snippet: demo }])
})

it('bounds payload reads per source and across the family, independently of unrelated or nonmatching history', () => {
  const sources = Array.from({ length: 6 }, (_, i) => `source-${i}`)
  run('unrelated')
  for (const id of sources) run(id)
  for (let i = 0; i < 150; i++) message(sources[0]!, 'https://prompt.example/' + i, 'user')
  for (let i = 0; i < 30; i++) {
    message('unrelated', `https://unrelated.example/${i}`)
    for (const id of sources) {
      message(id, 'Synthetic history about HTTPS with no link')
      message(id, `https://demo.example/${id}/${i}`)
    }
  }

  const prepare = db.prepare.bind(db)
  let payloadReads = 0
  let scopedReads = 0
  vi.spyOn(db, 'prepare').mockImplementation(sql => {
    const query = prepare(sql)
    if (sql.includes('FROM message_search_fts')) {
      const all = query.all.bind(query)
      vi.spyOn(query, 'all').mockImplementation((...args) => {
        scopedReads++
        expect(args[0]).toMatch(/^scope : \("r\d+r"\) AND text : "https:\/\/"$/)
        return all(...args)
      })
    }
    if (sql === 'SELECT payload FROM events WHERE rowid = ?') {
      const get = query.get.bind(query)
      vi.spyOn(query, 'get').mockImplementation((...args) => {
        payloadReads++
        return get(...args)
      })
    }
    return query
  })

  const urls = sources.map(id => sessionLink('codex', id))
  expect(siteMessages(db, [urls[0]!]).map(hit => hit.url)).toEqual(
    Array.from({ length: 24 }, (_, i) => `https://demo.example/source-0/${i}`))
  expect([scopedReads, payloadReads]).toEqual([1, 24])
  const family = siteMessages(db, urls)
  for (const source of urls) expect(family.filter(hit => hit.source === source)).toHaveLength(16)
  expect([scopedReads, payloadReads]).toEqual([7, 24 + 96])
})

it('joins family handoffs once, skips user and incidental links, and never restores deleted artifacts', async () => {
  run('first')
  run('second', 'claude')
  const deleted = 'https://claude.ai/artifact/deleted'
  const url = 'https://guide.chatgpt.site/'
  const custom = 'https://launch.example.test/'
  recordArtifacts(db, { ...noArtifactFinds(), deleted: [{ url: deleted, at: 5 }] })
  message('first', 'Read https://docs.example.test/ and ' + deleted)
  for (let i = 0; i < 150; i++) message('second', 'https://user.chatgpt.site/' + i, 'user')
  message('second', 'Published [Guide](' + url + ')')
  message('second', 'Published site: [Launch](' + custom + ')')
  const live = siteMessageLinks('See ' + url)
  expect(await panelSites(db, undefined, [first, second], live)).toEqual([
    { title: 'Guide', source: second, url, snippet: url },
    { title: 'Launch', source: second, url: custom, snippet: custom },
  ])
  setSetting(db, HIDDEN_KEY, JSON.stringify(['claude']))
  expect(await panelSites(db, undefined, [first, second], [])).toEqual([])
  expect(await panelSites(db, undefined, [second, first], live)).toEqual([])
})
