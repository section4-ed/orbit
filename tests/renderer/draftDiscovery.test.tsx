import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, it, onTestFinished, vi } from 'vitest'
import { Board } from '../../src/renderer/board/Board'
import { DraftDiscovery, DraftDiscoveryContext, useHasDraft } from '../../src/renderer/composer/draftDiscovery'
import { DraftsList } from '../../src/renderer/composer/DraftsList'
import { draftFor, moveDraft, nameDraft, updateDraft, type Drafts } from '../../src/renderer/composer/drafts'
import { useReplyDraftSync } from '../../src/renderer/composer/replyDraftSync'
import { createFixtureBridge } from '../../src/renderer/fixtures/orbit.fixture'
import { SearchBar } from '../../src/renderer/search/Search'
import { sessionFamilies, sessionHit } from '../../src/shared/outside'
import type { ReplyDraft, SavedReplyDraft, SessionRef } from '../../src/shared/thread'
import { deferred } from '../deferred'
import { outsideRow } from './helpers'

const now = Date.parse('2026-12-01T10:20:00.000Z')
const activity = new Date(now - 60_000).toISOString()
const rowA = outsideRow({ id: 'a', kind: 'run', title: 'Vendor brief', folder: '~/work', lastActivityAt: activity })
const rowB = outsideRow({ id: 'b', kind: 'run', title: 'Review notes', folder: '~/other', lastActivityAt: activity })
const noResults = { sessions: [], tasks: [], sites: [], agents: [] }

