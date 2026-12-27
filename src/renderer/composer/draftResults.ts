import { useMemo } from 'react'
import { hasTrigram, messageExcerpt } from '../../shared/search'
import { sessionFromKey } from '../../shared/thread'
import { oneLine, searchTerms } from '../../shared/text'
import type { SessionRef } from '../../shared/thread'
import type { SessionHit } from '../../shared/types'
import type { DraftEntry } from './draftDiscovery'

export type DraftSessionLookup = (ref: SessionRef) => SessionHit | undefined

interface DraftMatch {
  key: string
  session: SessionHit
  preview: string
}

interface IndexedDraft {
  entry: DraftEntry
  session?: SessionHit
  title: string
  text: string
}

const path = (value: string) => value.replace(/\/+$/, '')

/** Keep metadata and normalized text for unchanged drafts across edits and searches. */
export function useDraftResults(entries: readonly DraftEntry[], resolve?: DraftSessionLookup, query = '', folder?: string): DraftMatch[] {
  const index = useMemo(() => {
    let cache = new Map<string, IndexedDraft>()
    return (source: readonly DraftEntry[]) => {
      const next = new Map<string, IndexedDraft>()
      const indexed = source.map(entry => {
        const previous = cache.get(entry.key)
        if (previous?.entry === entry) {
          next.set(entry.key, previous)
          return previous
        }
        const ref = sessionFromKey(entry.key)
        const session = previous && previous.entry.session === entry.session ? previous.session :
          (ref && resolve?.(ref)) || entry.session
        const item = { entry, session, title: session?.title.toLowerCase() ?? '', text: entry.text.toLowerCase() }
        next.set(entry.key, item)
        return item
      })
      cache = next
      return indexed
    }
  }, [resolve])
  const indexed = useMemo(() => index(entries), [index, entries])
  return useMemo(() => {
    const terms = searchTerms(query.toLowerCase())
    const scoped = folder === undefined ? undefined : path(folder)
    return indexed.flatMap(({ entry, session, title, text }) => {
      if (!session || (scoped !== undefined && (session.folder === null || path(session.folder) !== scoped))) return []
      if (!terms.every(term => title.includes(term) || text.includes(term))) return []
      const inText = terms.filter(term => text.includes(term))
      const excerpt = inText.some(hasTrigram) ? messageExcerpt('user', entry.text, inText).snippet : entry.text
      const preview = oneLine(excerpt, 120) ||
        (entry.attachments === 1 ? '1 attachment' : `${entry.attachments} attachments`)
      return [{ key: entry.key, session, preview, editedAt: entry.editedAt ?? (Date.parse(session.activityAt) || 0) }]
    }).sort((a, b) => b.editedAt - a.editedAt || a.key.localeCompare(b.key))
  }, [indexed, query, folder])
}
