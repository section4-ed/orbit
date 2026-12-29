// @vitest-environment node
import { DatabaseSync, StatementSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HIDDEN_KEY } from '../../../src/shared/agents'
import { sessionLink } from '../../../src/shared/orbitLinks'
import { SITES_REFRESH_AFTER_MS } from '../../../src/shared/sites'
import { chatgptSitesReader, type ChatgptSite } from '../../../src/main/sites/chatgptSites'
import { claudeArtifactsReader } from '../../../src/main/sites/claudeArtifacts'
import { sitesHub } from '../../../src/main/sites/index'
import { siteCollectionsReader } from '../../../src/main/sites/mcp/reader'
import { sessionOutputs } from '../../../src/main/sites/sessionOutputs'
import { recordArtifacts } from '../../../src/main/store/claudeArtifacts'
import { openDb } from '../../../src/main/store/db'
import { upsertExternalSession } from '../../../src/main/store/external'
import { setSetting } from '../../../src/main/store/settings'
import { noArtifactFinds } from '../../../src/main/tickets/claudeArtifacts'
import { standInCli } from './mcp/standIn'

let db: DatabaseSync
beforeEach(() => { db = openDb(':memory:') })
afterEach(() => { vi.restoreAllMocks(); db.close() })

function session(provider: 'claude' | 'codex', nativeRef: string) {
  upsertExternalSession(db, { provider, nativeRef, title: nativeRef, folder: '/fixtures', firstMessage: '', lastActivityAt: 1 })
  return sessionLink(provider, nativeRef)
}

const noSession = () => null

it('seeks live artifacts by publisher and exact URL, with no tab listing or address writes', async () => {
  const root = session('claude', 'root')
  const child = session('claude', 'child')
  const base = 'https://claude.ai/artifact/'
  const unrelated = Array.from({ length: 200 }, (_, i) => ({
    url: base + i, by: 'unrelated', at: 1, title: 'Unrelated',
  }))
  recordArtifacts(db, {
    ...noArtifactFinds(),
    published: [
      { url: base + 'root', by: 'root', at: 1, title: 'Plan' },
      { url: base + 'child', by: 'child', at: 1, title: null },
      { url: base + 'deleted', by: 'root', at: 1, title: 'Deleted' },
      ...unrelated,
    ],
    deleted: [{ url: base + 'deleted', at: 2 }],
  })
  const reader = claudeArtifactsReader(db, noSession)
  const list = vi.spyOn(reader, 'read')
  const hub = sitesHub([reader], { onChange: () => {} })
  const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare')
  const all = vi.spyOn(StatementSync.prototype, 'all')
  const candidates = [base + 'child', base + 'deleted', base + '5', base + '6?extra=1', base + '7#more', base + 'unknown']
  const outputs = await sessionOutputs(db, hub, [root, child, root, 'orbit://session/claude/unrelated'], candidates.flatMap(url => Array(30).fill(url)))
  expect(outputs).toEqual([
    { key: 'claude-artifacts:' + base + 'root', title: 'Plan', url: base + 'root', source: root },
    { key: 'claude-artifacts:' + base + 'child', title: 'Artifact child', url: base + 'child', source: child },
    { key: 'claude-artifacts:' + base + '5', title: 'Unrelated', url: base + '5' },
  ])
  expect(list).not.toHaveBeenCalled()
  expect(all).toHaveBeenCalledTimes(2)
  const reads = prepare.mock.calls.map(([sql]) => sql).filter(sql => sql.includes('CROSS JOIN claude_artifacts'))
  expect(reads).toHaveLength(2)
  const plans = reads.map(sql => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('[]').map(row => row.detail).join(' '))
  expect(plans[0]).toContain('SEARCH a USING INDEX idx_claude_artifacts_live_session')
  expect(plans[1]).toContain('SEARCH a USING INDEX sqlite_autoindex_claude_artifacts')
  expect(db.prepare('SELECT count(*) AS n FROM orbit_object_ids').get()?.n).toBe(0)
  expect(await hub.link(outputs[0]!.key)).toBe(outputs[0]!.url)
  expect(list).not.toHaveBeenCalled()
  setSetting(db, HIDDEN_KEY, '["claude"]')
  expect(await sessionOutputs(db, hub, [root, child], candidates)).toEqual([])
})

