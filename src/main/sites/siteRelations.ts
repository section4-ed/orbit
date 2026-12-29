import type { DatabaseSync } from 'node:sqlite'
import type { WorkRelation } from '../../shared/linkedWork'
import { orbitUrl, parseOrbitTarget } from '../../shared/orbitLinks'
import type { Provider } from '../../shared/types'
import { objectKey, objectUrl } from '../store/linkedWork'
import { LISTED as LIVE_ARTIFACT } from '../store/claudeArtifacts'
import { stmt } from '../store/sqlite'
import { artifactTitle, CLAUDE_ARTIFACT_SOURCE } from './claudeArtifacts'
import type { SitesHub } from './index'

const ARTIFACT_KEY_PREFIX = `${CLAUDE_ARTIFACT_SOURCE}:`
const PUBLISHED_SITES = `
  SELECT artifact.url, address.id
  FROM claude_artifacts AS artifact
  LEFT JOIN orbit_object_ids AS address
    ON address.kind = 'site' AND address.object_key = '${ARTIFACT_KEY_PREFIX}' || artifact.url
  WHERE artifact.session_id = ? AND ${LIVE_ARTIFACT}
  ORDER BY artifact.url`

const PUBLISHER = `SELECT session_id, title FROM claude_artifacts WHERE url = ? AND ${LIVE_ARTIFACT}`

export function linkedSiteTitle(db: DatabaseSync, key: string, hub?: SitesHub): string | null {
  if (!key.startsWith(ARTIFACT_KEY_PREFIX)) return hub?.chatgptEdits?.titleOf(key) ?? null
  const url = key.slice(ARTIFACT_KEY_PREFIX.length)
  const row = stmt(db, PUBLISHER).get(url)
  return row ? artifactTitle(url, row.title as string | null) : null
}

/** Same eligibility as the Sites tab's session link. Stop at one live row even if the session has many runs. */
export function hasSession(db: DatabaseSync, provider: Provider, ref: string): boolean {
  return stmt(db, `
    SELECT 1 FROM runs WHERE provider = ? AND native_ref = ?
    UNION ALL
    SELECT 1 FROM external_sessions WHERE provider = ? AND native_ref = ? AND state = 'new'
    LIMIT 1`).get(provider, ref, provider, ref) !== undefined
}

function sessionRelation(db: DatabaseSync, provider: Provider, ref: unknown, label: string): WorkRelation[] {
  if (typeof ref !== 'string') return []
  const url = orbitUrl({ kind: 'session', provider, ref })
  return url && hasSession(db, provider, ref) ? [{ url, label }] : []
}

interface SitePage {
  offset: number
  limit: number
  more: boolean
  seen: ReadonlyMap<string, unknown>
}

// Skip manual links before looking one record ahead. Assign new addresses only to displayed rows.
function pageOf<T>(rows: Iterable<T>, page: SitePage, excluded: (row: T) => boolean) {
  let skip = page.offset
  const selected: T[] = []
  for (const row of rows) {
    if (excluded(row)) continue
    if (skip > 0) { skip--; continue }
    if (selected.length === page.limit) { page.more = true; break }
    selected.push(row)
  }
  return selected
}

/** Local site metadata. The only writes are first-time addresses for matching sites. */
export function siteRelations(db: DatabaseSync, url: string, hub?: SitesHub, page?: SitePage): WorkRelation[] {
  const target = typeof url === 'string' ? parseOrbitTarget(url) : null
  if (target?.kind === 'session' && target.provider === 'claude') {
    if (!hasSession(db, 'claude', target.ref)) return []
    type Published = { url: string; id: string | null }
    const query = stmt(db, PUBLISHED_SITES)
    const sites = page ? pageOf(query.iterate(target.ref) as unknown as Iterable<Published>, page,
      row => !!row.id && page.seen.has(orbitUrl({ kind: 'site', id: row.id })!)) : query.all(target.ref) as Published[]
    return sites.map(({ url, id }) => ({
      url: id ? orbitUrl({ kind: 'site', id })! : objectUrl(db, 'site', ARTIFACT_KEY_PREFIX + url),
      label: 'Published',
    }))
  }
  if (target?.kind === 'session' && target.provider === 'codex') {
    const keys = hub?.chatgptEdits?.siteKeys(target.ref)
    if (!keys?.length || !hasSession(db, 'codex', target.ref)) return []
    let selected = keys
    if (page) {
      // Only explicit site links can overlap. Skipping an earlier page needs no per-site lookup.
      const excluded = new Set<string>()
      for (const address of page.seen.keys()) {
        if (!address.startsWith('orbit://site/')) continue
        const key = objectKey(db, address)
        if (key) excluded.add(key)
      }
      if (excluded.size) selected = pageOf(keys, page, key => excluded.has(key))
      else {
        page.more = keys.length > page.offset + page.limit
        selected = keys.slice(page.offset, page.offset + page.limit)
      }
    }
    return selected.map(key => ({ url: objectUrl(db, 'site', key), label: 'Edited' }))
  }
  if (target?.kind !== 'site') return []

  const key = objectKey(db, url)
  if (key === null) return []
  if (key.startsWith(ARTIFACT_KEY_PREFIX)) {
    const publisher = stmt(db, PUBLISHER).get(key.slice(ARTIFACT_KEY_PREFIX.length))?.session_id
    return sessionRelation(db, 'claude', publisher, 'Published by')
  }
  return sessionRelation(db, 'codex', hub?.chatgptEdits?.threadOf(key), 'Last edited by')
}
