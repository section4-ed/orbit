import { useCallback, useSyncExternalStore } from 'react'
import { sessionKey, type SessionRef } from '../../shared/thread'

export type Bookmark = { ref: SessionRef; messageId: string; title: string; snippet: string; savedAt: number }

type Listener = () => void
const STORE = 'orbit.bookmarks'
const emptyIds: ReadonlySet<string> = new Set()
const idsBySession = new Map<string, ReadonlySet<string>>()
const sessionListeners = new Map<string, Set<Listener>>()
const listListeners = new Set<Listener>()
let bookmarks: readonly Bookmark[] | undefined

function isBookmark(value: unknown): value is Bookmark {
  if (!value || typeof value !== 'object') return false
  const { ref, messageId, title, snippet, savedAt } = value as Partial<Bookmark>
  return (ref?.type === 'outside' || ref?.type === 'run') && typeof ref.id === 'string' && !!ref.id &&
    typeof messageId === 'string' && !!messageId && typeof title === 'string' && typeof snippet === 'string' &&
    typeof savedAt === 'number' && Number.isFinite(new Date(savedAt).getTime())
}

function readBookmarks(): readonly Bookmark[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(STORE) ?? '[]')
    if (Array.isArray(stored)) return stored.filter(isBookmark)
  } catch { /* The current window can still keep bookmarks in memory. */ }
  return []
}

function listSnapshot(): readonly Bookmark[] {
  if (bookmarks) return bookmarks
  const loaded = new Map<string, Set<string>>()
  bookmarks = [...readBookmarks()].sort((a, b) => b.savedAt - a.savedAt).filter(({ ref, messageId }) => {
    const key = sessionKey(ref)
    let ids = loaded.get(key)
    if (!ids) loaded.set(key, ids = new Set())
    if (ids.has(messageId)) return false
    ids.add(messageId)
    return true
  })
  for (const [key, ids] of loaded) idsBySession.set(key, ids)
  return bookmarks
}

function sessionSnapshot(key: string): ReadonlySet<string> {
  listSnapshot()
  return idsBySession.get(key) ?? emptyIds
}

/** Supply only assistant messages. The store keeps the excerpt and destination supplied by the thread. */
export function toggleBookmark({ ref, messageId, title, snippet, savedAt }: Bookmark): void {
  const key = sessionKey(ref)
  const ids = new Set(sessionSnapshot(key))
  const previous = listSnapshot()
  if (ids.delete(messageId)) {
    bookmarks = previous.filter(bookmark => sessionKey(bookmark.ref) !== key || bookmark.messageId !== messageId)
  } else {
    const bookmark = { ref: { type: ref.type, id: ref.id }, messageId, title, snippet, savedAt }
    if (!isBookmark(bookmark)) return
    ids.add(messageId)
    bookmarks = [bookmark, ...previous].sort((a, b) => b.savedAt - a.savedAt)
  }
  if (ids.size) idsBySession.set(key, ids)
  else idsBySession.delete(key)
  persist([key], [messageId])
}

export function moveBookmarks(from: string, ref: SessionRef) {
  const to = sessionKey(ref)
  const source = sessionSnapshot(from)
  if (from === to || !source.size) return
  const existing = sessionSnapshot(to)
  bookmarks = listSnapshot().flatMap(mark => sessionKey(mark.ref) !== from ? [mark] :
    existing.has(mark.messageId) ? [] : [{ ...mark, ref }])
  idsBySession.delete(from)
  idsBySession.set(to, new Set([...existing, ...source]))
  persist([from, to], source)
}

const markerKey = (key: string, id: string) => JSON.stringify([key, id])

function persist(keys: string[], changed: Iterable<string>) {
  try { localStorage.setItem(STORE, JSON.stringify(bookmarks)) }
  catch { /* Keep the change available in the current window. */ }
  for (const key of keys) {
    sessionListeners.get(key)?.forEach(listener => listener())
    for (const id of changed) sessionListeners.get(markerKey(key, id))?.forEach(listener => listener())
  }
  listListeners.forEach(listener => listener())
}

export function hasBookmark(ref: SessionRef, messageId: string): boolean {
  return sessionSnapshot(sessionKey(ref)).has(messageId)
}

/** The set's identity changes only when this session's saved message IDs change. */
export function useBookmarks(ref: SessionRef): ReadonlySet<string> {
  const key = sessionKey(ref)
  return useSyncExternalStore(useSubscription(key), () => sessionSnapshot(key))
}

export function useBookmarked(key: string, id: string) {
  return useSyncExternalStore(useSubscription(markerKey(key, id)), () => sessionSnapshot(key).has(id))
}

function useSubscription(key: string) {
  const subscribe = useCallback((listener: Listener) => {
    let listeners = sessionListeners.get(key)
    if (!listeners) sessionListeners.set(key, listeners = new Set())
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      if (!listeners.size) sessionListeners.delete(key)
    }
  }, [key])
  return subscribe
}

const subscribeToList = (listener: Listener) => {
  listListeners.add(listener)
  return () => void listListeners.delete(listener)
}

export const useBookmarkList = (): readonly Bookmark[] => useSyncExternalStore(subscribeToList, listSnapshot)
