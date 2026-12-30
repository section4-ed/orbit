import { createHash } from 'node:crypto'
import { runLink } from '../../shared/orbitLinks'
import type { OutsideRow } from '../../shared/types'
import { managedRequests, startProposals } from '../managedRequests'
import { stmt } from '../store/db'
import { MAX_NOTIFICATIONS } from '../store/sessionNotices'
import { safeNotificationTitle, validNotificationSubscription } from './apns'
import type { MobileState } from './explore'
import { attentionPush } from './push'
import { canShow, mobileDisplay, summaryCards } from './home'
import type { MobileDeps } from './run'

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const active = (state: MobileState) => state === 'working' || state === 'needsYou'
const reminderWindow = 60 * 60 * 1000
const subscriptionLease = 24 * 60 * 60 * 1000
const summaryLimit = 64 * 1024
type Entry = ReturnType<typeof summaryCards>[number]['entry']
type SummaryReply = { status: string; explore: string; session?: string; address?: string }

function reviews(deps: MobileDeps, runId: string) {
  const managed = managedRequests(deps.db).get(runId)
  return [
    ...(managed && managed.expiresAt > Date.now() ? [`managed:${managed.view.id}`] : []),
    ...startProposals(deps.db, runId).map(proposal => `start:${proposal.id}`),
  ]
}

// A provider start or a new send begins a turn. Taking the first end in
// that turn keeps duplicate end events from changing its identity or time.
function summaryEvent({ db }: MobileDeps, entry: Entry, state: MobileState, reviewIds: string[]) {
  const { id: runId, hasBlockers } = entry.run
  // Keep blocker IDs in the open set even when a question takes priority. Closing it must not re-alert.
  const blockers = hasBlockers ? stmt(db, 'SELECT id FROM session_blockers WHERE run_id = ? ORDER BY rowid').all(runId)
    .map(row => 'blocker:' + row.id) : []
  if (entry.waitingReason === 'blocker' && !reviewIds.length) return { identity: blockers, open: blockers }
  // A working snapshot establishes visibility only. It never generates an alert.
  if (state === 'working') return { identity: null }
  const turn = stmt(db, `SELECT coalesce((
      SELECT max(seq) FROM events WHERE run_id = ?1 AND type = 'message' AND seq > started
        AND json_extract(payload, '$.role') = 'user'
        AND json_extract(payload, '$.historical') IS NULL AND json_extract(payload, '$.steer') IS NULL
    ), started) AS seq FROM (
      SELECT coalesce(max(seq), 0) AS started FROM events WHERE run_id = ?1 AND type = 'turn.started'
    )`).get(runId)?.seq
  if (state === 'needsYou') {
    const open = stmt(db, `SELECT id, created_at FROM pending_requests WHERE run_id = ? AND state = 'open'
      ORDER BY created_at DESC, rowid DESC`).all(runId)
    return {
      identity: reviewIds.length ? [turn, open[0], reviewIds] : [turn, open[0]],
      open: open.map(row => JSON.stringify([turn, row.id, row.created_at]))
        .concat(reviewIds.map(id => JSON.stringify([turn, id])), blockers),
    }
  }

  const failure = state === 'failed' ? stmt(db, 'SELECT status, ended_at FROM runs WHERE id = ?').get(runId) : undefined
  if (failure?.status === 'interrupted') return { identity: [turn, 'interrupted'] }

  const end = stmt(db, `SELECT seq, coalesce(
      CAST(round(unixepoch(json_extract(payload, '$.completedAt'), 'subsec') * 1000) AS INTEGER),
      CASE WHEN json_extract(payload, '$.replayed') IS NULL THEN at END
    ) AS at FROM events WHERE run_id = ? AND type = ? AND seq > ? ORDER BY seq LIMIT 1`)
    .get(runId, state === 'idle' ? 'turn.completed' : 'run.failed', turn ?? 0)
  // A launch or delivery can fail directly in Orbit. Use its recorded failure
  // time only if there was no provider end. A replay with unknown time stays unknown.
  const at = end ? end.at : failure?.ended_at
  return { identity: [turn, end?.seq ?? failure?.ended_at], at: typeof at === 'number' ? at : undefined }
}

