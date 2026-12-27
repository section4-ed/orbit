import { createHash, randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { isRecord, isUuid } from '../../shared/guards'
import { desktopTarget, orbitUrl, type OrbitLink, type OrbitTarget } from '../../shared/orbitLinks'
import { accountMeetings, currentDayItem, dayRail, defaultDayWorkingHours, validDayWorkingHours, excludeDayCalendars, planDayAt, planSchedule, planTimeZone, type DayAccount, type DayMeeting, type DayRailItem, type DaySnapshot } from '../../shared/planDay'
import { SCHEDULE_KEY } from '../../shared/schedule'
import { CLOSED_LIST_MS } from '../../shared/todos'
import type { Run } from '../../shared/types'
import { httpUrl } from '../../shared/urls'
import { isDismissedSessionLink } from '../deepLink'
import type { SitesHub } from '../sites/index'
import { linkedSiteTitle, siteRelations } from '../sites/siteRelations'
import { afterCommit, stmt, transaction } from '../store/db'
import { linkedWork, linkWork, objectKey } from '../store/linkedWork'
import { getRun, newestRunOf } from '../store/runs'
import { getSetting } from '../store/settings'
import { sitePinKeys } from '../store/siteGroups'
import { workRelations } from '../store/workRelations'
import { cursor, decodeCursor } from './explore'
import { excerpt, recordedText } from './exploreArtifacts'
import { mobileTitle, selected, targetOf, type MobileDeps } from './run'

export interface MobileDaySources {
  plan(): Promise<string | null> | string | null
  hours?(): unknown
  sites: SitesHub
  linksChanged(from: string, to: string): void
}

const pageSize = 16
const offsetLimit = 100_000
const cardPattern = /^[^:\s]{1,80}:[A-Za-z0-9_-]{43}$/
const generationPattern = /^[A-Za-z0-9_-]{43}$/
const reminderCursorPattern = /^\d{1,16}\.\d{1,16}\.[A-Za-z0-9_-]{43}$/
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('base64url')
const status = (value: string) => ({ status: value })

function wire(payload: object) {
  const result = { status: 'ok', explore: JSON.stringify(payload) }
  return Buffer.byteLength(JSON.stringify(result)) <= 64_000 ? result : status('failed')
}

function safeText(text: string, limit = 160) {
  return excerpt(recordedText(text.slice(0, limit * 4)).replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' '), limit).trim()
}

function address(value: unknown) {
  return typeof value === 'string' && value.length <= 160 && value === value.trim() ? desktopTarget(value) : null
}

const runAddress = (run: Run) => run.nativeRef ? orbitUrl({ kind: 'session', provider: run.provider, ref: run.nativeRef }) : null

function siteAddress(value: string) {
  if (value.length > 1024 || !/^https:\/\/[^/]/i.test(value) || /[\s\\\x00-\x1f\x7f]/u.test(value)) return
  const url = httpUrl(value)
  if (!url || url.protocol !== 'https:' || url.username || url.password) return
  const host = url.hostname.replace(/\.$/, '').replace(/^\[|\]$/g, '')
  if (isIP(host) || !host.includes('.') || /\.(?:localhost|local)$/i.test(host)) return
  return url.href.length <= 1024 ? url.href : undefined
}

interface Plan {
  known: boolean
  snapshots: Map<string, Pick<DaySnapshot, 'coverage' | 'workingHours'>>
  meetings: DayMeeting[]
  visible: Map<string, DayMeeting>
}