it('reuses verified indexes across reads and drops expired, disconnected, or signed-out snapshots', async () => {
  let now = 1_000_000
  const editor = session('codex', 'editor')
  const author = session('codex', 'author')
  const site: ChatgptSite = { id: 'edit', title: 'Edited page', url: 'https://edit.chatgpt.site/', updatedAt: null, threadId: 'editor' }
  const publicPage = { ...site, id: 'other', title: 'Other page', url: 'https://other.chatgpt.site/', threadId: 'author' }
  const visitUrl = vi.fn(() => 'https://unrelated.chatgpt.site/')
  const value = [site, publicPage, { ...site, id: 'unrelated', threadId: 'another', get url() { return visitUrl() } }]
  let installed = true
  const fetch = vi.fn(async () => value)
  const reader = chatgptSitesReader({
    codexBinary: async () => installed ? '/fixture/codex' : null,
    fetch, sessionOf: noSession, now: () => now,
    store: { load: () => ({ value, fetchedAt: now }), save: () => {} },
  })
  const cli = standInCli([{ name: 'test-host', stores: [{ prefix: 'portfolio' }] }])
  const collections = siteCollectionsReader({ open: async name => name === 'codex' ? cli.open() : null, now: () => new Date(now) })
  const listSites = vi.spyOn(reader, 'read')
  const listCollections = vi.spyOn(collections, 'read')
  const hub = sitesHub([reader], { onChange: () => {}, collections, now: () => now })
  const contractUrl = 'https://q3-plan.example.test/'
  const candidates = [publicPage.url, contractUrl, contractUrl + '?other=1', 'http://q3-plan.example.test/']
  expect(await sessionOutputs(db, hub, [editor], candidates)).toEqual([])
  expect(fetch).not.toHaveBeenCalled()
  expect(cli.stats.opened).toBe(0)
  await hub.refresh(true)
  const expected = [
    { key: 'chatgpt-sites:edit', title: site.title, url: site.url, source: editor },
    { key: 'chatgpt-sites:other', title: publicPage.title, url: publicPage.url, source: author },
    { key: 'mcp:codex:test-host:portfolio:s1', title: 'Q3 plan', url: contractUrl },
  ]
  expect(await sessionOutputs(db, hub, [editor], candidates)).toEqual(expected)
  visitUrl.mockClear()
  for (let i = 0; i < 10; i++) expect(await sessionOutputs(db, hub, [editor], candidates)).toEqual(expected)
  expect(visitUrl).not.toHaveBeenCalled()
  expect(listSites).not.toHaveBeenCalled()
  expect(listCollections).not.toHaveBeenCalled()
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(cli.stats.opened).toBe(1)
  for (const { key, url } of expected) expect(await hub.link(key)).toBe(url)

  setSetting(db, HIDDEN_KEY, '["codex"]')
  expect(await sessionOutputs(db, hub, [editor], candidates)).toEqual([])
  setSetting(db, HIDDEN_KEY, '[]')
  now += SITES_REFRESH_AFTER_MS
  expect(await sessionOutputs(db, hub, [editor], candidates)).toEqual([])
  await hub.refresh(true)
  expect(await sessionOutputs(db, hub, [editor], candidates)).toEqual(expected)

  installed = false
  cli.set('test-host', { status: 'needs-auth' })
  await hub.refresh(true)
  expect(await sessionOutputs(db, hub, [editor], candidates)).toEqual([])
  cli.set('test-host', { status: 'connected' })
  installed = true
  await hub.refresh(true)
  expect(await sessionOutputs(db, hub, [editor], candidates)).toEqual(expected)
  hub.codexAccountChanged?.()
  expect(await sessionOutputs(db, hub, [editor], candidates)).toEqual([])
  await expect(hub.link(expected[2]!.key)).rejects.toThrow('no longer listed')
  await hub.dispose()
})

it('does not adopt a disconnected account’s in-flight collection result', async () => {
  const cli = standInCli([{ name: 'test-host' }])
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  const collections = siteCollectionsReader({
    open: async name => {
      if (name !== 'codex') return null
      await promise
      return cli.open()
    },
  })
  const hub = sitesHub([], { onChange: () => {}, collections })
  const started = hub.refresh(true)
  hub.codexAccountChanged?.()
  resolve()
  await started
  expect(collections.collectionHint!('codex', false)).toBe(false)
  const url = 'https://q3-plan.example.test/'
  expect(await sessionOutputs(db, hub, [], [url])).toEqual([])
  expect(cli.stats).toEqual({ opened: 1, closed: 1 })
  await hub.refresh()
  expect(collections.collectionHint!('codex', false)).toBe(true)
  expect(await sessionOutputs(db, hub, [], [url])).toMatchObject([{ title: 'Q3 plan', url }])
  hub.codexAccountChanged?.()
  expect(collections.collectionHint!('codex', false)).toBe(false)
  expect(cli.stats).toEqual({ opened: 2, closed: 2 })
  await hub.dispose()
})
