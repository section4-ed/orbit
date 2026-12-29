import type { DatabaseSync } from 'node:sqlite'
import { HIDDEN_KEY, parseHidden } from '../../shared/agents'
import { parseOrbitUrl, sessionLink } from '../../shared/orbitLinks'
import { siteMessageLinks, type SiteMessageLink } from '../../shared/siteMessageLinks'
import { indexedHttpsMessages } from './messageIndex'
import { getSetting } from './settings'
import { stmt } from './sqlite'

const MAX_SOURCES = 24
const RUNS_PER_SOURCE = 4
const POSTINGS_PER_SOURCE = 24
const MAX_POSTINGS = 96

const RUN_KEYS = `SELECT m.key FROM (
    SELECT id FROM runs WHERE provider = ?1 AND native_ref = ?2 ORDER BY rowid LIMIT ?3
  ) AS r CROSS JOIN message_search_runs m ON m.run_id = r.id
  WHERE NOT EXISTS (SELECT 1 FROM external_sessions
    WHERE provider = ?1 AND native_ref = ?2 AND state = 'dismissed')`

/** Link evidence from already indexed messages in the caller's current family. */
export function siteMessages(db: DatabaseSync, urls: string[]): (SiteMessageLink & { source: string })[] {
  if (!urls.length) return []
  const hidden = parseHidden(getSetting(db, HIDDEN_KEY))
  const scopes = [...new Set(urls.slice(0, MAX_SOURCES))].flatMap(source => {
    const session = typeof source === 'string' && source.length <= 160 && parseOrbitUrl(source)
    if (!session || sessionLink(session.provider, session.ref) !== source || hidden.some(p => p === session.provider)) return []
    const keys = stmt(db, RUN_KEYS).all(session.provider, session.ref, RUNS_PER_SOURCE).map(row => Number(row.key))
    return keys.length ? [{ source, keys }] : []
  })
  const result: (SiteMessageLink & { source: string })[] = []
  let remaining = MAX_POSTINGS
  for (const [i, { source, keys }] of scopes.entries()) {
    const budget = Math.min(POSTINGS_PER_SOURCE, Math.floor(remaining / (scopes.length - i)))
    const { checked, messages } = indexedHttpsMessages(db, keys, budget)
    remaining -= checked

    const links = new Map<string, SiteMessageLink>()
    // Prefer the first completed handoff. Some records only have assistant updates.
    for (const final of [true, false]) {
      for (const message of messages) {
        if (Boolean(message.final) !== final) continue
        for (const link of siteMessageLinks(message.text)) {
          if (!links.has(link.url)) links.set(link.url, link)
        }
      }
    }
    for (const link of links.values()) result.push({ source, ...link })
  }
  return result
}