function savedPlan(text: string | null): Plan {
  const plan: Plan = { known: text !== null, snapshots: new Map(), meetings: [], visible: new Map() }
  if (text === null) return plan
  const raw: unknown = JSON.parse(text)
  if (!isRecord(raw) || !Array.isArray(raw.accounts) || !Array.isArray(raw.adHoc)) throw new Error('Invalid saved Plan')
  const account = typeof raw.active === 'string' ? (raw.accounts as DayAccount[]).find(item => item.key === raw.active) : undefined
  // Apply the active account's saved exclusions, including older caches whose stored rows still have titles.
  for (const snapshot of account?.snapshots ?? []) {
    const key = JSON.stringify([snapshot.day, snapshot.zone])
    if (!plan.snapshots.has(key)) plan.snapshots.set(key, { coverage: snapshot.coverage, workingHours: snapshot.workingHours })
  }
  const meetings = accountMeetings(account && excludeDayCalendars(account, new Set(account.excluded)))
  for (const { id, aliases, title, kind, start, end, allDay, busy } of [...meetings,
    ...raw.adHoc.filter((item): item is DayMeeting => isRecord(item) && item.kind === 'adhoc')]) {
    if (!orbitUrl({ kind: 'meeting', id }) || typeof title !== 'string' ||
        !Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
    const meeting: DayMeeting = { id, aliases, title, kind, start, end, allDay, busy, evidence: [] }
    plan.meetings.push(meeting)
    if (kind === 'protected') continue
    for (const key of [id, ...(aliases ?? [])]) plan.visible.set(key, meeting)
  }
  return plan
}

interface Preview {
  kind: OrbitTarget['kind']
  title: string
  address?: string
  session?: string
  label?: string
  generation?: string
  start?: number
  end?: number
  allDay?: boolean
  dueAt?: number
  dueOn?: string
  state?: string
}

// A preview requests a URL. The separate Linked tab requests a card ID and keeps its access instructions.
export function isLinkPreview(raw: Record<string, unknown>) {
  return raw.action === 'work' && (raw.workSection === 'resolve' || (raw.workSection === 'links' && !!address(raw.workTarget)))
}

export function mobileDay(deps: MobileDeps, cardId: (run: Run) => string) {
  const { db, work } = deps
  const sources = work?.day
  const epoch = randomUUID()
  const live = (active: () => boolean) => active() && deps.interactive?.() === true && deps.extended?.() === true
  const revision = () => deps.controlRevision?.()
  let pending: Promise<Plan> | undefined
  let saved: { text: string | null; plan: Plan } | undefined

  function plan() {
    if (!pending) {
      pending = Promise.resolve().then(() => sources!.plan()).then(text => {
        if (saved?.text !== text) saved = { text, plan: savedPlan(text) }
        return saved.plan
      }).catch(() => {
        saved = undefined
        return savedPlan(null)
      }).finally(() => { pending = undefined })
    }
    return pending
  }

  function eligible(run: Run | null | undefined) {
    const target = run && targetOf(run, true, deps.copilotHome?.() === true)
    if (!run || !target || !selected(deps, target, run, true, !!deps.saveSessionDone)) return
    const link = runAddress(run)
    if (!link || isDismissedSessionLink(db, link)) return
    return run
  }

  function byCard(value: unknown) {
    if (typeof value !== 'string' || !cardPattern.test(value)) return
    const run = getRun(db, value.split(':', 1)[0]!)
    return run && cardId(run) === value ? eligible(run) : undefined
  }

  const byLink = (link: OrbitLink) => eligible(newestRunOf(db, link.provider, link.ref))

  function reminderOwner(link: unknown) {
    const target = address(link)
    return target?.kind === 'session' ? byLink(target) : undefined
  }

  const time = (meeting: DayMeeting) => ({
    start: meeting.start, end: meeting.end, allDay: meeting.allDay === true,
  })
  const generation = (meeting: DayMeeting) => digest([epoch, revision(), meeting.id, meeting.title, time(meeting)])
  const meetingUrl = (id: string) => orbitUrl({ kind: 'meeting', id })

  function preview(target: OrbitTarget, url: string, saved?: Plan): Preview | undefined {
    if (target.kind === 'session') {
      const run = byLink(target)
      if (run) return { kind: 'session', session: cardId(run), title: safeText(mobileTitle(run)) }
      return
    }
    const key = objectKey(db, url)
    if (!key) return
    const base = { kind: target.kind, address: url }
    switch (target.kind) {
      case 'meeting': {
        const meeting = saved?.visible.get(key)
        return meeting ? { ...base, address: meetingUrl(meeting.id)!, title: safeText(meeting.title), ...time(meeting), generation: generation(meeting) } : undefined
      }
      case 'task': {
        const row = stmt(db, `SELECT text, state, due_on FROM todos WHERE id = ?
          AND deleted_at IS NULL AND (state = 'open' OR (state = 'done' AND closed_at >= ?))`)
          .get(key, Date.now() - CLOSED_LIST_MS)
        return row && { ...base, title: safeText(String(row.text), 320), state: String(row.state), dueOn: typeof row.due_on === 'string' ? row.due_on : undefined }
      }
      case 'reminder': {
        const row = stmt(db, 'SELECT link, message, due_at FROM reminders WHERE id = ? AND due_at > ?').get(key, Date.now())
        if (!row || !reminderOwner(row.link)) return
        return { ...base, title: safeText(String(row.message), 320), dueAt: Number(row.due_at) }
      }
      case 'site': {
        const title = linkedSiteTitle(db, key, sources?.sites)
        return title == null ? undefined : { ...base, title: safeText(title) }
      }
      case 'shift': {
        const row = stmt(db, 'SELECT name, stopped_at, finished_at FROM shift_runs WHERE id = ?').get(key)
        return row && { ...base, title: safeText(String(row.name)), state: row.stopped_at !== null ? 'stopped' : row.finished_at === null ? 'active' : 'finished' }
      }
      case 'agent':
        if (!work || !isUuid(key)) return
        try {
          return { ...base, title: safeText(work.managed.mobileDraft(key).definition.name) }
        } catch { return }
      case 'group': {
        const [kind, id] = key.split(':')
        if (!id || key !== kind + ':' + id) return
        if (kind === 'agent') {
          const layout = work?.agentGroups?.()
          const group = Array.isArray(layout) && layout.find(item => isRecord(item) && item.id === id)
          return group && typeof group.label === 'string' ? { ...base, title: safeText(group.label) } : undefined
        }
        const query = kind === 'session' ? 'SELECT label FROM board_groups WHERE id = ? AND dissolved_at IS NULL'
          : kind === 'site' ? 'SELECT label FROM site_groups WHERE id = ? AND dissolved_at IS NULL'
          : kind === 'task' ? 'SELECT name AS label FROM task_groups WHERE id = ? AND deleted_at IS NULL'
          : kind === 'shift' ? 'SELECT name AS label FROM shift_groups WHERE id = ?' : undefined
        const row = query && stmt(db, query).get(id)
        return row && { ...base, title: safeText(String(row.label)) }
      }
      case 'project': return
    }
  }

  async function today(offset: number, current: () => boolean) {
    const keys = sitePinKeys(db)
    const [local, pins] = await Promise.all([plan(), keys.length ? sources!.sites.pins(keys) : []])
    if (!current()) return status('locked')
    const stillPinned = keys.length ? new Set(sitePinKeys(db)) : new Set<string>()
    const sites = pins.flatMap(pin => {
      const url = stillPinned.has(pin.pinKey) && siteAddress(pin.url)
      return url ? [{ id: digest(pin.pinKey), title: safeText(pin.title), url }] : []
    })
    const schedule = planSchedule(getSetting(db, SCHEDULE_KEY))
    const zone = planTimeZone(schedule?.timeZone)
    const now = Date.now()
    const day = planDayAt(now, zone)
    const snapshot = local.snapshots.get(JSON.stringify([day, zone]))
    const coverage = snapshot?.coverage ?? (local.known ? 'missing' : 'unavailable')
    const localHours = sources!.hours?.()
    const hours = snapshot?.workingHours ?? schedule ?? (validDayWorkingHours(localHours) ? localHours : defaultDayWorkingHours)
    const rail = dayRail(day, zone, local.meetings, coverage === 'complete', hours)
    const entry = ({ meeting, kind, title, start, end }: DayRailItem) => {
      if (!meeting) return { kind, title, start, end }
      const fields = { title: safeText(meeting.title), kind: meeting.kind, ...time(meeting), railStart: start }
      // Protected time has neither a resolvable address nor a stable calendar identifier.
      return meeting.kind === 'protected'
        ? { ...fields, id: digest([day, meeting.start, meeting.end, meeting.id, epoch]) }
        : { ...fields, id: meeting.id, address: meetingUrl(meeting.id), generation: generation(meeting) }
    }
    // Older phones page by meeting count. Keep each work block with the following
    // meeting, using the final page for any remaining blocks.
    const count = rail.reduce((n, item) => n + Number(!!item.meeting), 0)
    const liveItem = currentDayItem(rail, now)
    const next = rail.find(item => !item.meeting?.allDay && item.start > now && item.end > item.start)
    const meetings = [], blocks = [], highlights = []
    let index = 0
    let lastVisibleStart = 0
    let firstHiddenStart = Infinity
    for (const item of rail) {
      const owner = Math.min(index, Math.max(0, count - 1))
      if (item.meeting) index++
      if (item.end <= item.start) continue
      if (!offset && !item.meeting?.allDay) {
        if (owner < pageSize) lastVisibleStart = item.start
        else firstHiddenStart = Math.min(firstHiddenStart, item.start)
      }
      if (owner >= offset && owner < offset + pageSize) {
        if (item.meeting) meetings.push(entry(item))
        else blocks.push(entry(item))
      } else if (!offset && (item === next || (item === liveItem && item.start <= now && now < item.end))) {
        // The first screen still shows Now and Next after a busy morning.
        highlights.push(entry(item))
      }
    }
    // Local labels suffice until the last visible start. Once later items can
    // overlap this page, either the current end or the next start can reveal one.
    const refreshAt = firstHiddenStart === Infinity ? undefined
      : firstHiddenStart > now && lastVisibleStart > now ? lastVisibleStart
      : Math.min(liveItem && liveItem.end > now ? liveItem.end : Infinity, next?.start ?? Infinity)
    return wire({ day, zone, coverage, meetings, blocks, highlights, refreshAt,
      sites: sites.slice(offset, offset + pageSize), more: Math.max(count, sites.length) > offset + pageSize })
  }

  function* reminderCandidates(dueAt: number, rowid?: number) {
    const select = 'SELECT id, link, due_at, rowid FROM reminders'
    // Separate the index ranges so SQLite can seek past prior rows at the same due time.
    if (rowid !== undefined) {
      yield* stmt(db, `${select} WHERE due_at = ? AND rowid > ? ORDER BY rowid`).iterate(dueAt, rowid)
    }
    yield* stmt(db, `${select} WHERE due_at > ? ORDER BY due_at, rowid`).iterate(dueAt)
  }

  function remindersPage(scope: unknown, after: number, rowid?: number) {
    const reminders: { id: string; title: string; dueAt: number; session: string }[] = []
    const owners = new Map<string, string | undefined>()
    const message = stmt(db, 'SELECT message FROM reminders WHERE id = ?')
    let last: [dueAt: number, rowid: number] | undefined
    for (const row of reminderCandidates(after, rowid)) {
      const link = String(row.link)
      if (!owners.has(link)) {
        const run = reminderOwner(link)
        owners.set(link, run && cardId(run))
      }
      const session = owners.get(link)
      if (!session) continue
      if (last) return { reminders, next: cursor(scope, ...last) }
      const id = String(row.id)
      const dueAt = Number(row.due_at)
      reminders.push({ id, title: safeText(String(message.get(id)?.message ?? ''), 320), dueAt, session })
      if (reminders.length === pageSize) last = [dueAt, Number(row.rowid)]
    }
    return { reminders }
  }

  function origin(value: unknown, local?: Plan) {
    const card = byCard(value)
    if (card) {
      const url = runAddress(card)
      return url ? { urls: [url] } : undefined
    }
    const target = address(value)
    const url = target && orbitUrl(target)
    if (!url || !preview(target, url, local)) return
    const meeting = target.kind === 'meeting' && local?.visible.get(objectKey(db, url) ?? '')
    const urls = meeting ? [meeting.id, ...(meeting.aliases ?? [])].flatMap(id => meetingUrl(id) ?? []) : [url]
    return { urls }
  }

  function neighbors(urls: string[], offset: number) {
    const items = new Map<string, { target: OrbitTarget; label: string }>()
    const limit = offset + pageSize
    function append(relation: { url: string; label?: string }) {
      const target = address(relation.url)
      if (target && !urls.includes(relation.url) && !items.has(relation.url)) {
        items.set(relation.url, { target, label: relation.label ?? 'Linked' })
      }
    }
    // Only meetings have aliases. Their only neighbors are manual links.
    for (const url of urls) {
      for (const row of workRelations(db, url, limit + 1)) append(row)
      if (items.size > limit) break
      for (const row of linkedWork(db, url, limit + 1 + urls.length)) {
        append(row)
        if (items.size > limit) break
      }
      if (items.size > limit) break
    }
    const start = Math.min(offset, items.size)
    const page = { seen: items, offset: offset - start, limit: Math.max(0, limit - Math.max(offset, items.size)), more: false }
    const url = urls[0]!
    if (items.size <= limit && address(url)?.kind === 'session') {
      // Publishing can allocate local addresses. Never allocate one for the lookahead row.
      for (const row of siteRelations(db, url, sources?.sites, page)) append(row)
    } else if (address(url)?.kind === 'site') {
      for (const row of siteRelations(db, url, sources?.sites)) append(row)
    }
    return { rows: [...items].slice(start, start + pageSize), more: page.more || items.size > limit }
  }

  async function links(value: unknown, offset: number, current: () => boolean) {
    let local = address(value)?.kind === 'meeting' ? await plan() : undefined
    if (!current()) return status('locked')
    const base = origin(value, local)
    if (!base) return status('unavailable')
    let related = neighbors(base.urls, offset)
    if (!local && related.rows.some(([, item]) => item.target.kind === 'meeting')) {
      local = await plan()
      if (!current()) return status('locked')
      const refreshed = origin(value, local)
      if (!refreshed) return status('unavailable')
      related = neighbors(refreshed.urls, offset)
    }
    const seen = new Set<string>()
    const items: Preview[] = []
    for (const [url, { target, label }] of related.rows) {
      const item = preview(target, url, local)
      const key = item?.address ?? item?.session
      if (!item || !key || seen.has(key)) continue
      seen.add(key)
      items.push({ ...item, label })
    }
    return wire({ items, more: related.more })
  }

  async function read(raw: Record<string, unknown>, active: () => boolean = () => true) {
    const { action, workSection, workTarget, offset = 0 } = raw
    if (action !== 'work' || Object.keys(raw).some(key => !['action', 'workSection', 'workTarget', 'offset'].includes(key)) ||
        typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > offsetLimit) return status('invalid')
    const target = workSection === 'resolve' ? address(workTarget) : null
    if (workSection === 'resolve' && (!target || Object.hasOwn(raw, 'offset'))) return status('invalid')
    // Resolving a session uses the same eligibility checks as opening it. Listing its neighbors still needs linked work.
    const session = target?.kind === 'session'
    const grant = revision()
    const current = () => (session ? active() : live(active)) && revision() === grant
    if (!current()) return status('locked')
    if (!session && !sources) return status('unsupported')
    try {
      if (work?.ensureGroups && (workSection === 'links' || target?.kind === 'group')) {
        await work.ensureGroups()
        if (!current()) return status('locked')
      }
      if (workSection === 'today' && workTarget === undefined) return await today(offset, current)
      if (workSection === 'reminders') {
        if (Object.hasOwn(raw, 'offset') || (workTarget !== undefined &&
            (typeof workTarget !== 'string' || !reminderCursorPattern.test(workTarget)))) return status('invalid')
        const scope = [grant, epoch, 'reminders']
        const now = Date.now()
        const position = workTarget === undefined ? [now] : decodeCursor(scope, workTarget, 2)
        if (!position || (workTarget !== undefined && position[0]! <= now)) return status('stale')
        const page = remindersPage(scope, position[0]!, position[1])
        return current() ? wire(page) : status('locked')
      }
      if (workSection === 'links' && (address(workTarget) || (typeof workTarget === 'string' && cardPattern.test(workTarget)))) {
        return await links(workTarget, offset, current)
      }
      if (target) {
        const url = orbitUrl(target)
        if (!url) return status('invalid')
        const local = target.kind === 'meeting' ? await plan() : undefined
        if (!current()) return status('locked')
        const item = preview(target, url, local)
        return item ? wire({ item }) : status('unavailable')
      }
      return status('invalid')
    } catch {
      return status(current() ? 'failed' : 'locked')
    }
  }

  // Resolve again after every asynchronous boundary. Only the operation which
  // created the task or session may attach it to a meeting.
  async function withMeeting(value: unknown, seen: unknown, active: () => boolean,
    change?: (link: (to: string) => void) => { status: string }) {
    const target = address(value)
    if (!sources || !live(active)) return status('locked')
    if (target?.kind !== 'meeting' || typeof seen !== 'string' || !generationPattern.test(seen)) return status('stale')
    const grant = revision()
    const local = await plan()
    if (!live(active) || revision() !== grant) return status('locked')
    const meeting = local.visible.get(objectKey(db, orbitUrl(target)!) ?? '')
    if (!meeting || generation(meeting) !== seen) return status('stale')
    if (!change) return status('ok')
    const from = meetingUrl(meeting.id)!
    return transaction(db, () => change(to => {
      if (linkWork(db, from, to, 'manual')) afterCommit(db, () => sources.linksChanged(from, to))
    }))
  }

  async function follow(value: unknown, seen: unknown, session: string, active: () => boolean, record: () => void) {
    return withMeeting(value, seen, active, link => {
      const run = byCard(session)
      const to = run && runAddress(run)
      if (!to) return status('stale')
      link(to)
      record()
      return status('accepted')
    })
  }

  return { read, withMeeting, follow }
}
