import { useCallback, useState, useSyncExternalStore } from 'react'
import type { SetStateAction } from 'react'
import type { DelegationStrategy } from '../../shared/delegation'
import { sessionFromKey, type ReplyDraft } from '../../shared/thread'
import type { SessionHit } from '../../shared/types'
import type { Attachment } from '../../shared/attachments'

/**
 * A file attached to the message being written: what is sent (any file but an inline image with its file name), with
 * an id for its tile and its remove button.
 */
export type PendingAttachment = Attachment & { id: number }

/**
 * What a draft holds: the message's text, its attached files, the extra folders a new session's box has picked, the
 * files still being read (count and bytes), why the last file was left out (if one was), and whether a send of it is
 * going out.
 */
interface DraftState {
  text: string
  localOnlyText?: boolean
  /** The typed text held aside while the editor shows a recalled prompt. */
  historyOriginal?: string
  files: PendingAttachment[]
  /** A start box's extra folders; null until it picks any (a child's box then shows its top session's). */
  extraFolders: string[] | null
  /** Local to a pending Home command, including across navigation. */
  commandFolder?: string
  delegation: DelegationStrategy | undefined
  reading: { count: number; bytes: number }
  problem: string | null
  sending: boolean
  /** Keep a send finishing on a previous mount from proposing a second reply to the same answer. */
  dismissedSuggestion?: string
}

/**
 * A composer's unsent message, held by what outlives the view the box sits in (Home's, by the shell), so a box that
 * mounts again finds it. Every change is written here at once and published: a read or a send that finishes after its
 * box has gone (a started session opens its thread first) still lands, and a box mounted again meanwhile shows it.
 */
export interface Draft extends DraftState {
  /** Release a staged reservation only on an explicit editor clear before any send attempt. */
  onDiscard?: () => void
  onSubmit?: () => void
  textSync?: {
    changed(previous: Pick<DraftState, 'text' | 'localOnlyText' | 'historyOriginal'>, reason: DraftTextChange): void
    hasPending(): boolean
    localText?(): string | undefined
    saveEcho?(key: string, revision: string): DraftSaveEcho | 'saving' | undefined
  }
  editedAt?: number
  attachmentsEditedAt?: number
  listeners: Set<() => void>
  revision: number
  textRevision: number
}

export interface DraftSaveEcho extends ReplyDraft { editedAt?: number }

export type DraftTextChange = 'edit' | 'local' | 'accepted' | 'saved' | 'history'

export const newDraft = (): Draft => ({
  text: '',
  files: [],
  extraFolders: null,
  delegation: undefined,
  reading: { count: 0, bytes: 0 },
  problem: null,
  sending: false,
  listeners: new Set(),
  revision: 0,
  textRevision: 0,
})

// A spoken reply can be sent while an unrelated text draft stays in the box.
export function beginDraftSubmission(draft: Draft): boolean {
  if (!draft.onDiscard && !draft.onSubmit) return true
  try {
    draft.onSubmit?.()
    draft.onSubmit = undefined
    draft.onDiscard = undefined
    return true
  } catch {
    updateDraft(draft, { problem: 'Could not verify the staged review. Check the original in Plan.' })
    return false
  }
}

/** Writes `change` to the draft and tells every box showing it. */
export function updateDraft(draft: Draft, change: Partial<DraftState>, reason: DraftTextChange = 'edit') {
  const textChanged = change.text !== undefined && change.text !== draft.text
  const previous = textChanged && draft.textSync
    ? { text: draft.text, localOnlyText: draft.localOnlyText, historyOriginal: draft.historyOriginal }
    : null
  const filesChanged = change.files !== undefined && change.files !== draft.files
  if (textChanged && (reason === 'edit' || reason === 'local') && change.text !== (draft.historyOriginal ?? draft.text)) {
    draft.editedAt = Date.now()
  }
  if (filesChanged) draft.attachmentsEditedAt = Date.now()
  if (textChanged) draft.textRevision++
  if (textChanged || filesChanged ||
    (change.extraFolders !== undefined && change.extraFolders !== draft.extraFolders) ||
    ('delegation' in change && change.delegation !== draft.delegation) ||
    (change.reading !== undefined && change.reading.count !== draft.reading.count)) draft.revision++
  if (textChanged) {
    const original = draft.historyOriginal ?? draft.text
    draft.historyOriginal = reason === 'history' && change.text !== original ? original : undefined
    if (!change.text && reason !== 'history') {
      draft.onDiscard = undefined
      draft.onSubmit = undefined
      draft.localOnlyText = undefined
    }
  }
  Object.assign(draft, change)
  if (previous) draft.textSync?.changed(previous, reason)
  if (textChanged || change.files !== undefined || 'localOnlyText' in change) notifyDraftDiscovery(draft)
  for (const listener of draft.listeners) listener()
}

