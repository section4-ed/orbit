import { createContext, useCallback, useContext, useEffect, useMemo, useSyncExternalStore } from 'react'
import { sessionFromKey, sessionKey, type SavedReplyDraft } from '../../shared/thread'
import type { OrbitBridge, SessionHit } from '../../shared/types'
import { namedDraftSession, observeDrafts, type Draft, type Drafts } from './drafts'

export interface DraftEntry {
  key: string
  session?: SessionHit
  text: string
  attachments: number
  editedAt?: number
}

type Listener = () => void
type SavedEntry = SavedReplyDraft & { editedAt?: number }
type DraftBridge = Pick<OrbitBridge, 'listReplyDrafts' | 'onReplyDraftChanged'>

export class DraftDiscovery {
  private saved = new Map<string, SavedEntry>()
  private entries = new Map<string, DraftEntry>()
  private listeners = new Set<Listener>()
  private keyed = new Map<string, Set<Listener>>()
  private revision = 0
  private loaded = false

  constructor(private drafts: Drafts) {}

  has = (key: string) => this.entries.has(key)
  version = () => this.revision
  list = () => [...this.entries.values()]
  subscribe = (listener: Listener) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  subscribeKey(key: string, listener: Listener) {
    const listeners = this.keyed.get(key) ?? new Set()
    listeners.add(listener)
    this.keyed.set(key, listeners)
    return () => {
      listeners.delete(listener)
      if (!listeners.size) this.keyed.delete(key)
    }
  }

  private update(key: string, draft: Draft | undefined, publish = true) {
    const saved = this.saved.get(key)
    const previous = this.entries.get(key)
    const sync = draft?.textSync
    const local = draft && (sync?.localText && this.loaded ? sync.localText() : draft.historyOriginal ?? draft.text)
    const text = local ?? saved?.text ?? ''
    const attachments = draft?.files.length ?? 0
    const session = this.sessionFor(key, draft)
    const textEditedAt = local === undefined ? saved?.editedAt : draft?.editedAt
    const editedAt = Math.max(textEditedAt ?? 0, draft?.attachmentsEditedAt ?? 0) || undefined
    const present = !!text.trim() || attachments > 0
    if (present) {
      if (previous?.text === text && previous.attachments === attachments && previous.session === session &&
          previous.editedAt === editedAt) return false
      this.entries.set(key, { key, text, attachments, session, editedAt })
    } else if (!this.entries.delete(key)) return false
    // Badges care about presence. Editing an already visible draft refreshes only lists.
    if (!!previous !== present) {
      for (const listener of this.keyed.get(key) ?? []) listener()
    }
    if (publish) this.publish()
    return true
  }

  private sessionFor(key: string, draft: Draft | undefined) {
    const named = draft && namedDraftSession(draft)
    return named && sessionKey({ type: named.kind, id: named.id }) === key ? named : this.saved.get(key)?.session
  }

  private publish() {
    this.revision++
    for (const listener of this.listeners) listener()
  }

