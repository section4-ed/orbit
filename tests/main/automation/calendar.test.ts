// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { StatementSync } from 'node:sqlite'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { CALENDAR_ACCOUNT, CALENDAR_KEY, calendarResult } from '../../../src/main/agents/calendar'
import { CALENDAR_SNAPSHOT_READY, consumeCalendar, publishCalendarSnapshot } from '../../../src/main/automation/calendar'
import { consume, eventBus } from '../../../src/main/automation/dispatch'
import { openDb, transaction } from '../../../src/main/store/db'
import { claimManagedAttempt, dispatchManagedAttempt } from '../../../src/main/store/managedAttempts'
import { initializePlanDay, onPlanDayChanged, readPlanDay, readPlanDayText, savePlanDay } from '../../../src/main/store/planDay'
import { appendEvent, createRun } from '../../../src/main/store/runs'
import { setSetting } from '../../../src/main/store/settings'
import { acceptDaySnapshot, accountMeetings, dayAccountKey, parseDaySnapshot } from '../../../src/shared/planDay'
import { emptyDayStorage } from '../../../src/shared/planStorage'
import { defaultSchedule, SCHEDULE_KEY } from '../../../src/shared/schedule'

const day = '2026-12-10'
const at = (time: string) => Date.parse(`${day}T${time}:00Z`)
const profile = JSON.stringify(['google', 'fixture-account'])
const otherProfile = JSON.stringify(['google', 'other-account'])

function raw(capturedAt = '10:00', accountId = 'fixture-account', coverage = 'complete') {
  const meeting = (calendarId: string, title: string, privacy = false) => ({
    calendarId, eventId: `event-${calendarId}`, title, private: privacy,
    uid: `fixture-uid-${calendarId}`, originalStart: `${day}T10:30:00Z`,
    start: `${day}T11:00:00Z`, end: `${day}T12:00:00Z`, allDay: false, busy: true, cancelled: false,
  })
  return {
    version: 1, day, zone: 'UTC', capturedAt: `${day}T${capturedAt}:00Z`, coverage,
    account: { provider: 'google', id: accountId, label: 'Fixture calendar account' },
    calendars: [{ id: 'team', title: 'Team', visibility: 'included' }, { id: 'personal', title: 'Personal', visibility: 'included' },
      { id: 'locked', title: 'Never store private calendar label', visibility: 'private' }],
    occurrences: [meeting('team', 'Fixture review'), meeting('personal', 'Never store excluded title'), meeting('locked', 'Never store private title', true)],
    evidence: [] as unknown[],
  }
}

function fixture() {
  const db = openDb(':memory:')
  onTestFinished(() => db.close())
  vi.spyOn(Date, 'now').mockReturnValue(at('10:30'))
  const id = randomUUID()
  const token = randomUUID()
  const config = { instruction: 'Synthetic Plan fixture', provider: 'claude' as const, model: 'fixture', folder: '/fixture/calendars' }
  const run = createRun(db, { ...config, effort: null, permissionProfile: 'auto' })
  const bind = (bindingToken = token, enabledAt: number | null = at('08:00')) => {
    db.prepare(`INSERT INTO managed_runs(agent_id, binding) VALUES (?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET binding = excluded.binding`).run(id, JSON.stringify({ token: bindingToken, runId: run.id, enabledAt }))
  }
  bind()
  setSetting(db, CALENDAR_KEY, id)
  setSetting(db, CALENDAR_ACCOUNT, profile)
  setSetting(db, SCHEDULE_KEY, JSON.stringify(defaultSchedule('UTC')))

  function message(role: 'user' | 'assistant', text: string) {
    return appendEvent(db, run.id, { type: 'message', role, text, final: true })
  }
  function settle(response = raw(), time = '09:59', rendered = JSON.stringify(response)) {
    const attemptId = randomUUID()
    claimManagedAttempt(db, id, config, { id: attemptId, at: at(time), trigger: 'scheduled' })
    const boundary = message('user', 'Synthetic Calendar prompt')
    dispatchManagedAttempt(db, attemptId, run.id, boundary, boundary, token)
    message('assistant', rendered)
    db.prepare("UPDATE managed_attempts SET outcome = 'completed', message_seq = NULL WHERE id = ?").run(attemptId)
    publishCalendarSnapshot(db, attemptId, token, parseDaySnapshot(JSON.stringify(response), 'calendar'))
  }

  return { db, run, id, bind, message, settle, pending: () => eventBus(db).pending() }
}

afterEach(() => vi.restoreAllMocks())