/** The draft a composer writes to: the one it is given, else its own, which goes with the box. */
export function useDraftHolder(draft: Draft | undefined): Draft {
  const [own] = useState(newDraft)
  return draft ?? own
}

/** The draft's current value of `key`, re-rendering when an update changes it. */
export function useDraftValue<K extends keyof DraftState>(draft: Draft, key: K): DraftState[K] {
  return useDraftSnapshot(draft, () => draft[key])
}

/** Subscribe to just the part of the draft a control displays. */
export function useDraftSnapshot<T>(draft: Draft, snapshot: () => T): T {
  const subscribe = useCallback(
    (listener: () => void) => {
      draft.listeners.add(listener)
      return () => void draft.listeners.delete(listener)
    },
    [draft],
  )
  return useSyncExternalStore(subscribe, snapshot)
}

/** The box's text, kept in its draft. */
export function useDraft(draft: Draft): [string, (next: SetStateAction<string>, reason?: DraftTextChange) => void] {
  const text = useDraftValue(draft, 'text')
  const setText = useCallback(
    (next: SetStateAction<string>, reason?: DraftTextChange) => {
      const value = typeof next === 'function' ? next(draft.text) : next
      const discard = !value && draft.text && reason !== 'history' ? draft.onDiscard : undefined
      updateDraft(draft, { text: value }, reason)
      discard?.()
    },
    [draft],
  )
  return [text, setText]
}

/**
 * Drafts for boxes that come and go one key at a time (a thread's reply box, per session), held by what outlives them,
 * in memory only.
 */
export type Drafts = Map<string, Draft>

type DraftListener = (key: string, draft: Draft | undefined) => void
const discoveryListeners = new WeakMap<Drafts, Set<DraftListener>>()
const draftLocations = new WeakMap<Draft, { drafts: Drafts; key: string }>()
const draftSessions = new WeakMap<Draft, SessionHit>()

export function observeDrafts(drafts: Drafts, listener: DraftListener) {
  const listeners = discoveryListeners.get(drafts) ?? new Set()
  listeners.add(listener)
  discoveryListeners.set(drafts, listeners)
  return () => { listeners.delete(listener) }
}

export function notifyDraftDiscovery(draft: Draft) {
  const location = draftLocations.get(draft)
  if (location && location.drafts.get(location.key) === draft) {
    for (const listener of discoveryListeners.get(location.drafts) ?? []) listener(location.key, draft)
  }
}

/** Names a draft even when its session was opened from outside the board's age window. */
export function nameDraft(draft: Draft, session: SessionHit) {
  draftSessions.set(draft, session)
  notifyDraftDiscovery(draft)
}

export const namedDraftSession = (draft: Draft) => draftSessions.get(draft)

/** A Drafts that lasts as long as the component holding it. */
export const useDrafts = (): Drafts => useState<Drafts>(() => new Map())[0]

/**
 * Holds nothing: no text, no files, no pick of extra folders (none is a pick too: a child's box that took out its top
 * session's), no note on a file left out, nothing being read or sent.
 */
const empty = (d: Draft) =>
  !d.text && d.files.length === 0 && d.extraFolders === null && !d.delegation && !d.problem && d.reading.count === 0 && !d.sending

/** Nothing to keep: empty, and no box showing it. */
const spent = (d: Draft) => empty(d) && d.listeners.size === 0 && !d.textSync?.hasPending()

/**
 * The `key` box's draft in `drafts`, made on first use. Each call first drops every other draft that is spent, so the
 * entries are the drafts a box shows and those left with something unsent (or still being read or sent), until Orbit
 * quits; one whose session is closed meanwhile goes then.
 */
export function draftFor(drafts: Drafts, key: string): Draft {
  for (const [k, d] of drafts) {
    if (k === key || !spent(d)) continue
    drafts.delete(k)
    for (const listener of discoveryListeners.get(drafts) ?? []) listener(k, undefined)
  }
  let draft = drafts.get(key)
  if (!draft) drafts.set(key, (draft = newDraft()))
  draftLocations.set(draft, { drafts, key })
  return draft
}

/**
 * Moves the `from` box's draft to `to` (a session that goes on under a new key), as it stands: typed, read or sending.
 * One `to` already holds is never replaced; the moved one then stays where it was.
 */
export function moveDraft(drafts: Drafts, from: string, to: string) {
  const draft = drafts.get(from)
  const there = drafts.get(to)
  if (from === to || !draft || (there && (!empty(there) || there.textSync?.hasPending()))) return
  drafts.set(to, draft)
  drafts.delete(from)
  draftLocations.set(draft, { drafts, key: to })
  const session = draftSessions.get(draft)
  const destination = sessionFromKey(to)
  if (session && destination) draftSessions.set(draft, { ...session, id: destination.id, kind: destination.type })
  for (const listener of discoveryListeners.get(drafts) ?? []) {
    listener(from, undefined)
    listener(to, draft)
  }
}
