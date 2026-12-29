import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { HIDDEN_KEY, parseHidden } from '../../shared/agents'
import { topicKinds, type SessionProjects, type TopicKind, type WorkRelation, type WorkTopics } from '../../shared/linkedWork'
import { orbitUrl, parseOrbitTarget, parseOrbitUrl, sessionLink } from '../../shared/orbitLinks'
import { PROVIDERS, type ChangeEvent } from '../../shared/types'
import { folderIdentity } from '../automation/sources'
import { normalizeTopic, type Contribution } from '../housekeeping/contributions'
import type { Continuity } from '../housekeeping/continuity'
import { recordClue, suggestProblems } from './problemContinuity'
import { getSetting } from './settings'
import { stmt, transaction } from './sqlite'
import { workRelations } from './workRelations'

const address = "('orbit://session/' || r.provider || '/' || r.native_ref)"
const visible = `r.native_ref IS NOT NULL AND r.origin = 'orbit'
  AND NOT EXISTS (SELECT 1 FROM external_sessions x
    WHERE x.provider = r.provider AND x.native_ref = r.native_ref AND x.state = 'dismissed')`
const allowed = (topic: string) => `NOT EXISTS (SELECT 1 FROM work_exclusions d WHERE d.url = ${address} AND d.topic = ${topic})`
const scopedTopic = `JOIN tracker_run_folders f ON f.run_id = r.id
  JOIN work_topics t ON t.id = e.topic AND t.directory = f.directory`
const topicMatch = `e.topic = ? AND ${visible} AND ${allowed('e.topic')}`

type ProjectsChange = Extract<ChangeEvent, { kind: 'sessionProjects' }>

function projectsChange(url: string, projectIds: string[]): ProjectsChange | undefined {
  if (projectIds.length) return { kind: 'sessionProjects', url, projectIds }
}

/** One part is a single activity. Two independent parts of a reply never qualify each other. */
export function recordContributions(db: DatabaseSync, runId: string, seq: number, parts: Contribution[], clue?: Continuity): ProjectsChange | undefined {
  if (!parts.length) return
  const directory = stmt(db, 'SELECT directory FROM tracker_run_folders WHERE run_id = ?').get(runId)?.directory
  if (!directory) return
  const projectIds = new Set<string>()
  transaction(db, () => {
    if (stmt(db, 'SELECT 1 FROM work_evidence WHERE run_id = ? AND seq = ?').get(runId, seq)) return
    parts.forEach((part, index) => {
      const topics: Partial<Record<TopicKind, string>> = {}
      for (const kind of topicKinds) {
        const name = part[kind]
        if (!name) continue
        const key = normalizeTopic(name)
        const product = kind === 'product' ? '' : normalizeTopic(part.product ?? '')
        const existing = stmt(db, 'SELECT id FROM work_topics WHERE directory = ? AND normalized = ? AND kind = ? AND product_key = ?')
          .get(directory, key, kind, product)
        const id = existing?.id ?? randomUUID()
        if (!existing) stmt(db, 'INSERT INTO work_topics (id, directory, kind, name, normalized, product_key) VALUES (?, ?, ?, ?, ?, ?)')
          .run(id, directory, kind, name, key, product)
        topics[kind] = id as string
      }
      // Keep the latest source for an identical contribution. Retain distinct
      // roles and combinations so verification never replaces an investigation.
      const ids = Object.values(topics)
      const facets = ids.join(',')
      for (const id of ids) {
        const written = stmt(db, `INSERT INTO work_evidence (run_id, seq, part, topic, role, facets) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT (run_id, facets, role, topic) DO UPDATE SET
            id = excluded.id, seq = excluded.seq, part = excluded.part
          WHERE excluded.seq > work_evidence.seq RETURNING id`).get(runId, seq, index, id, part.role, facets)
        if (written && id === topics.area) {
          recordClue(db, runId, seq, written.id as number, topics, parts.length === 1 ? clue : undefined)
        }
        if (written && id === topics.project) projectIds.add(id)
      }
    })
  })
  if (!projectIds.size) return
  const url = stmt(db, `SELECT ${address} AS url FROM runs r WHERE r.id = ? AND ${visible}`).get(runId)?.url
  if (typeof url !== 'string') return
  const session = parseOrbitUrl(url)
  if (session && !parseHidden(getSetting(db, HIDDEN_KEY)).some(p => p === session.provider)) {
    return projectsChange(url, [...projectIds])
  }
}