it('publishes an opaque private reference and applies it with one scoped attempt read, answer read and Plan write', () => {
  const { db, settle, pending, message } = fixture()
  const prior = raw('09:00')
  prior.account.provider = 'google calendar'
  prior.evidence.push({ accountId: 'fixture-account', calendarId: 'team', eventId: 'event-team', originalStart: `${day}T10:30:00Z`, match: 'confirmed', source: 'Fixture notes', reference: 'fixture-ref', claims: [] })
  const manual = acceptDaySnapshot(undefined, parseDaySnapshot(JSON.stringify(prior)), new Set(['personal']), () => randomUUID())
  const adHoc = { id: 'local-adhoc', title: 'Manual huddle', start: at('12:30'), end: at('13:00'), allDay: false, busy: true, kind: 'adhoc' as const, evidence: [] }
  const legacy = JSON.stringify({ ...emptyDayStorage(), active: manual.key, accounts: [manual], adHoc: [adHoc] })
  const original = initializePlanDay(db, legacy)
  expect(initializePlanDay(db, null)).toEqual(original)
  const notify = vi.fn()
  onPlanDayChanged(db, notify)

  transaction(db, () => settle({ ...raw(), occurrences: raw().occurrences.map(item => ({ ...item, rsvp: 'declined', start: `${day}T11:15:00Z` })) }))
  message('user', 'Later manual prompt')
  message('assistant', JSON.stringify(raw('10:20')))
  const [delivery] = pending()
  expect(delivery).toMatchObject({ topic: CALENDAR_SNAPSHOT_READY, scope: 'internal', target: 'plan' })
  expect(delivery!.resultRef).not.toMatch(/fixture-account|Fixture review|Never store|11:15/)
  const gets = vi.spyOn(StatementSync.prototype, 'get')
  const writes = vi.spyOn(StatementSync.prototype, 'run')
  consume(db, delivery!, 'plan', consumeCalendar)
  expect(gets.mock.contexts.filter(s => /FROM managed_attempts a/.test((s as StatementSync).sourceSQL))).toHaveLength(1)
  expect(gets.mock.contexts.filter(s => /SELECT payload FROM events/.test((s as StatementSync).sourceSQL))).toHaveLength(1)
  expect(writes.mock.contexts.filter(s => /UPDATE plan_day/.test((s as StatementSync).sourceSQL))).toHaveLength(1)
  expect(notify).toHaveBeenCalledTimes(1)
  consume(db, delivery!, 'plan', consumeCalendar)
  expect(writes.mock.contexts.filter(s => /UPDATE plan_day/.test((s as StatementSync).sourceSQL))).toHaveLength(1)
  expect(notify).toHaveBeenCalledTimes(1)

  const plan = readPlanDay(db)!
  expect(plan.revision).toBe(2)
  expect(plan.data.active).toBe(manual.key)
  expect(plan.data.adHoc).toEqual([adHoc])
  const visible = accountMeetings(plan.data.accounts[0]).find(meeting => meeting.kind === 'meeting')!
  expect(visible).toMatchObject({ id: accountMeetings(manual)[0]!.id, title: 'Fixture review', start: at('11:15'), rsvp: 'declined', evidence: [{ reference: 'fixture-ref' }] })
  expect(plan.data.accounts[0].snapshots[0].occurrences.map(event => event.rsvp)).toEqual(['declined', undefined, undefined])
  expect(readPlanDayText(db)).not.toMatch(/Never store/)
})

it('rolls back the delivery and Plan together and retries against the latest manual state', () => {
  const { db, settle, pending } = fixture()
  const notify = vi.fn()
  onPlanDayChanged(db, notify)
  expect(() => transaction(db, () => { settle(); throw Error('source did not commit') })).toThrow('source did not commit')
  expect(pending()).toHaveLength(0)
  transaction(db, () => settle())
  const [delivery] = pending()
  expect(() => consume(db, delivery!, 'plan', consumeCalendar)).toThrow(/not been migrated/)
  expect(pending()).toHaveLength(1)
  expect(notify).not.toHaveBeenCalled()
  const first = initializePlanDay(db, null)
  expect(() => consume(db, delivery!, 'plan', (store, ref) => {
    consumeCalendar(store, ref)
    throw Error('claim did not commit')
  })).toThrow('claim did not commit')
  expect(readPlanDay(db)).toEqual(first)
  expect(pending()).toHaveLength(1)
  expect(notify).not.toHaveBeenCalled()
  consume(db, delivery!, 'plan', consumeCalendar)
  const stale = savePlanDay(db, first.revision, first.data)
  expect(stale.saved).toBe(false)
  expect(stale.record.data.active).toBe(profile)
  expect(notify).toHaveBeenCalledTimes(1)
})

