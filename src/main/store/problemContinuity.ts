import type { DatabaseSync } from 'node:sqlite'
import { isUuid } from '../../shared/guards'
import { parseOrbitUrl } from '../../shared/orbitLinks'
import type { WorkTopics, TopicKind } from '../../shared/linkedWork'
import type { Continuity } from '../housekeeping/continuity'
import { issueWorkspace } from '../tickets/parse'
import { objectKey } from './linkedWork'
import { groupBy, stmt } from './sqlite'

type Facets = Partial<Record<TopicKind, string>>

// Resolve references against records Orbit already owns. No external calls,
// prompts, user-supplied IDs as authority, or raw excerpts in the index.
function verifiedKey(db: DatabaseSync, { kind, key }: Continuity) {
  if (kind === 'behavior') return key
  if (kind === 'task') return objectKey(db, key)
  const id = key.split('/').at(-1)!
  const ticket = stmt(db, 'SELECT uuid, url FROM linear_tickets WHERE id = ?').get(id)
  const workspace = issueWorkspace(key, id)
  if (workspace && isUuid(ticket?.uuid) && typeof ticket.url === 'string' && issueWorkspace(ticket.url, id) === workspace)
    return ticket.uuid
}

export function recordClue(db: DatabaseSync, run: string, seq: number, evidence: number, ids: Facets, clue?: Continuity) {
  if (!ids.product || !ids.area) return
  // Repeated turns can share one area posting but concern different
  // behaviors. Replace only the same clue. If a later diagnosis has no
  // supporting clue, retire the previous tentative diagnosis in this scope.
  const key = clue && verifiedKey(db, clue)
  const missingTask = clue?.kind === 'task' && key &&
    !stmt(db, "SELECT 1 FROM todos WHERE id = ? AND deleted_at IS NULL AND state != 'dismissed'").get(key)
  if (!clue || !key || missingTask) {
    stmt(db, `DELETE FROM work_clues WHERE run_id = ? AND area = ? AND project = ? AND seq <= ?
      AND (evidence = ? OR (? IS NOT NULL AND problem IS NULL))`)
      .run(run, ids.area, ids.project ?? '', seq, evidence, ids.problem ?? null)
    return
  }
  stmt(db, `INSERT INTO work_clues(run_id, seq, evidence, product, area, project, problem, kind, clue)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (run_id, area, project, kind, clue) DO UPDATE SET
      seq = excluded.seq, evidence = excluded.evidence, problem = excluded.problem
    WHERE excluded.seq > work_clues.seq`)
    .run(run, seq, evidence, ids.product, ids.area, ids.project ?? '', ids.problem ?? null, clue.kind, key)
}

type Peer = {
  url: string; role: string; area: string; project: string
  kind: Continuity['kind']; clue: string; problem: string | null; name: string | null
}
type Scope = { hidden?: string[]; folder?: string; provider?: string }
const reasons = { task: 'same task', ticket: 'same issue', behavior: 'similar behavior' }
const CAP = 64
const SUGGESTIONS = 8

/** Compare only original contributions. Scope both sides before deciding
 * ambiguity. Overfull groups abstain instead of deciding from a partial set. */