type Evidence = {
  id: string; kind: TopicKind; name: string; role: string; url: string
}

// A delegation is a direct navigation fact even with housekeeping off. Worker
// and lead do not inherit each other's topics or turn classifications.
export function delegationRelations(db: DatabaseSync, url: string): WorkRelation[] {
  const session = parseOrbitUrl(url)
  if (!session) return []
  const hidden = parseHidden(getSetting(db, HIDDEN_KEY))
  if (hidden.some(p => p === session.provider)) return []
  const rows = stmt(db, `WITH source AS (
      SELECT r.id FROM runs r WHERE r.provider = ? AND r.native_ref = ? AND ${visible}
    ), peers AS (
      SELECT w.run_id AS id, 'Delegated to' AS label FROM source s
        CROSS JOIN delegation_workers w ON w.lead_id = s.id
      UNION ALL
      SELECT w.lead_id, 'Delegated by' FROM source s
        CROSS JOIN delegation_workers w ON w.run_id = s.id
    )
    SELECT DISTINCT ${address} AS url, p.label FROM peers p CROSS JOIN runs r ON r.id = p.id
    WHERE ${visible}`).all(session.provider, session.ref) as unknown as WorkRelation[]
  return rows.filter(row => {
    const peer = parseOrbitUrl(row.url)
    return peer && row.url !== url && !hidden.some(p => p === peer.provider)
  })
}

function atSession(db: DatabaseSync, url: string): Evidence[] {
  const s = parseOrbitUrl(url)
  if (!s) return []
  return stmt(db, `SELECT DISTINCT t.id, t.kind, t.name, e.role, ${address} AS url
    FROM runs r JOIN tracker_run_folders f ON f.run_id = r.id
    JOIN work_evidence e ON e.run_id = r.id
    JOIN work_topics t ON t.id = e.topic AND t.directory = f.directory
    WHERE r.provider = ? AND r.native_ref = ? AND ${visible} AND ${allowed('e.topic')}
    ORDER BY e.seq DESC LIMIT 32`).all(s.provider, s.ref) as unknown as Evidence[]
}

// Match all requested facets on exactly the same (run, turn, part). Never take a
// transitive closure over a shared product, site, recurring agent or session.
function matching(db: DatabaseSync, path: string[], offset: number, limit: number, folder?: string, provider?: string, hidden: string[] = []): Evidence[] {
  const filters = path.slice(1).map(() => `AND EXISTS (
    SELECT 1 FROM work_evidence a WHERE a.run_id = e.run_id AND a.seq = e.seq
    AND a.part = e.part AND a.topic = ? AND ${allowed('a.topic')})`).join(' ')
  const scope = (folder ? ' AND r.folder = ?' : '') + (provider ? ' AND r.provider = ?' : '')
  const shown = hidden.length ? ' AND r.provider NOT IN (' + hidden.map(() => '?').join(',') + ')' : ''
  const constraints = `${topicMatch} ${filters} ${scope}${shown}`
  const args = [...path, ...(folder ? [folder] : []), ...(provider ? [provider] : []), ...hidden]
  // Seek the most recently recorded matches first. Stop at the requested
  // distinct addresses before expanding their other facets, even for a product.
  return stmt(db, `WITH page AS MATERIALIZED (
      SELECT DISTINCT r.provider, r.native_ref
      FROM work_evidence e INDEXED BY idx_work_topic
      CROSS JOIN runs r ON r.id = e.run_id
      ${scopedTopic}
      WHERE ${constraints} ORDER BY e.id DESC LIMIT ? OFFSET ?
    )
    SELECT ${address} AS url, t.id, t.kind, t.name, a.role
    FROM page p CROSS JOIN runs r ON r.provider = p.provider AND r.native_ref = p.native_ref
    CROSS JOIN work_evidence e ON e.run_id = r.id
    JOIN tracker_run_folders f ON f.run_id = r.id
    JOIN work_evidence a ON a.run_id = e.run_id AND a.seq = e.seq AND a.part = e.part
    JOIN work_topics t ON t.id = a.topic AND t.directory = f.directory
    WHERE ${constraints} AND ${allowed('a.topic')}
    GROUP BY r.provider, r.native_ref, t.id, a.role ORDER BY max(e.id) DESC`)
    .all(...args, limit, offset, ...args) as unknown as Evidence[]
}