  connect(bridge: DraftBridge) {
    for (const key of new Set([...this.entries.keys(), ...this.drafts.keys()])) this.update(key, this.drafts.get(key))
    const read = bridge.listReplyDrafts
    if (!read || !bridge.onReplyDraftChanged) return observeDrafts(this.drafts, (key, draft) => this.update(key, draft))
    const pending = new Map<string, string>()
    let stopped = false
    let resume: (() => void) | undefined
    let busy = false
    let queued = false
    // A completed read can return alongside newer hidden changes. Publish the list once after both.
    let changed = false
    const flush = () => {
      if (!changed || document.hidden) return
      changed = false
      this.publish()
    }

    const reuse = (key: string, revision: string, draft: Draft | undefined) => {
      const reply = draft?.textSync?.saveEcho?.(key, revision)
      if (reply === 'saving') return 'wait'
      if (!reply) return 'read'
      if (reply.text.trim()) {
        const session = this.sessionFor(key, draft)
        if (!session) return 'read'
        this.saved.set(key, { ...reply, session })
      } else this.saved.delete(key)
      pending.delete(key)
      return 'reused'
    }

    const pump = () => {
      if (stopped || busy || queued || (this.loaded && !pending.size) || document.hidden) return
      queued = true
      queueMicrotask(() => {
        queued = false
        if (stopped || document.hidden) return
        const first = !this.loaded
        const requests = new Map<string, string>()
        for (const [key, revision] of pending) {
          const draft = this.drafts.get(key)
          const result = first ? 'read' : reuse(key, revision, draft)
          if (result === 'reused') changed = this.update(key, draft, false) || changed
          if (result === 'read') {
            requests.set(key, revision)
            pending.delete(key)
          }
        }
        if (!first && !requests.size) return flush()
        busy = true
        const ids = [...requests.keys()].map(key => key.slice('run:'.length))
        const apply = (rows: SavedReplyDraft[]) => {
          if (stopped) return
          if (document.hidden) {
            resume = () => apply(rows)
            return
          }
          const next = new Map(rows.map(row => [sessionKey({ type: row.session.kind, id: row.session.id }), row]))
          const affected = first ? new Set([...this.drafts.keys(), ...this.saved.keys(), ...next.keys()]) : requests.keys()
          this.loaded = true
          for (const key of affected) {
            // A newer event arrived during this read. Its own pass will see the latest revision.
            if (pending.has(key)) continue
            const row = next.get(key)
            const draft = this.drafts.get(key)
            if (row) {
              const receipt = draft?.textSync?.saveEcho?.(key, row.revision)
              const previous = this.saved.get(key)
              const editedAt = receipt && receipt !== 'saving' ? receipt.editedAt :
                previous?.revision === row.revision ? previous.editedAt : undefined
              this.saved.set(key, { ...row, editedAt })
            } else this.saved.delete(key)
            changed = this.update(key, draft, false) || changed
          }
          if (!pending.size) flush()
          busy = false
          pump()
        }
        void read(first ? undefined : ids).then(apply, () => {
          if (stopped) return
          busy = false
          flush()
          // Preserve affected keys. A newer revision is eligible to try now.
          const newer = pending.size > 0
          for (const [key, revision] of requests) if (!pending.has(key)) pending.set(key, revision)
          if (newer) pump()
        })
      })
    }
    const stopLocal = observeDrafts(this.drafts, (key, draft) => {
      const revision = pending.get(key)
      if (revision && this.loaded && !busy) reuse(key, revision, draft)
      this.update(key, draft)
      if (revision) pump()
    })
    const stopSaved = bridge.onReplyDraftChanged((key, revision) => {
      if (sessionFromKey(key)?.type !== 'run' || this.saved.get(key)?.revision === revision) return
      pending.set(key, revision)
      pump()
    })
    const onVisibility = () => {
      if (document.hidden) return
      const refresh = resume ?? pump
      resume = undefined
      refresh()
    }
    document.addEventListener('visibilitychange', onVisibility)
    pump()
    return () => {
      stopped = true
      stopSaved()
      stopLocal()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }
}

export const DraftDiscoveryContext = createContext<DraftDiscovery | null>(null)

export function useReplyDraftDiscovery(drafts: Drafts, bridge: DraftBridge) {
  const discovery = useMemo(() => new DraftDiscovery(drafts), [drafts, bridge])
  useEffect(() => discovery.connect(bridge), [bridge, discovery])
  return discovery
}

const noSubscription = () => () => {}
const absent = () => false
const emptyVersion = () => 0
const emptyEntries: DraftEntry[] = []

export function useHasDraft(key: string) {
  const discovery = useContext(DraftDiscoveryContext)
  const subscribe = useCallback((listener: Listener) => discovery?.subscribeKey(key, listener) ?? noSubscription(), [discovery, key])
  return useSyncExternalStore(subscribe, discovery ? () => discovery.has(key) : absent)
}

export function useDraftEntries(enabled = true) {
  const discovery = useContext(DraftDiscoveryContext)
  const current = enabled ? discovery : null
  const version = useSyncExternalStore(current?.subscribe ?? noSubscription, current?.version ?? emptyVersion)
  return useMemo(() => current?.list() ?? emptyEntries, [current, version])
}