it.each(['no active account', 'different active account', 'offline', 'revoked', 'older', 'changed binding', 'paused', 'wrong account', 'prior day', 'stale capture', 'future capture', 'altered answer', 'prose'])(
  'keeps the saved day on %s', (scenario) => {
    const { db, settle, pending, bind, message } = fixture()
    const prior = (id: string, capture: string) => acceptDaySnapshot(undefined, parseDaySnapshot(JSON.stringify(raw(capture, id))), new Set(), randomUUID)
    const data = emptyDayStorage()
    let response = raw()
    if (scenario === 'no active account') data.accounts = [prior('fixture-account', '09:00')]
    if (scenario === 'different active account') { data.accounts = [prior('other-account', '09:00')]; data.active = otherProfile }
    if (scenario === 'offline') { data.accounts = [{ ...prior('fixture-account', '09:00'), offline: true }]; data.active = profile }
    if (scenario === 'revoked') data.revoked = [{ key: JSON.stringify(['google calendar', 'fixture-account']), at: at('09:00'), identities: [] }]
    if (scenario === 'older') { data.accounts = [prior('fixture-account', '10:10')]; data.active = profile }
    if (scenario === 'wrong account') response = raw('10:00', 'other-account')
    if (scenario === 'stale capture') response = raw('09:58')
    if (scenario === 'future capture') response = raw('10:40')
    const saved = initializePlanDay(db, JSON.stringify(data))
    transaction(db, () => settle(response, undefined, scenario === 'prose' ? `Details follow.\n\n\`\`\`json\n${JSON.stringify(response)}\n\`\`\`` : undefined))
    if (scenario === 'changed binding') bind(randomUUID())
    if (scenario === 'paused') bind(undefined, null)
    if (scenario === 'prior day') vi.mocked(Date.now).mockReturnValue(at('10:30') + 86_400_000)
    if (scenario === 'altered answer') message('assistant', JSON.stringify(raw('10:05')))
    const [delivery] = pending()
    consume(db, delivery!, 'plan', consumeCalendar)
    expect(readPlanDay(db)).toEqual(saved)
    expect(pending()).toHaveLength(0)
  })

it.each(['missing', 'superseded'])('rejects a calendar reference with %s dispatch approval before reading its answer', (scenario) => {
  const { db, settle, pending } = fixture()
  const saved = initializePlanDay(db, null)
  settle()
  const [delivery] = pending()
  // A receipt from an older build may have recorded the current token at settlement.
  db.prepare('UPDATE managed_attempts SET dispatch_token = ? WHERE id = ?')
    .run(scenario === 'missing' ? null : randomUUID(), JSON.parse(delivery!.resultRef).attemptId)
  const gets = vi.spyOn(StatementSync.prototype, 'get')
  consume(db, delivery!, 'plan', consumeCalendar)
  expect(gets.mock.contexts.filter(s => /FROM managed_attempts a/.test((s as StatementSync).sourceSQL))).toHaveLength(1)
  expect(gets.mock.contexts.filter(s => /SELECT payload FROM events/.test((s as StatementSync).sourceSQL))).toHaveLength(0)
  expect(readPlanDay(db)).toEqual(saved)
  expect(pending()).toHaveLength(0)
})

it('keeps an existing meeting identity when a freshly enabled agent restores a revoked account', () => {
  const { db, settle, pending, bind } = fixture()
  bind(undefined, at('09:30'))
  const snapshot = parseDaySnapshot(JSON.stringify(raw('08:00')))
  const saved = acceptDaySnapshot(undefined, snapshot, new Set(), randomUUID)
  initializePlanDay(db, JSON.stringify({ ...emptyDayStorage(), revoked: [{ key: saved.key, at: at('09:00'), identities: saved.identities }] }))
  settle()
  consume(db, pending()[0]!, 'plan', consumeCalendar)
  const account = readPlanDay(db)!.data.accounts[0]
  expect(account?.identities).toEqual(saved.identities)
})

it('keeps partial answers out of the registry and reads no transcript for the desktop status', () => {
  const { db, id, run, settle, pending } = fixture()
  transaction(db, () => settle(raw('10:00', 'fixture-account', 'partial')))
  expect(pending()).toHaveLength(0)
  const gets = vi.spyOn(StatementSync.prototype, 'get')
  expect(calendarResult(db, id, run.id, at('08:00'), Date.now(), undefined, false)).not.toHaveProperty('snapshot')
  expect(gets.mock.contexts.filter(s => /SELECT payload FROM events/.test((s as StatementSync).sourceSQL))).toHaveLength(0)
})
