import type { DatabaseSync } from 'node:sqlite'
import { HIDDEN_KEY, isHiddenProvider, parseHidden } from '../../shared/agents'
import { orbitUrl, parseOrbitUrl, sessionLink } from '../../shared/orbitLinks'
import type { Provider } from '../../shared/types'
import { httpUrl } from '../../shared/urls'
import { LISTED } from '../store/claudeArtifacts'
import { getSetting } from '../store/settings'
import { stmt } from '../store/sqlite'
import { artifactTitle, CLAUDE_ARTIFACT_SOURCE } from './claudeArtifacts'
import type { SitesHub } from './index'
import { hasSession } from './siteRelations'
import { isOpenSiteKey } from './types'

type Output = { key: string; title: string; url: string; source?: string }
type ArtifactRow = { url: string; title: string | null; session_id: string | null }

// json_each yields only the requested values. Each join seeks the publisher index or the URL primary key.
const artifactRows = (db: DatabaseSync, column: 'session_id' | 'url', values: ReadonlySet<string>) =>
  values.size ? stmt(db, `
    SELECT a.url, a.title, a.session_id
    FROM json_each(?) AS input CROSS JOIN claude_artifacts AS a ON a.${column} = input.value
    WHERE ${LISTED}`).all(JSON.stringify([...values])) as ArtifactRow[] : []

const isHttps = (url: string) => {
  const parsed = httpUrl(url)
  return parsed?.protocol === 'https:' && !parsed.username && !parsed.password
}

/** Read the local registry once for a session family and its exact message URLs. */
export async function sessionOutputs(db: DatabaseSync, hub: SitesHub | undefined, urls: string[], candidates: string[]): Promise<Output[]> {
  if (!urls.length && !candidates.length) return []

  const hidden = parseHidden(getSetting(db, HIDDEN_KEY))
  const visible = (provider: Provider) => !isHiddenProvider(hidden, provider)
  const sources = new Map<string, boolean>()
  function sourceOf(provider: Provider, ref: string | null | undefined): string | undefined {
    if (!ref || !visible(provider)) return
    const url = orbitUrl({ kind: 'session', provider, ref })
    if (!url) return
    if (!sources.has(url)) sources.set(url, hasSession(db, provider, ref))
    return sources.get(url) ? url : undefined
  }
  const publishers = new Set<string>()
  const editors = new Set<string>()
  for (const url of new Set(urls)) {
    const session = parseOrbitUrl(url)
    if (!session || sessionLink(session.provider, session.ref) !== url) continue
    if (session.provider === 'claude' && sourceOf('claude', session.ref)) publishers.add(session.ref)
    if (session.provider === 'codex' && sourceOf('codex', session.ref)) editors.add(session.ref)
  }

  const exact = new Set([...new Set(candidates)].filter(isHttps))
  const outputs = new Map<string, Output>()
  function add(key: string, title: string, url: string, source?: string) {
    if (!isOpenSiteKey(key) || outputs.has(key) || (!source && !exact.has(url)) || !isHttps(url)) return
    hub?.rememberOutput?.(key, url)
    outputs.set(key, { key, title, url, ...(source && { source }) })
  }
  if (visible('claude')) {
    for (const { url, title, session_id } of [
      ...artifactRows(db, 'session_id', publishers),
      ...artifactRows(db, 'url', exact),
    ]) {
      add(`${CLAUDE_ARTIFACT_SOURCE}:${url}`, artifactTitle(url, title), url, sourceOf('claude', session_id))
    }
  }
  for (const { key, title, url, provider, threadId } of hub?.outputSites?.(exact, editors, visible) ?? []) {
    add(key, title, url, sourceOf(provider, threadId))
  }
  return [...outputs.values()]
}
