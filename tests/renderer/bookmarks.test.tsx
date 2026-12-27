import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Bookmark } from '../../src/renderer/tabs/bookmarks'

const load = () => import('../../src/renderer/tabs/bookmarks')
const store = 'orbit.bookmarks'
const bookmark: Bookmark = {
  ref: { type: 'outside', id: 'synthetic-session' },
  messageId: 'message-1', title: 'Fixture review', snippet: 'The results are ready.', savedAt: 1_750_000_000_000,
}
const runBookmark: Bookmark = { ...bookmark, ref: { type: 'run', id: bookmark.ref.id } }

describe('assistant message bookmarks', () => {
  beforeEach(() => {
    localStorage.removeItem(store)
    vi.resetModules()
  })

  it('stores only bookmark metadata and restores additions and removals across reloads', async () => {
    const { toggleBookmark } = await load()
    const message = { ...bookmark, text: 'Full message body' }
    toggleBookmark(message)
    expect(JSON.parse(localStorage.getItem(store)!)).toEqual([bookmark])

    vi.resetModules()
    const restored = await load()
    expect(restored.hasBookmark(bookmark.ref, bookmark.messageId)).toBe(true)
    expect(restored.hasBookmark(runBookmark.ref, runBookmark.messageId)).toBe(false)
    restored.toggleBookmark(bookmark)

    vi.resetModules()
    expect((await load()).hasBookmark(bookmark.ref, bookmark.messageId)).toBe(false)
  })

  it('moves outside bookmarks once and coalesces an existing run bookmark', async () => {
    const { toggleBookmark, moveBookmarks, hasBookmark } = await load()
    toggleBookmark(bookmark)
    toggleBookmark(runBookmark)
    toggleBookmark({ ...bookmark, messageId: 'second' })
    moveBookmarks('outside:' + bookmark.ref.id, runBookmark.ref)
    expect(hasBookmark(bookmark.ref, bookmark.messageId)).toBe(false)
    expect(hasBookmark(runBookmark.ref, 'second')).toBe(true)
    expect(JSON.parse(localStorage.getItem(store)!)).toHaveLength(2)
  })

  it('updates only the affected message marker', async () => {
    const { toggleBookmark, useBookmarked } = await load()
    const key = 'outside:' + bookmark.ref.id
    const other = vi.fn(() => useBookmarked(key, 'another'))
    renderHook(other)
    const current = renderHook(() => useBookmarked(key, bookmark.messageId))
    act(() => toggleBookmark(bookmark))
    expect(current.result.current).toBe(true)
    expect(other).toHaveBeenCalledTimes(1)
  })

  it('keeps each session snapshot stable and only updates subscribers to the affected session', async () => {
    const { toggleBookmark, useBookmarks, useBookmarkList } = await load()
    const outsideRender = vi.fn(() => useBookmarks({ ...bookmark.ref }))
    const runRender = vi.fn(() => useBookmarks({ ...runBookmark.ref }))
    const outside = renderHook(outsideRender)
    const run = renderHook(runRender)
    const list = renderHook(useBookmarkList)
    const initialOutside = outside.result.current
    const initialRun = run.result.current

    act(() => toggleBookmark(bookmark))
    expect(outside.result.current).toEqual(new Set([bookmark.messageId]))
    expect(initialOutside.size).toBe(0)
    expect(run.result.current).toBe(initialRun)
    expect(runRender).toHaveBeenCalledTimes(1)
    expect(list.result.current).toEqual([bookmark])
    const savedOutside = outside.result.current
    outside.rerender()
    expect(outside.result.current).toBe(savedOutside)

    act(() => toggleBookmark(runBookmark))
    expect(run.result.current).toEqual(new Set([runBookmark.messageId]))
    expect(outside.result.current).toBe(savedOutside)
    expect(outsideRender).toHaveBeenCalledTimes(3)
    const savedRun = run.result.current

    act(() => toggleBookmark(bookmark))
    expect(outside.result.current).toBe(initialOutside)
    expect(run.result.current).toBe(savedRun)
    expect(list.result.current).toEqual([runBookmark])
  })

  it('keeps valid entries when stored data has invalid entries or duplicate message IDs', async () => {
    const newer = { ...bookmark, savedAt: bookmark.savedAt + 100, snippet: 'Updated excerpt.' }
    localStorage.setItem(store, JSON.stringify([null, bookmark, { ...bookmark, savedAt: 1e20 }, newer, runBookmark]))
    const { useBookmarkList } = await load()
    const list = renderHook(useBookmarkList)
    expect(list.result.current).toEqual([newer, runBookmark])
  })
})