function page(rows: Evidence[], path: string[], limit: number): WorkTopics {
  const topics = new Map<string, WorkTopics['topics'][number]>()
  const items = new Map<string, string>()
  for (const { url, id, name, kind, role } of rows) {
    if (!parseOrbitUrl(url)) continue
    const label = role[0]!.toUpperCase() + role.slice(1)
    if (id === path.at(-1) && !items.has(url)) items.set(url, label + ' · ' + name)
    if (!path.includes(id) && !topics.has(id)) topics.set(id, { id, name, kind, reason: label })
  }
  return {
    topics: [...topics.values()],
    items: [...items].slice(0, limit).map(([url, reason]) => ({ url, reason })),
    more: items.size > limit,
  }
}

const PAGE_SIZE = 20

const sessionProjectEvidence = `FROM runs r CROSS JOIN work_evidence e ON e.run_id = r.id
  ${scopedTopic}
  WHERE r.provider = ? AND r.native_ref = ? AND ${visible} AND t.kind = 'project'`

// Use the same contribution for both labels, even if the session discussed
// other areas or projects in its other turns.
const projectContext = (kind: 'product' | 'area') => `(
  SELECT t.name FROM work_evidence a JOIN work_topics t ON t.id = a.topic AND t.directory = p.directory
  WHERE a.run_id = p.run_id AND a.seq = p.seq AND a.part = p.part AND t.kind = '${kind}'
    AND ${allowed('a.topic')}
)`

