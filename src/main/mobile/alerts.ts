import { createHash } from 'node:crypto'
import { runLink } from '../../shared/orbitLinks'
import type { OutsideRow } from '../../shared/types'
import { managedRequests, startProposals } from '../managedRequests'
import { stmt } from '../store/db'
import { MAX_NOTIFICATIONS } from '../store/sessionNotices'
import type { MobileState } from './explore'
import { attentionPush } from './push'
import { canShow, mobileDisplay, summaryCards } from './home'
import type { MobileDeps } from './run'

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const active = (state: MobileState) => state === 'working' || state === 'needsYou'
const reminderWindow = 60 * 60 * 1000

function reviews(deps: MobileDeps, runId: string) {
  const managed = managedRequests(deps.db).get(runId)
  return [
    ...(managed && managed.expiresAt > Date.now() ? [`managed:${managed.view.id}`] : []),
    ...startProposals(deps.db, runId).map(proposal => `start:${proposal.id}`),
  ]
}

// A provider start or a new send begins a turn. Taking the first end in
// that turn keeps duplicate end events from changing its identity or time.
function summaryEvent({ db }: MobileDeps, runId: string, state: MobileState, reviewIds: string[]) {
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
        .concat(reviewIds.map(id => JSON.stringify([turn, id]))),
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
  type Entry = ReturnType<typeof summaryCards>[number]['entry']
  type Item = { key: string; state: MobileState; event: string; at?: number; agent?: true }
  type Identity = { entry: Entry; item: Item; open?: Set<string> }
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
  function identify({ entry, session, state, reviewIds, agent }: ReturnType<typeof summaryCards>[number] & Attention): Identity {
    const before = identities.get(session)
    if (before?.entry === entry) return before
    const key = before?.item.key ?? link(session)
    const { identity, at, open } = summaryEvent(deps, entry.run.id, state, reviewIds)
    // Closing a subset of requests keeps the event the phone already saw.
    const observed = before?.open
    const event = observed && open?.length && open.every(id => observed.has(id))
      ? before.item.event : digest([key, session, state, identity])
    const item: Item = { key, state, event, at, ...(agent && { agent: true }) }
    return { entry, item, open: open && new Set(open) }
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
    const items = selected.map(card => {
      const identity = identify(card)
      next.set(card.session, identity)
      return identity.item
    })
    identities = next
    const summary = {
      ...counts, items, available: false, registeredDevice: false, registeredActivity: false, failedPush: false,
    }
    return sample = { runs, sessions, owners, summary }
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
        WHERE reminder_id IS NOT NULL AND created_at > ? ORDER BY created_at DESC, id DESC LIMIT ?`)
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

  function response(snapshot: Sample, viewing?: string) {
    const due = reminders(snapshot)
    const delivery = push && { available: true, ...push.sample(snapshot.summary.items) }
    return JSON.stringify({ ...snapshot.summary, ...delivery, ...(due && { reminders: due }), viewing })
  }

  return {
    stopPush: push?.stop,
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
        void push.notify(identity.item)
      }
    },
    summary() {
      return { status: 'ok', explore: response(snapshot()) }
    },
    foreground(request: Record<string, unknown>) {
      // The status-only identity follows the feature offer of its foreground phone.
      phoneOffersCopilot = request.includeCopilot === true
      push?.register(request.pushToken, request.pushSubscription, 24 * 60 * 60 * 1000)
      const current = snapshot()
      let session: string | undefined
      if (typeof request.session === 'string' && /^[0-9a-f]{64}$/.test(request.session)) {
        for (const id of current.sessions.values()) {
          if (link(id) === request.session) { session = id; break }
        }
      }
      const viewing = typeof request.id === 'string' && current.sessions.get(request.id.split(':', 1)[0]!) === request.id ? link(request.id) : undefined
      return { status: 'ok', session, explore: response(current, viewing) }
    },
  }
}
