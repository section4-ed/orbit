import { useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from 'react'
import { REPLY_DRAFT_LIMIT, sessionKey, validReplyText, type ReplyDraft, type SessionRef } from '../../shared/thread'
import type { OrbitBridge } from '../../shared/types'
import { useCovered } from '../state/covered'
import { notifyDraftDiscovery, updateDraft, type Draft, type DraftSaveEcho, type DraftTextChange } from './drafts'

type ReplyDraftBridge = Required<Pick<OrbitBridge, 'readReplyDraft' | 'saveReplyDraft' | 'onReplyDraftChanged'>>

const PAUSE = 1_000
const MAX_WAIT = 5_000

type TextState = Pick<Draft, 'text' | 'localOnlyText' | 'historyOriginal'>
const typedText = (draft: TextState) => draft.historyOriginal ?? draft.text
const syncable = (draft: TextState) => !draft.localOnlyText && validReplyText(typedText(draft))

export interface ReplySubmission { revision: string; retired(revision: string): void }
interface Edit { text: string; editedAt?: number; since: number; due: number; flush: boolean }
type Status = 'checking' | 'owner-error' | 'conflict' | 'error' | 'too-long' | null

/** One session's single writer. Its draft outlives the mounted composer and any IPC it started. */
class ReplyDraftSync implements NonNullable<Draft['textSync']> {
  private saved: ReplyDraft | null = null
  private edit: Edit | null = null
  private conflict = false
  private error = false
  private readingNeeded = true
  private busy: Promise<void> | null = null
  private preparing = false
  private savingNotices: Set<string> | null = null
  private acknowledgedSave?: DraftSaveEcho
  private ownEchoes = new Set<string>()
  private owner?: string | null
  private checkingOwner = false
  private watching = false
  private covered = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private listeners = new Set<() => void>()

  constructor(private draft: Draft, private ref: SessionRef, private bridge: ReplyDraftBridge) {}

  private visible = () => this.watching && !this.covered && !document.hidden
  hasPending = () => !!this.edit || this.conflict

  // Settled synced text belongs to the saved index. A composer can remain unmounted
  // across a phone edit and still hold its previous copy.
  localText = () => this.edit || this.conflict || !syncable(this.draft) ||
    (this.saved && this.ownEchoes.has(this.saved.revision)) ? typedText(this.draft) : undefined

  saveEcho = (key: string, revision: string) => {
    if (key !== sessionKey(this.ref) || this.checkingOwner) return
    if (this.acknowledgedSave?.revision === revision) return this.acknowledgedSave
    if (this.savingNotices) return 'saving' as const
  }

  matches(runId: string, bridge: OrbitBridge) {
    return this.ref.id === runId && this.bridge === bridge
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  status = (): Status => {
    if (this.checkingOwner) return this.error ? 'owner-error' : 'checking'
    if (this.draft.historyOriginal !== undefined) return null
    if (!this.draft.localOnlyText && this.draft.text.length > REPLY_DRAFT_LIMIT) return 'too-long'
    if (!syncable(this.draft)) return null
    if (this.conflict) return 'conflict'
    return this.error ? 'error' : null
  }

  private notify() {
    notifyDraftDiscovery(this.draft)
    for (const listener of this.listeners) listener()
  }

  setCovered(covered: boolean) {
    if (this.covered === covered) return
    this.covered = covered
    if (covered) this.flush()
    else this.pump()
  }

  follow(owner?: string | null) {
    // The first native ID belongs to the same run. A replacement retires
    // its saved text in SQLite without a draft write from either client.
    const previous = this.owner
    this.owner = owner
    if (previous != null && previous !== owner) {
      this.checkingOwner = true
      this.acknowledgedSave = undefined
      this.error = false
      this.notify()
      this.readingNeeded = true
      this.pump()
    }
  }

  watch() {
    this.watching = true
    this.readingNeeded = true
    this.error = false
    const key = sessionKey(this.ref)
    const stop = this.bridge.onReplyDraftChanged((changed, revision) => {
      if (changed !== key || this.ownEchoes.delete(revision) || this.saved?.revision === revision) return
      if (this.savingNotices) {
        this.savingNotices.add(revision)
        return
      }
      this.readingNeeded = true
      this.pump()
    })
    const visibility = () => this.visible() ? this.pump() : this.flush()
    let sending = this.draft.sending
    const onDraft = () => {
      if (sending === this.draft.sending) return
      sending = this.draft.sending
      if (!sending) this.pump()
    }
    this.draft.listeners.add(onDraft)
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('pagehide', this.flush)
    // Wait for the mount to settle so StrictMode's setup/cleanup/setup shares its first read.
    queueMicrotask(() => {
      if (!this.watching) return
      if (this.draft.textSync !== this) {
        this.draft.textSync = this
        if (this.draft.text) this.changed({ text: '' }, 'edit')
      }
      this.pump()
    })
    return () => {
      this.watching = false
      stop()
      this.ownEchoes.clear()
      this.draft.listeners.delete(onDraft)
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('pagehide', this.flush)
      this.flush()
    }
  }

  changed(previous: TextState, reason: DraftTextChange) {
    if (reason === 'saved') return
    if (reason !== 'history') {
      const text = typedText(this.draft)
      const deletingLongEdit = reason === 'edit' && !previous.localOnlyText && typedText(previous).length > REPLY_DRAFT_LIMIT
      if (!this.savingNotices && text === this.saved?.text && syncable(this.draft)) {
        this.edit = null
        this.conflict = false
      } else if (!syncable(this.draft) || reason === 'local' ||
        (reason === 'accepted' && (previous.historyOriginal !== undefined || previous.text !== this.saved?.text)) ||
        (!text && (!typedText(previous) || (!syncable(previous) && !deletingLongEdit)))) {
        this.edit = null
      } else {
        const now = Date.now()
        const since = this.edit?.since ?? now
        const flush = reason === 'accepted'
        this.edit = { text, editedAt: this.draft.editedAt, since, due: flush ? now : Math.min(now + PAUSE, since + MAX_WAIT), flush }
      }
      this.error = false
    }
    this.notify()
    this.pump()
  }

  async submit(text: string, send: (version?: ReplySubmission) => Promise<unknown>) {
    const typed = this.draft.text
    const editedAt = this.draft.editedAt
    if (!typed || this.draft.historyOriginal !== undefined || !syncable(this.draft) || typed.trim() !== text) return send()
    if (!this.edit && !this.savingNotices) return send(this.submittedVersion(typed))

    // Freeze the clicked text separately from the next edit. An older write
    // must settle first, but the next one cannot overtake the Send IPC.
    this.preparing = true
    try {
      if (this.busy) await this.busy
      if (this.saved && !this.conflict && !this.checkingOwner && this.saved.text !== typed && !this.error) {
        const now = Date.now()
        this.exchange({ text: typed, editedAt, since: now, due: now, flush: true }, this.saved)
        await this.busy
      }
      if (this.conflict || this.checkingOwner || (!this.error && this.saved?.text !== typed)) {
        throw new Error('Check the saved draft before sending.')
      }
      return send(this.submittedVersion(typed))
    } finally {
      // send() issues IPC synchronously. Keep saving subsequent edits while
      // the provider is accepting the submitted reply.
      this.preparing = false
      this.pump()
    }
  }

  private submittedVersion(typed: string) {
    const saved = this.saved
    if (!saved || saved.text !== typed) return
    return { revision: saved.revision, retired: (revision: string) => {
      if (this.saved === saved) this.saved = { revision, text: '' }
    } }
  }

  keepMine = () => {
    this.conflict = false
    // With attachments, even an unchanged editor can be in conflict. The
    // choice authorizes replacing the saved text, never clearing it on Send.
    if (!this.edit && this.draft.text && this.draft.text !== this.saved?.text) this.changed({ text: '' }, 'edit')
    this.retry()
  }

  loadSaved = () => {
    if (!this.saved) return
    this.edit = null
    this.conflict = false
    this.error = false
    updateDraft(this.draft, { text: this.saved.text }, 'saved')
    this.notify()
    this.pump()
  }

  retry = () => {
    this.error = false
    this.notify()
    this.flush()
  }

  private flush = () => {
    if (this.edit) {
      this.edit.due = Date.now()
      this.edit.flush = true
    }
    this.pump()
  }

  private pump() {
    clearTimeout(this.timer)
    this.timer = undefined
    if (this.preparing || this.busy || this.error || (!this.checkingOwner && !syncable(this.draft))) return
    const edit = !this.checkingOwner && !this.conflict && (this.visible() || this.edit?.flush) ? this.edit : null
    if (this.saved && edit && edit.due <= Date.now()) {
      this.exchange(edit, this.saved)
    } else if (this.visible() && this.readingNeeded && !this.draft.sending && (this.checkingOwner || this.draft.historyOriginal === undefined)) {
      // Keep the editor stable through a send or while it displays a recalled prompt.
      this.exchange(null, null)
    } else if (this.saved && edit) {
      this.timer = setTimeout(() => this.pump(), Math.max(0, edit.due - Date.now()))
    }
  }

  private exchange(write: Edit | null, expected: ReplyDraft | null) {
    this.busy = this.transfer(write, expected).finally(() => {
      this.busy = null
      this.notify()
      this.pump()
    })
  }

  private async transfer(write: Edit | null, expected: ReplyDraft | null) {
    const notices = write ? new Set<string>() : null
    this.savingNotices = notices
    if (write) write.since = Date.now()
    else this.readingNeeded = false
    try {
      const snapshot = write && expected
        ? await this.bridge.saveReplyDraft(this.ref, expected.revision, write.text, this.owner ?? undefined)
        : await this.bridge.readReplyDraft(this.ref, this.owner ?? undefined)
      if (write && expected && notices) {
        const seen = notices.delete(snapshot.revision)
        if (snapshot.text === write.text && snapshot.revision !== expected.revision) {
          if (!this.checkingOwner) {
            const editedAt = this.edit?.text === snapshot.text ? this.edit.editedAt : write.editedAt
            this.acknowledgedSave = { ...snapshot, editedAt }
          }
          if (!seen && this.watching) this.ownEchoes.add(snapshot.revision)
        }
        this.receiveWrite(write, snapshot)
      } else this.receiveRead(snapshot)
    } catch {
      this.error = !(this.checkingOwner && this.readingNeeded)
      if (!write) this.readingNeeded = true
    } finally {
      this.readingNeeded ||= !!notices?.size
      this.savingNotices = null
    }
  }

  private receiveWrite(write: Edit, snapshot: ReplyDraft) {
    if (snapshot.text !== write.text) {
      if (this.edit && this.edit.text !== snapshot.text) this.conflict = true
      else if (!this.edit) {
        this.readingNeeded = true
        return
      }
    }
    // An acknowledgement advances the CAS base even when a later edit is waiting.
    this.saved = snapshot
    if (this.edit?.text === snapshot.text) this.edit = null
  }

  private receiveRead(snapshot: ReplyDraft) {
    if (this.checkingOwner && this.readingNeeded) return
    if (!syncable(this.draft) || this.draft.historyOriginal !== undefined) {
      // A command, recalled prompt or over-limit edit stays local. Reconcile the
      // underlying draft once the editor returns to ordinary reply text.
      this.checkingOwner = false
      this.readingNeeded = true
      return
    }
    if (this.edit) {
      if (this.edit.text === snapshot.text) {
        this.edit = null
        this.conflict = false
      } else if (this.checkingOwner || (this.saved ? this.saved.revision !== snapshot.revision : !!snapshot.text)) {
        this.conflict = true
      }
    } else {
      if (!this.visible() || this.draft.sending || this.draft.historyOriginal !== undefined) {
        this.readingNeeded = true
        return
      }
      const hasAttachments = this.draft.files.length > 0 || this.draft.reading.count > 0
      if (snapshot.text !== this.draft.text && (hasAttachments || this.conflict)) this.conflict = true
      else {
        if (this.saved?.revision !== snapshot.revision) updateDraft(this.draft, { text: snapshot.text }, 'saved')
        this.conflict = false
      }
    }
    this.saved = snapshot
    this.checkingOwner = false
  }
}

const noSubscription = () => () => {}
const noStatus = () => null

export function useReplyDraftSync(draft: Draft, ref: SessionRef | undefined, bridge: OrbitBridge | undefined, owner?: string | null) {
  const covered = useCovered()
  const runId = ref?.type === 'run' ? ref.id : undefined
  const sync = useMemo(() => {
    if (runId === undefined || !bridge?.readReplyDraft || !bridge.saveReplyDraft || !bridge.onReplyDraftChanged) return null
    return draft.textSync instanceof ReplyDraftSync && draft.textSync.matches(runId, bridge)
      ? draft.textSync
      : new ReplyDraftSync(draft, { type: 'run', id: runId }, bridge as ReplyDraftBridge)
  }, [bridge, draft, runId])
  useEffect(() => sync?.setCovered(covered), [covered, sync])
  useLayoutEffect(() => sync?.follow(owner), [sync, owner])
  useEffect(() => sync?.watch(), [sync])
  const status = useSyncExternalStore(sync?.subscribe ?? noSubscription, sync?.status ?? noStatus)
  return { sync, status }
}