export function sessionProjects(db: DatabaseSync, url: string, projectId?: string, offset = 0): SessionProjects {
  const session = typeof url === 'string' && parseOrbitUrl(url)
  if (!session || sessionLink(session.provider, session.ref) !== url ||
      (projectId !== undefined && (typeof projectId !== 'string' || projectId.length !== 36)) ||
      !Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid session projects request')
  const { provider, ref } = session
  const hidden = parseHidden(getSetting(db, HIDDEN_KEY))
  const empty: SessionProjects = { projects: [], urls: [], more: false }
  if (hidden.some(p => p === provider)) return empty
  if (projectId === undefined) {
    const rows = stmt(db, `WITH projects AS (
        SELECT t.id, t.name, t.directory, e.run_id, e.seq, e.part, e.id AS evidence,
          row_number() OVER (PARTITION BY t.id ORDER BY e.id DESC) AS occurrence
        ${sessionProjectEvidence} AND ${allowed('e.topic')}
      )
      SELECT p.id, p.name, ${projectContext('product')} AS product, ${projectContext('area')} AS area
      FROM projects p CROSS JOIN runs r ON r.id = p.run_id WHERE p.occurrence = 1
      ORDER BY p.evidence DESC`).all(provider, ref) as { id: string; name: string; product: string | null; area: string | null }[]
    return { ...empty, projects: rows.map(({ id, name, product, area }) => ({
      id, name, context: [product, area].filter(label => label !== null),
    })) }
  }
  if (!stmt(db, `SELECT 1 ${sessionProjectEvidence} AND ${allowed('e.topic')} AND e.topic = ? LIMIT 1`)
    .get(provider, ref, projectId)) return empty

  // Page indexed project postings directly. The topic ID already includes the
  // scoped directory and product, and peers need no facet expansion.
  const shown = PROVIDERS.filter(p => !hidden.some(hiddenProvider => hiddenProvider === p))
  const peers = stmt(db, `SELECT DISTINCT ${address} AS url
    FROM work_evidence e INDEXED BY idx_work_topic
    CROSS JOIN runs r ON r.id = e.run_id
    ${scopedTopic}
    WHERE ${topicMatch} AND ${address} <> ? AND r.provider IN (${shown.map(() => '?').join(',')})
      AND length(r.native_ref) BETWEEN 1 AND 128 AND r.native_ref NOT GLOB '*[^A-Za-z0-9_-]*'
      AND instr(r.native_ref, char(0)) = 0
    ORDER BY e.id DESC LIMIT ? OFFSET ?`)
    .all(projectId, url, ...shown, PAGE_SIZE + 1, offset) as { url: string }[]
  return { ...empty, urls: peers.slice(0, PAGE_SIZE).map(peer => peer.url), more: peers.length > PAGE_SIZE }
}

export function workTopics(db: DatabaseSync, url: string, path: string[], offset: number,
  sites: () => WorkRelation[] = () => []): WorkTopics {
  const target = typeof url === 'string' && parseOrbitTarget(url)
  if (!target || orbitUrl(target) !== url || !Array.isArray(path) || path.length > topicKinds.length ||
      path.some(id => typeof id !== 'string' || id.length !== 36) || !Number.isSafeInteger(offset) || offset < 0)
    throw new Error('Invalid related work request')
  // For an object, offer its direct sources as starting points only. Never turn
  // all of an agent's runs or all edits of a site into one project.
  const sources = target.kind === 'session' ? [url] :
    (target.kind === 'site' ? sites() : workRelations(db, url, 8)).map(r => r.url)
  const excluded = new Set(stmt(db, 'SELECT topic FROM work_exclusions WHERE url = ?').all(url).map(row => row.topic))
  const hidden = parseHidden(getSetting(db, HIDDEN_KEY))
  const root = sources.flatMap(source => {
    const session = parseOrbitUrl(source)
    return session && !hidden.some(p => p === session.provider) ? atSession(db, source) : []
  }).filter(row => !excluded.has(row.id))
  const start = page(root, [], PAGE_SIZE)
  if (target.kind === 'session' && root.length && (!path.length || !root.some(row => row.id === path[0]))) {
    suggestProblems(db, start, url, { hidden })
  }
  if (!path.length) return start
  if (path.some(id => excluded.has(id)) || !start.topics.some(t => t.id === path[0])) return page([], [], PAGE_SIZE)
  const result = page(matching(db, path, offset, PAGE_SIZE + 1, undefined, undefined, hidden), path, PAGE_SIZE)
  if (!result.more) suggestProblems(db, result, path, { hidden })
  result.topics = result.topics.filter(t => !excluded.has(t.id))
  return result
}

export function dismissTopic(db: DatabaseSync, url: string, id: string): ProjectsChange | undefined {
  const target = typeof url === 'string' && parseOrbitTarget(url)
  if (!target || orbitUrl(target) !== url || typeof id !== 'string') throw new Error('Invalid work association')
  const { changes } = stmt(db, 'INSERT OR IGNORE INTO work_exclusions SELECT ?, id FROM work_topics WHERE id = ?').run(url, id)
  if (!changes || target.kind !== 'session' || parseHidden(getSetting(db, HIDDEN_KEY)).some(p => p === target.provider)) return
  const rows = stmt(db, `SELECT DISTINCT t.id ${sessionProjectEvidence}
    AND (e.topic = ? OR (${allowed('e.topic')} AND EXISTS (
      SELECT 1 FROM work_evidence a JOIN work_topics facet ON facet.id = a.topic AND facet.directory = f.directory
      WHERE a.run_id = e.run_id AND a.seq = e.seq AND a.part = e.part AND a.topic = ?
        AND facet.kind IN ('product', 'area')
    )))`).all(target.provider, target.ref, id, id) as { id: string }[]
  return projectsChange(url, rows.map(row => row.id))
}

/** Retrieve exact topic names in the current directory. The session tool applies
 * its own current read policy to every candidate, including same-folder results. */
export function findWork(db: DatabaseSync, folder: string, query: string, limit: number, provider?: string) {
  const directory = folderIdentity(folder)
  if (!directory) return []
  const names = query.split(/\s*(?:\/|→|>)\s*/u).map(normalizeTopic)
  if (names.length > topicKinds.length) return []
  const path: string[] = []
  let product: string | undefined
  let problem = false
  for (const name of names) {
    // A bare title shared by two products is ambiguous. A product-first path disambiguates it.
    const hits = stmt(db, `SELECT t.id, t.kind FROM work_topics t
      WHERE t.directory = ? AND t.normalized = ? ${product ? 'AND t.product_key = ?' : ''}
      AND EXISTS (SELECT 1 FROM work_evidence e CROSS JOIN runs r ON r.id = e.run_id
        JOIN tracker_run_folders f ON f.run_id = r.id AND f.directory = t.directory
        WHERE e.topic = t.id AND r.folder = ? ${provider ? 'AND r.provider = ?' : ''}
        AND ${visible} AND ${allowed('e.topic')}) LIMIT 2`)
      .all(directory, name, ...(product ? [product] : []), folder, ...(provider ? [provider] : []))
    if (hits.length !== 1) return []
    path.push(hits[0]!.id as string)
    if (hits[0]!.kind === 'product') product = name
    if (hits[0]!.kind === 'problem') problem = true
  }
  const result = page(matching(db, path, 0, limit, folder, provider), path, limit)
  if (problem && result.items.length < limit) suggestProblems(db, result, path, { folder, provider })
  return result.items.slice(0, limit)
}