function setup() {
  const drafts: Drafts = new Map()
  const catalog = new DraftDiscovery(drafts)
  const saved = new Map<string, SavedReplyDraft>()
  const listReplyDrafts = vi.fn(async (ids?: string[]) =>
    [...saved.values()].filter(row => ids === undefined || ids.includes(row.session.id)))
  const listeners = new Set<(key: string, revision: string) => void>()
  const bridge = {
    listReplyDrafts,
    onReplyDraftChanged: (listener: (key: string, revision: string) => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  const stop = catalog.connect(bridge)
  onTestFinished(stop)
  const changed = (id: string, revision: string) => {
    for (const listener of listeners) listener(`run:${id}`, revision)
  }
  return { drafts, catalog, saved, listReplyDrafts, changed, bridge }
}

it('reads saved drafts once, refreshes named keys, and coalesces hidden work', async () => {
  const { drafts, catalog, saved, listReplyDrafts, changed } = setup()
  saved.set('b', { revision: 'r1', text: 'From a previous launch', session: sessionHit(rowB) })
  const onA = vi.fn()
  const onB = vi.fn()
  const stopA = catalog.subscribeKey('run:a', onA)
  const stopB = catalog.subscribeKey('run:b', onB)
  await waitFor(() => expect(catalog.has('run:b')).toBe(true))
  expect(listReplyDrafts.mock.calls).toEqual([[undefined]])
  expect(onB).toHaveBeenCalledTimes(1)
  expect(onA).not.toHaveBeenCalled()

  const a = draftFor(drafts, 'run:a')
  updateDraft(a, { text: 'First words' })
  updateDraft(a, { text: 'More words' })
  updateDraft(a, { problem: 'A transient composer problem' })
  expect(onA).toHaveBeenCalledTimes(1)
  expect(onB).toHaveBeenCalledTimes(1)
  expect(listReplyDrafts).toHaveBeenCalledTimes(1)

  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  onTestFinished(() => hidden.mockRestore())
  saved.delete('b')
  changed('b', 'r2')
  changed('b', 'r3')
  await Promise.resolve()
  expect(listReplyDrafts).toHaveBeenCalledTimes(1)
  expect(catalog.has('run:b')).toBe(true)
  hidden.mockReturnValue(false)
  document.dispatchEvent(new Event('visibilitychange'))
  await waitFor(() => expect(catalog.has('run:b')).toBe(false))
  expect(listReplyDrafts.mock.calls).toEqual([[undefined], [['b']]])
  expect(onA).toHaveBeenCalledTimes(1)
  expect(onB).toHaveBeenCalledTimes(2)
  stopA()
  stopB()
})

it.each([false, true])('publishes a deferred draft read once on return (another update: %s)', async another => {
  const { catalog, saved, listReplyDrafts, changed } = setup()
  saved.set('a', { revision: 'r1', text: 'Review later', session: sessionHit(rowA) })
  await waitFor(() => expect(catalog.has('run:a')).toBe(true))
  const update = vi.fn()
  onTestFinished(catalog.subscribe(update))
  const read = deferred<SavedReplyDraft[]>()
  listReplyDrafts.mockReturnValueOnce(read.promise)
  changed('a', 'r2')
  await Promise.resolve()
  expect(listReplyDrafts).toHaveBeenCalledTimes(2)
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  onTestFinished(() => hidden.mockRestore())
  read.resolve([])
  await read.promise
  expect(update).not.toHaveBeenCalled()
  expect(catalog.has('run:a')).toBe(true)
  if (another) {
    saved.set('b', { revision: 'b1', text: 'New draft', session: sessionHit(rowB) })
    changed('b', 'b1')
  }
  hidden.mockReturnValue(false)
  document.dispatchEvent(new Event('visibilitychange'))
  await waitFor(() => expect(catalog.has('run:b')).toBe(another))
  expect(update).toHaveBeenCalledOnce()
  expect(catalog.has('run:a')).toBe(false)
  expect(listReplyDrafts.mock.calls.map(([ids]) => ids)).toEqual(another ? [undefined, ['a'], ['b']] : [undefined, ['a']])
})

it('defers all pending draft lookups until the window becomes visible', async () => {
  const { drafts, changed, listReplyDrafts } = setup()
  await waitFor(() => expect(listReplyDrafts).toHaveBeenCalledOnce())
  const get = vi.spyOn(drafts, 'get')
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  onTestFinished(() => hidden.mockRestore())
  const ids = ['a', 'b', 'c']
  for (const id of ids) {
    changed(id, '1')
    await Promise.resolve()
  }
  expect(get).not.toHaveBeenCalled()
  hidden.mockReturnValue(false)
  document.dispatchEvent(new Event('visibilitychange'))
  await waitFor(() => expect(listReplyDrafts.mock.calls).toEqual([[undefined], [ids]]))
  expect(get).toHaveBeenCalledTimes(ids.length * 2)
})

it('indexes typed text while browsing history, follows a rekey, and keeps attachment-only drafts', async () => {
  const { drafts, catalog } = setup()
  const a = draftFor(drafts, 'run:a')
  nameDraft(a, sessionHit(rowA))
  updateDraft(a, { text: 'Unsent thought' })
  updateDraft(a, { text: 'Recalled history' }, 'history')
  expect(catalog.list()).toMatchObject([{ key: 'run:a', text: 'Unsent thought' }])
  moveDraft(drafts, 'run:a', 'run:new')
  expect(catalog.list()).toMatchObject([{ key: 'run:new', session: { id: 'new' }, text: 'Unsent thought' }])
  updateDraft(a, { text: '' })
  expect(catalog.list()).toEqual([])
  updateDraft(a, { files: [{ id: 1, name: 'synthetic.txt', mediaType: 'text/plain', data: '' }] })
  expect(catalog.list()).toMatchObject([{ key: 'run:new', text: '', attachments: 1 }])
  updateDraft(a, { files: [] })
  expect(catalog.list()).toEqual([])
})

it('uses the indexed version when an unmounted synced editor still holds a retired draft', async () => {
  const { drafts, catalog, saved, changed } = setup()
  const a = draftFor(drafts, 'run:a')
  a.textSync = { changed() {}, hasPending: () => false, localText: () => undefined }
  saved.set('a', { revision: 'r1', text: 'Previously saved', session: sessionHit(rowA) })
  updateDraft(a, { text: 'Previously saved' }, 'saved')
  await waitFor(() => expect(catalog.has('run:a')).toBe(true))
  saved.delete('a')
  changed('a', 'r2')
  await waitFor(() => expect(catalog.has('run:a')).toBe(false))
  expect(a.text).toBe('Previously saved')
})

it('marks only the owning card and never redraws an unrelated subscriber while typing', async () => {
  const { drafts, catalog } = setup()
  const renderA = vi.fn()
  const renderB = vi.fn()
  function Count({ id }: { id: string }) {
    const has = useHasDraft(`run:${id}`)
    const count = id === 'a' ? renderA : renderB
    count(has)
    return null
  }
  const open = vi.fn()
  render(
    <DraftDiscoveryContext.Provider value={catalog}>
      <Board now={now} families={sessionFamilies([rowA, rowB], now)} onViewSession={open} />
      <Count id="a" />
      <Count id="b" />
    </DraftDiscoveryContext.Provider>,
  )
  const a = draftFor(drafts, 'run:a')
  const card = screen.getByRole('button', { name: 'Open Vendor brief' }).closest('li')!
  const other = screen.getByRole('button', { name: 'Open Review notes' }).closest('li')!
  const beforeA = renderA.mock.calls.length
  const beforeB = renderB.mock.calls.length
  act(() => updateDraft(a, { text: 'Working copy' }))
  const shortcut = within(card).getByRole('button', { name: 'Open draft in Vendor brief' })
  fireEvent.click(shortcut)
  expect(open).toHaveBeenCalledWith(rowA)
  expect(within(other).queryByText('Draft')).not.toBeInTheDocument()
  act(() => updateDraft(a, { text: 'Edited working copy' }))
  expect(renderA).toHaveBeenCalledTimes(beforeA + 1)
  expect(renderB).toHaveBeenCalledTimes(beforeB)
  act(() => updateDraft(a, { text: '' }))
  expect(within(card).queryByText('Draft')).not.toBeInTheDocument()
  expect(renderA).toHaveBeenCalledTimes(beforeA + 2)
  expect(renderB).toHaveBeenCalledTimes(beforeB)
})

it('opens draft results in search and Pins without navigating to a transcript match', async () => {
  const { drafts, catalog, saved } = setup()
  const a = draftFor(drafts, 'run:a')
  nameDraft(a, sessionHit(rowA))
  updateDraft(a, { text: 'A distinctive unsent phrase' })
  saved.set('b', { revision: 'r1', text: 'A persisted off-board reply', session: sessionHit(rowB) })
  const search = vi.fn(async () => noResults)
  const open = vi.fn()
  render(
    <DraftDiscoveryContext.Provider value={catalog}>
      <SearchBar search={search} today="2026-12-01" onOpenSession={open} onLand={vi.fn()} />
      <DraftsList onOpen={open} />
    </DraftDiscoveryContext.Provider>,
  )
  const input = screen.getByRole('combobox', { name: 'Search' })
  act(() => input.focus())
  fireEvent.change(input, { target: { value: 'drafts: off-board' } })
  const stored = await screen.findByRole('option', { name: /Review notes/ })
  expect(stored).toHaveTextContent('A persisted off-board reply')
  expect(within(screen.getByRole('listbox')).queryByText('Vendor brief')).not.toBeInTheDocument()
  expect(search).not.toHaveBeenCalled()
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(open).toHaveBeenLastCalledWith(sessionHit(rowB), true)
  act(() => input.focus())
  fireEvent.change(input, { target: { value: 'drafts: u' } })
  expect(screen.getByRole('option', { name: /Vendor brief/ })).toHaveTextContent('A distinctive unsent phrase')
  fireEvent.change(input, { target: { value: 'distinctive unsent' } })
  expect(screen.getByRole('option', { name: /Vendor brief/ })).toHaveTextContent('A distinctive unsent phrase')
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(open).toHaveBeenLastCalledWith(sessionHit(rowA), true)
  fireEvent.click(within(screen.getByRole('list', { name: 'Drafts' })).getByRole('button', { name: 'Open draft in Review notes' }))
  expect(open.mock.calls).toEqual([[sessionHit(rowB), true], [sessionHit(rowA), true], [sessionHit(rowB)]])
})

it('resolves only new or renamed draft keys as text changes across searches', async () => {
  const { drafts, catalog, saved } = setup()
  const a = draftFor(drafts, 'run:a')
  nameDraft(a, sessionHit(rowA))
  updateDraft(a, { text: 'A local draft' })
  saved.set('b', { revision: 'r1', text: 'Another draft', session: sessionHit(rowB) })
  const resolve = vi.fn(() => undefined)
  render(
    <DraftDiscoveryContext.Provider value={catalog}>
      <SearchBar search={vi.fn(async () => noResults)} resolveDraftSession={resolve} today="2026-12-01"
        onOpenSession={vi.fn()} onLand={vi.fn()} />
    </DraftDiscoveryContext.Provider>,
  )
  const input = screen.getByRole('combobox', { name: 'Search' })
  act(() => input.focus())
  await screen.findByRole('option', { name: /Review notes/ })
  expect(resolve.mock.calls).toEqual([[{ type: 'run', id: 'a' }], [{ type: 'run', id: 'b' }]])
  fireEvent.change(input, { target: { value: 'drafts: local' } })
  act(() => updateDraft(a, { text: 'A local draft edited' }))
  expect(screen.getByRole('option', { name: /Vendor brief/ })).toHaveTextContent('A local draft edited')
  expect(resolve).toHaveBeenCalledTimes(2)
  act(() => nameDraft(a, { ...sessionHit(rowA), title: 'Renamed vendor brief' }))
  expect(screen.getByRole('option', { name: /Renamed vendor brief/ })).toBeInTheDocument()
  expect(resolve).toHaveBeenCalledTimes(3)
})

function syncedDraft() {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(now)
  onTestFinished(() => { vi.useRealTimers() })
  const setupState = setup()
  const { drafts, saved } = setupState
  const ref: SessionRef = { type: 'run', id: 'a' }
  const draft = draftFor(drafts, 'run:a')
  nameDraft(draft, sessionHit(rowA))
  const read = vi.fn(async (): Promise<ReplyDraft> => {
    const current = saved.get('a')
    return current ? { revision: current.revision, text: current.text } : { revision: 'empty', text: '' }
  })
  const save = vi.fn<(ref: SessionRef, revision: string, text: string) => Promise<ReplyDraft>>()
  const bridge = { ...createFixtureBridge(), ...setupState.bridge, readReplyDraft: read, saveReplyDraft: save }
  function Composer() {
    useReplyDraftSync(draft, ref, bridge)
    return null
  }
  return { ...setupState, draft, read, save, Composer }
}

it('reuses both early and late autosave echoes without a draft or metadata read', async () => {
  const { catalog, saved, changed, draft, read, save, listReplyDrafts, Composer } = syncedDraft()
  const resolve = vi.fn(() => undefined)
  const presence = vi.fn()
  onTestFinished(catalog.subscribeKey('run:a', presence))
  save.mockImplementation(async (_ref, base, text) => {
    const revision = base === 'empty' ? 'own-first' : 'own-second'
    saved.set('a', { revision, text, session: sessionHit(rowA) })
    if (revision === 'own-first') changed('a', revision)
    return { revision, text }
  })
  render(<DraftDiscoveryContext.Provider value={catalog}>
    <Composer />
    <DraftsList resolveSession={resolve} onOpen={vi.fn()} />
  </DraftDiscoveryContext.Provider>)
  await act(async () => {})
  act(() => updateDraft(draft, { text: 'First Mac autosave' }))
  await act(() => vi.advanceTimersByTimeAsync(1000))
  act(() => updateDraft(draft, { text: 'Second Mac autosave' }))
  await act(() => vi.advanceTimersByTimeAsync(1000))
  expect(catalog.list()).toMatchObject([{ key: 'run:a', text: 'Second Mac autosave', editedAt: now + 1000 }])
  await act(async () => changed('a', 'own-second'))
  expect(save.mock.calls.map(([, base]) => base)).toEqual(['empty', 'own-first'])
  expect(read).toHaveBeenCalledTimes(1)
  expect(listReplyDrafts.mock.calls).toEqual([[undefined]])
  expect(resolve).toHaveBeenCalledTimes(1)
  expect(presence).toHaveBeenCalledTimes(1)
})

it.each(['accepted', 'stale'] as const)('keeps the newer local edit when a hidden phone update races a Mac save (%s)', async kind => {
  const { catalog, saved, changed, draft, read, save, listReplyDrafts, Composer } = syncedDraft()
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  onTestFinished(() => hidden.mockRestore())
  const mac = deferred<ReplyDraft>()
  save.mockReturnValueOnce(mac.promise)
  render(<Composer />)
  await act(async () => {})
  act(() => updateDraft(draft, { text: 'First local edit' }))
  await act(() => vi.advanceTimersByTimeAsync(1000))
  expect(save).toHaveBeenCalledTimes(1)
  act(() => updateDraft(draft, { text: 'Newer unsent local edit' }))
  hidden.mockReturnValue(true)
  const phone = { revision: 'phone', text: 'From the phone' }
  saved.set('a', { ...phone, session: sessionHit(rowA) })
  await act(async () => {
    if (kind === 'accepted') changed('a', 'own-first')
    changed('a', phone.revision)
    mac.resolve(kind === 'accepted' ? { revision: 'own-first', text: 'First local edit' } : phone)
  })
  expect(listReplyDrafts.mock.calls).toEqual([[undefined]])
  expect(read).toHaveBeenCalledTimes(1)
  expect(catalog.list()).toMatchObject([{ key: 'run:a', text: 'Newer unsent local edit' }])
  hidden.mockReturnValue(false)
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(listReplyDrafts.mock.calls).toEqual([[undefined], [['a']]])
  expect(catalog.list()).toMatchObject([{ key: 'run:a', text: 'Newer unsent local edit' }])
  expect(save).toHaveBeenCalledTimes(1)
})

it('ranks local edits by when they changed and older saved replies by session activity', async () => {
  const { catalog, drafts, saved } = setup()
  const b = draftFor(drafts, 'run:b')
  nameDraft(b, { ...sessionHit(rowB), activityAt: new Date(now - 30_000).toISOString() })
  saved.set('old', { revision: 'old-r1', text: 'Old saved reply', session: { ...sessionHit(rowB), id: 'old', title: 'Old saved session' } })
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  onTestFinished(() => clock.mockRestore())
  updateDraft(b, { text: 'Draft B' })
  const a = draftFor(drafts, 'run:a')
  nameDraft(a, { ...sessionHit(rowA), activityAt: new Date(now - 90_000).toISOString() })
  clock.mockReturnValue(now + 1)
  updateDraft(a, { text: 'Draft A' })
  render(<DraftDiscoveryContext.Provider value={catalog}><DraftsList onOpen={vi.fn()} /></DraftDiscoveryContext.Provider>)
  await screen.findByRole('button', { name: 'Open draft in Old saved session' })
  const results = () => within(screen.getByRole('list', { name: 'Drafts' })).getAllByRole('button')
    .map(button => button.getAttribute('aria-label'))
  expect(results()).toEqual(['Open draft in Vendor brief', 'Open draft in Review notes', 'Open draft in Old saved session'])
  clock.mockReturnValue(now + 2)
  act(() => updateDraft(b, { text: 'Recalled history' }, 'history'))
  expect(results()[0]).toBe('Open draft in Vendor brief')
  act(() => updateDraft(b, { text: 'Latest edit to B' }))
  expect(results()[0]).toBe('Open draft in Review notes')
})