/** An undefined revision means the current grant does not include reminders. Advance it when the Bell changes. */
export function mobileAlerts(deps: MobileDeps, peer: string, display = mobileDisplay(deps),
  reminderRevision?: () => number | undefined) {
  const push = deps.sendPush && deps.displayBoard ? attentionPush(deps.db, deps.sendPush) : undefined
  // Keep links from older phones valid and give both endpoints the same keys.
  const link = (session: string) => digest([peer, session])
  type Item = { key: string; state: MobileState; event: string; at?: number; agent?: true; title?: string }
  type Label = { title: string; bytes: number }
  type Identity = { entry: Entry; item: Item; open?: Set<string>; label?: Label | null }
  type Attention = { state: MobileState; reviewIds: string[]; agent: boolean }
  let attention = new WeakMap<Entry, Attention>()
  let identities = new Map<string, Identity>()
  let revision = deps.controlRevision?.()

  function attentionFor({ entry, state: current }: ReturnType<typeof summaryCards>[number]) {
    const saved = attention.get(entry)
    if (saved) return saved
    const { row, run, startedByManagedAgent }: Entry & { row?: OutsideRow; startedByManagedAgent?: true } = entry
    const reviewIds = !row || row.managedReview ? reviews(deps, run.id) : []
    const state = reviewIds.length ? 'needsYou' : current
    const agent = state === 'needsYou' && !!(reviewIds.length || row?.startedByManagedAgent || startedByManagedAgent)
    const next = { state, reviewIds, agent }
    attention.set(entry, next)
    return next
  }

  function summarize(runs: ReturnType<typeof display>['runs']) {
    const cards = summaryCards(runs)
    const counts = { working: 0, needsYou: 0, completed: 0, failed: 0, agentAttention: 0 }
    const sessions = new Map<string, string>()
    const owners = new Map<string, typeof cards[number]>()
    type Card = typeof cards[number] & Attention
    const working: Card[] = []
    const settled: Card[] = []
    for (const card of cards) {
      const { session, entry } = card
      const detail = attentionFor(card)
      const { state, agent } = detail
      counts[state === 'idle' ? 'completed' : state]++
      if (agent) counts.agentAttention++
      sessions.set(entry.run.id, session)
      // Reminder links are canonical. Resolve the newest eligible owner in this same projection pass.
      const url = reminderRevision && runLink(entry.run)
      if (url) {
        const previous = owners.get(url)
        if (!previous || entry.run.startedAt > previous.entry.run.startedAt) owners.set(url, card)
      }
      const list = active(state) ? working : settled
      if (list.length < 200) list.push({ ...card, ...detail })
    }
    return { sessions, owners, counts, selected: working.concat(settled).slice(0, 200) }
  }

  type Sample = {
    runs: ReturnType<typeof display>['runs']
    sessions: Map<string, string>
    owners: ReturnType<typeof summarize>['owners']
    selected: Identity[]
    titled?: Item[]
    summary: ReturnType<typeof summarize>['counts'] & {
      items: Item[]; available: boolean; registeredDevice: boolean; registeredActivity: boolean; failedPush: boolean
    }
  }
  type ReminderRow = { reminder_id: string; link: string; created_at: number }
  type ReminderItem = { key: string; session: string; at: number }
  let sample: Sample | undefined
  let reminderRows: { revision: number; rows: ReminderRow[] } | undefined
  let reminderSample: { sample: Sample; rows: ReminderRow[]; expiresAt: number; items: ReminderItem[] } | undefined
  let phoneOffersCopilot = false
  let titleGrant: { subscription: string; expires: number } | undefined
  function identify({ entry, session, state, reviewIds, agent }: ReturnType<typeof summaryCards>[number] & Attention): Identity {
    const before = identities.get(session)
    if (before?.entry === entry) return before
    const key = before?.item.key ?? link(session)
    // The phone uses working items only to remember visible keys for later untimed failures.
    // Keep that history for idle side sessions without announcing completion or changing Live Activity counts.
    if (entry.parentRef && state === 'idle') state = 'working'
    const { identity, at, open } = summaryEvent(deps, entry, state, reviewIds)
    // Closing a subset of requests keeps the event the phone already saw.
    const observed = before?.open
    const event = observed && open?.length && open.every(id => observed.has(id))
      ? before.item.event : digest([key, session, state, identity])
    const item: Item = { key, state, event, at, ...(agent && { agent: true }) }
    return { entry, item, open: open && new Set(open) }
  }

  function labelFor(identity: Identity) {
    if (identity.label === undefined) {
      const { run } = identity.entry
      const { state } = identity.item
      const title = state === 'needsYou' || state === 'idle'
        ? safeNotificationTitle(run.sessionTitle) ?? safeNotificationTitle(run.generatedTitle) : undefined
      // Count the added comma and field in the outer JSON string, without braces or outer quotes.
      identity.label = title ? { title, bytes: Buffer.byteLength(JSON.stringify(JSON.stringify({ title }))) - 3 } : null
    }
    return identity.label
  }

  function snapshot() {
    const current = deps.controlRevision?.()
    if (current !== revision) {
      revision = current
      attention = new WeakMap()
      identities.clear()
      sample = undefined
      reminderRows = undefined
      reminderSample = undefined
    }
    const { runs } = display(false, phoneOffersCopilot && deps.extended?.() === true)
    if (sample?.runs === runs) return sample
    const { sessions, owners, counts, selected } = summarize(runs)
    const next = new Map<string, Identity>()
    const selectedIdentities: Identity[] = []
    const items = selected.map(card => {
      const identity = identify(card)
      next.set(card.session, identity)
      selectedIdentities.push(identity)
      return identity.item
    })
    identities = next
    const summary = {
      ...counts, items, available: false, registeredDevice: false, registeredActivity: false, failedPush: false,
    }
    return sample = { runs, sessions, owners, selected: selectedIdentities, summary }
  }

  function reminders(snapshot: Sample) {
    const current = reminderRevision?.()
    if (current === undefined) {
      reminderRows = undefined
      reminderSample = undefined
      return
    }
    const now = Date.now()
    if (reminderRows?.revision !== current) {
      // The Bell keeps at most MAX_NOTIFICATIONS. Read only typed deliveries, never titles or bodies.
      const rows = stmt(deps.db, `SELECT reminder_id, link, created_at FROM session_notices
        WHERE footer_only = 0 AND reminder_id IS NOT NULL AND created_at > ? ORDER BY created_at DESC, id DESC LIMIT ?`)
        .all(now - reminderWindow, MAX_NOTIFICATIONS) as unknown as ReminderRow[]
      reminderRows = { revision: current, rows }
    }
    const { rows } = reminderRows
    if (reminderSample?.sample === snapshot && reminderSample.rows === rows && now < reminderSample.expiresAt) {
      return reminderSample.items
    }
    let expiresAt = Infinity
    const items: ReminderItem[] = []
    for (const row of rows) {
      if (row.created_at + reminderWindow <= now) continue
      if (row.created_at > now) {
        expiresAt = Math.min(expiresAt, row.created_at)
        continue
      }
      expiresAt = Math.min(expiresAt, row.created_at + reminderWindow)
      const session = snapshot.owners.get(row.link)?.session
      if (!session) continue
      items.push({ key: digest([peer, 'reminder', row.reminder_id]), session: link(session), at: row.created_at })
    }
    reminderSample = { sample: snapshot, rows, expiresAt, items }
    return items
  }

  function response(snapshot: Sample, titles: boolean, viewing?: string, session?: string, address?: string): SummaryReply {
    const due = reminders(snapshot)
    const items = titles ? snapshot.titled ??= snapshot.selected.map(identity => {
      const label = labelFor(identity)
      return label ? { ...identity.item, title: label.title } : identity.item
    }) : snapshot.summary.items
    const delivery = push && { available: true, ...push.sample(items) }
    const delivered = delivery?.items ?? items
    const encode = (items: Item[]) =>
      JSON.stringify({ ...snapshot.summary, ...delivery, items, ...(due && { reminders: due }), viewing })
    const reply = { status: 'ok', ...(session && { session }), ...(address && { address }), explore: encode(delivered) }
    if (!titles && !address) return reply
    const bytes = (value: SummaryReply) => Buffer.byteLength(JSON.stringify(value))
    if (bytes(reply) < summaryLimit) return reply

    // Keep receipts, reminders and routing ahead of optional titles. The address uses the same
    // budget as explore, whose JSON is escaped again in the outer reply.
    const genericItems = titles ? delivered.map(item => {
      if (!item.title) return item
      const { title, ...generic } = item
      return generic
    }) : delivered
    const generic = { ...reply, explore: titles ? encode(genericItems) : reply.explore }
    let remaining = summaryLimit - 1 - bytes(generic)
    if (remaining < 0 && generic.address) {
      delete generic.address
      remaining = summaryLimit - 1 - bytes(generic)
    }
    if (remaining < 0) return { status: 'unavailable', explore: '{}' }
    if (!titles) return generic
    const fitted = delivered.map((item, index) => {
      const cost = snapshot.selected[index]?.label?.bytes
      if (!cost) return item
      if (cost > remaining) return genericItems[index]!
      remaining -= cost
      return item
    })
    return { ...generic, explore: encode(fitted) }
  }

  return {
    stopUpdates() {
      titleGrant = undefined
      push?.stop()
    },
    changed(ids: string[]) {
      const board = deps.displayBoard
      if (!ids.length || !push?.active() || !deps.interactive?.() || !board || revision !== deps.controlRevision?.()) return
      const show = canShow(deps, phoneOffersCopilot && deps.extended?.() === true)
      const entries = board.homeRuns(ids).filter(({ run, own }) => show(run, own))
      for (const card of summaryCards(entries)) {
        const detail = attentionFor(card)
        if (detail.state !== 'needsYou') continue
        const identity = identify({ ...card, ...detail })
        // Keep the same request-set identity for the next poll, even if only a subset stays open.
        if (identities.has(card.session) || identities.size < 400) identities.set(card.session, identity)
        void push.notify(identity.item, () => labelFor(identity)?.title)
      }
    },
    summary(subscription?: string) {
      if (titleGrant && Date.now() >= titleGrant.expires) titleGrant = undefined
      return response(snapshot(), !!titleGrant && titleGrant.subscription === subscription?.toUpperCase())
    },
    foreground(request: Record<string, unknown>, address?: string) {
      // The status-only identity follows the feature offer of its foreground phone.
      phoneOffersCopilot = request.includeCopilot === true
      const { pushSubscription } = request
      titleGrant = request.notificationTitles === true && validNotificationSubscription(pushSubscription)
        ? { subscription: pushSubscription.toUpperCase(), expires: Date.now() + subscriptionLease } : undefined
      push?.register(request.pushToken, pushSubscription, subscriptionLease, !!titleGrant)
      const current = snapshot()
      let session: string | undefined
      if (typeof request.session === 'string' && /^[0-9a-f]{64}$/.test(request.session)) {
        for (const id of current.sessions.values()) {
          if (link(id) === request.session) { session = id; break }
        }
      }
      const viewing = typeof request.id === 'string' && current.sessions.get(request.id.split(':', 1)[0]!) === request.id ? link(request.id) : undefined
      return response(current, !!titleGrant, viewing, session, address)
    },
  }
}
