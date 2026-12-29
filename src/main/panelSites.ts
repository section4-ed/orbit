import type { DatabaseSync } from 'node:sqlite'
import { HIDDEN_KEY, isHiddenProvider, parseHidden } from '../shared/agents'
import { parseOrbitUrl, sessionLink } from '../shared/orbitLinks'
import { siteMessageLinks, type SiteMessageLink } from '../shared/siteMessageLinks'
import type { SessionSite } from '../shared/sites'
import { isDismissedSessionLink } from './deepLink'
import type { SitesHub } from './sites'
import { sessionOutputs } from './sites/sessionOutputs'
import { stmt } from './store/sqlite'
import { getSetting } from './store/settings'
import { siteMessages } from './store/siteMessages'
import { artifactUrl } from './tickets/claudeArtifacts'

/** The first source is the open thread. Its rendered messages can precede indexing or come from outside Orbit. */
export async function panelSites(db: DatabaseSync, hub: SitesHub | undefined, sources: string[], live: SiteMessageLink[]): Promise<SessionSite[]> {
  if (!Array.isArray(sources) || sources.length > 24 || !Array.isArray(live) || live.length > 64 ||
    live.some(link => !link || typeof link.snippet !== 'string' || link.snippet.length > 2048)) throw new Error('Invalid session output request')
  const hidden = parseHidden(getSetting(db, HIDDEN_KEY))
  const urls = sources.filter(url => {
    const ref = typeof url === 'string' && url.length <= 160 && parseOrbitUrl(url)
    return ref && sessionLink(ref.provider, ref.ref) === url && !isHiddenProvider(hidden, ref.provider) && !isDismissedSessionLink(db, url)
  })
  const current = urls[0]
  if (!current || current !== sources[0]) return []
  const messages = siteMessages(db, urls)
  for (const { snippet, title, published } of live) {
    const link = siteMessageLinks(snippet)[0]
    if (!link || link.snippet !== snippet) continue
    if (typeof title === 'string' && title.length <= 160 && !/[\p{Cc}\p{Cf}]/u.test(title)) link.title = title
    if (published === true) link.published = true
    messages.push({ source: current, ...link })
  }
  const matches = new Map<string, typeof messages>()
  for (const message of messages) {
    const existing = matches.get(message.url)
    if (existing) existing.push(message)
    else matches.set(message.url, [message])
  }
  const results = new Map<string, SessionSite>()
  for (const site of await sessionOutputs(db, hub, urls, [...matches.keys()])) {
    const hits = matches.get(site.url)
    const hit = hits?.find(m => m.source === site.source) ?? hits?.[0]
    const source = hit?.source ?? site.source
    if (!source || !urls.includes(source)) continue
    results.set(site.url, { ...site, source, snippet: hit?.snippet })
  }
  // Fresh provider and explicit custom site handoffs can precede the next Sites refresh.
  for (const [url, hits] of matches) {
    if (results.has(url)) continue
    const { hostname, port } = new URL(url)
    if (port) continue
    if (artifactUrl(url)) {
      if (isHiddenProvider(hidden, 'claude') || stmt(db, 'SELECT 1 FROM claude_artifacts WHERE url = ?').get(url)) continue
    } else if (hostname.endsWith('.chatgpt.site')) {
      if (isHiddenProvider(hidden, 'codex')) continue
    } else if (!hits.some(hit => hit.published)) continue
    const hit = hits.find(hit => hit.published) ?? hits[0]!
    results.set(url, { url, title: hit.title || hostname, source: hit.source, snippet: hit.snippet })
  }
  return [...results.values()]
}