export function suggestProblems(db: DatabaseSync, result: WorkTopics, source: string | string[], scope: Scope) {
  const session = typeof source === 'string' ? parseOrbitUrl(source) : null
  const path = Array.isArray(source) ? source : []
  if (!session && !path.length) return
  const address = "('orbit://session/' || r.provider || '/' || r.native_ref)"
  const eligible = `r.origin = 'orbit' AND r.native_ref IS NOT NULL AND
    (?1 IS NULL OR r.folder = ?1) AND (?2 IS NULL OR r.provider = ?2)
    AND r.provider NOT IN (SELECT value FROM json_each(?3))
    AND NOT EXISTS (SELECT 1 FROM external_sessions x WHERE x.provider = r.provider
      AND x.native_ref = r.native_ref AND x.state = 'dismissed')
    AND NOT EXISTS (SELECT 1 FROM work_exclusions d WHERE d.url = ${address}
      AND d.topic IN (c.product, c.area, c.project, c.problem))
    AND (c.kind != 'ticket' OR EXISTS (SELECT 1 FROM linear_tickets l WHERE l.uuid = c.clue))
    AND (c.kind != 'task' OR EXISTS (SELECT 1 FROM todos t WHERE t.id = c.clue AND t.deleted_at IS NULL AND t.state != 'dismissed'))`
  const joins = `JOIN tracker_run_folders f ON f.run_id = r.id
    JOIN work_topics a ON a.id = c.area AND a.directory = f.directory`
  const seeds = session
    ? `FROM runs r CROSS JOIN work_clues c ON c.run_id = r.id ${joins}
       WHERE r.provider = ?4 AND r.native_ref = ?5`
    : `FROM work_clues c INDEXED BY idx_clue_problem CROSS JOIN runs r ON r.id = c.run_id ${joins}
       WHERE c.problem IN (SELECT value FROM json_each(?4))
       AND NOT EXISTS (SELECT 1 FROM json_each(?4) WHERE value NOT IN (c.product, c.area, c.project, c.problem))`
  const rows = stmt(db, `WITH seeds AS MATERIALIZED (
      SELECT DISTINCT c.area, c.project, c.kind, c.clue ${seeds} AND ${eligible} LIMIT 8
    )
    SELECT ${address} AS url, e.role, w.area, w.project, w.kind, w.clue, w.problem, t.name
    FROM seeds k CROSS JOIN work_clues w ON w.id IN (
      SELECT c.id FROM work_clues c INDEXED BY idx_work_clue
      CROSS JOIN runs r ON r.id = c.run_id ${joins}
      WHERE c.area = k.area AND c.project = k.project AND c.kind = k.kind AND c.clue = k.clue
        AND ${eligible} LIMIT ${CAP + 1}
    )
    CROSS JOIN work_evidence e ON e.id = w.evidence CROSS JOIN runs r ON r.id = w.run_id
    LEFT JOIN work_topics t ON t.id = w.problem`).all(scope.folder ?? null, scope.provider ?? null,
      JSON.stringify(scope.hidden ?? []), ...(session ? [session.provider, session.ref] : [JSON.stringify(path)])) as unknown as Peer[]
  const groups = groupBy(rows, row => JSON.stringify([row.area, row.project, row.kind, row.clue]))
  const seen = new Set(result.items.map(item => item.url))
  const known = new Set(result.topics.map(topic => topic.id))
  let remaining = SUGGESTIONS
  for (const peers of groups.values()) {
    if (peers.length > CAP) continue
    // A second named outcome or competing diagnosis makes the clue ambiguous.
    const investigations = peers.filter(p => p.role === 'investigated')
    const outcomes = peers.filter(p => p.role !== 'investigated')
    if (new Set(investigations.map(p => p.problem)).size > 1 || new Set(outcomes.map(p => p.problem)).size > 1) continue
    for (const peer of peers) {
      if (session && peer.url !== source) continue
      const others = peer.role === 'investigated' ? outcomes : investigations
      const target = others.find(p => p.problem && p.problem !== peer.problem && p.url !== peer.url)
      if (!target?.problem || !target.name || !parseOrbitUrl(peer.url)) continue
      if (session ? known.has(target.problem) : !path.includes(target.problem) || seen.has(peer.url)) continue
      if (stmt(db, 'SELECT 1 FROM work_exclusions WHERE url = ? AND topic = ?').get(peer.url, target.problem)) continue
      const reason = 'Possible match · ' + reasons[peer.kind]
      if (session) {
        result.topics.push({ id: target.problem, kind: 'problem', name: target.name, reason })
        known.add(target.problem)
      } else {
        result.items.push({ url: peer.url, reason: reason + ' · ' + peer.role })
        seen.add(peer.url)
      }
      if (--remaining === 0) return
    }
  }
}
