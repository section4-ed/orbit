// @vitest-environment node
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import { directoryIdentity } from '../../../src/main/paths'
import { transaction } from '../../../src/main/store/sqlite'
import { uniqueInstant } from '../../../src/shared/schedule'
import { maxReportRevisions, maxReportSources, reportRetentionMs, reportWindows } from './reportWindowFixture'

const today = '2026-12-28'
const tomorrow = '2026-12-29'
const timeZone = 'America/Los_Angeles'
const time = (wall: string, date = today) => uniqueInstant(date, wall, timeZone)
const sources = ['research', 'operations'] as const
const windowFor = (businessDate = today) => ({
  id: 'briefing:' + businessDate, businessDate, timeZone, sources,
  startsAt: time('16:00', businessDate), deadline: time('18:00', businessDate),
})
const firstWindow = windowFor()

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-report-window-'))
  const folder = join(root, 'project')
  mkdirSync(folder)
  const project = directoryIdentity(folder)!
  let now = time('17:00')
  const handles = new Set<DatabaseSync>()
  onTestFinished(() => {
    for (const db of handles) db.close()
    rmSync(root, { recursive: true, force: true })
  })
  function connect() {
    const db = new DatabaseSync(join(root, 'reports.sqlite'), { timeout: 0 })
    handles.add(db)
    return {
      db, windows: reportWindows(db, folder, () => now),
      close() { db.close(); handles.delete(db) },
    }
  }
  function report(source: string, revision = 1, window: Pick<typeof firstWindow, 'id' | 'businessDate'> = firstWindow) {
    return {
      occurrence: window.id, businessDate: window.businessDate, project, source, revision,
      eventId: source + ':' + revision, resultRef: window.businessDate + ':' + source + ':' + revision,
      digest: source + '-digest-' + revision, completedAt: now,
    }
  }
  const handle = connect()
  expect(handle.windows.open(firstWindow)).toBe(true)
  return { ...handle, connect, report, folder, setTime: (at: number) => { now = at } }
}

function counts(db: DatabaseSync) {
  return db.prepare(`
    SELECT (SELECT count(*) FROM report_windows) AS windows,
           (SELECT count(*) FROM report_events) AS events,
           (SELECT count(*) FROM report_attempts) AS attempts
  `).get()
}

it.each([['research', 'operations'], ['operations', 'research']])(
  'waits for %s and %s and dispatches in the immutable approval order', (first, second) => {
    const { db, windows, report } = fixture()
    const dispatch = vi.fn()
    expect(windows.open({ ...firstWindow, sources: ['operations', 'other', 'research'] })).toBe(false)
    expect(windows.open({ ...firstWindow, id: 'second-occurrence' })).toBe(false)
    expect(windows.record(report(first))).toBe(true)
    expect(windows.record(report('other'))).toBe(false)
    expect(windows.claim(firstWindow.id, dispatch)).toBe(false)
    expect(dispatch).not.toHaveBeenCalled()
    expect(windows.record(report(second))).toBe(true)
    expect(windows.claim(firstWindow.id, dispatch)).toBe(true)
    expect(windows.claim(firstWindow.id, dispatch)).toBe(false)
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      occurrence: firstWindow.id, claimedAt: time('17:00'),
      inputs: sources.map(source => ({
        source, revision: 1, resultRef: report(source).resultRef, digest: report(source).digest,
      })),
    })
    expect(counts(db)).toEqual({ windows: 1, events: 2, attempts: 1 })
  },
)

it('uses the latest revision, accepts fresh unchanged evidence and ignores duplicate events', () => {
  const { db, windows, report } = fixture()
  const dispatch = vi.fn()
  const original = report('research')
  const corrected = report('research', 3)
  const unchanged = { ...report('operations', 2), digest: report('operations').digest }
  expect(windows.record(original)).toBe(true)
  expect(windows.record({ ...corrected, eventId: original.eventId })).toBe(false)
  expect(windows.record(corrected)).toBe(true)
  expect(windows.record(report('research', 2))).toBe(true) // Out-of-order correction.
  expect(windows.record({ ...corrected, eventId: 'repeat-revision' })).toBe(false)
  expect(windows.record(report('operations'))).toBe(true)
  expect(windows.record(unchanged)).toBe(true)
  expect(windows.record(unchanged)).toBe(false)
  expect(windows.claim(firstWindow.id, dispatch)).toBe(true)
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    inputs: [expect.objectContaining({ revision: 3, resultRef: corrected.resultRef }),
      expect.objectContaining({ revision: 2, resultRef: unchanged.resultRef, digest: unchanged.digest })],
  }))
  expect(windows.record(report('research', 4))).toBe(false)
  expect(windows.claim(firstWindow.id, dispatch)).toBe(false)
  expect(counts(db)).toEqual({ windows: 1, events: 5, attempts: 1 })
})

it('caps sources and retained revisions and claims the newest evidence after overflow and restart', () => {
  const { db, windows, report, setTime, close, connect } = fixture()
  const approved = Array.from({ length: maxReportSources }, (_, index) => 'source-' + index)
  const next = { ...windowFor(tomorrow), sources: approved }
  expect(windows.open({ ...next, sources: [...approved, 'extra'] })).toBe(false)
  expect(windows.open(next)).toBe(true)
  setTime(next.startsAt)
  expect(windows.record(report('extra', 1, next))).toBe(false)

  const newest = maxReportRevisions + 2
  const retained = db.prepare(`
    SELECT count(*) AS count, min(revision) AS oldest, max(revision) AS newest
    FROM report_events WHERE occurrence = ? AND source = ?
  `)
  for (const source of approved) {
    for (let revision = 1; revision <= maxReportRevisions; revision++)
      expect(windows.record(report(source, revision, next))).toBe(true)
    expect(windows.record(report(source, newest, next))).toBe(true)
    expect(retained.get(next.id, source)).toEqual({ count: maxReportRevisions, oldest: 2, newest })
    expect(windows.record(report(source, newest - 1, next))).toBe(true)
    expect(windows.record(report(source, 1, next))).toBe(false)
    expect(windows.record(report(source, newest, next))).toBe(false)
    expect(retained.get(next.id, source)).toEqual({ count: maxReportRevisions, oldest: 3, newest })
  }
  expect(counts(db)?.events).toBe(maxReportSources * maxReportRevisions)
  close()

  const reopened = connect()
  const dispatch = vi.fn()
  expect(reopened.windows.claim(next.id, dispatch)).toBe(true)
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    inputs: approved.map(source => expect.objectContaining({
      source, revision: newest, resultRef: report(source, newest, next).resultRef,
    })),
  }))
})

it('closes at the deadline and requires fresh input for the next local business date', () => {
  const { db, windows, report, setTime } = fixture()
  const dispatch = vi.fn()
  const previous = report('research')
  expect(new Date(previous.completedAt).toISOString().slice(0, 10)).toBe(tomorrow)
  expect(windows.record(previous)).toBe(true)
  const late = report('operations')
  expect(windows.open({ ...firstWindow, deadline: time('19:00') })).toBe(false)
  setTime(firstWindow.deadline)
  expect(windows.record(late)).toBe(false)
  expect(windows.claim(firstWindow.id, dispatch)).toBe(false)

  const next = windowFor(tomorrow)
  setTime(next.startsAt)
  expect(windows.open(next)).toBe(true)
  expect(windows.record({ ...previous, occurrence: next.id })).toBe(false)
  expect(windows.record({ ...previous, occurrence: next.id, businessDate: tomorrow })).toBe(false)
  expect(windows.record(report('operations', 1, next))).toBe(true)
  expect(windows.claim(next.id, dispatch)).toBe(false)
  expect(dispatch).not.toHaveBeenCalled()
  // A same-day completion can explicitly confirm the same digest.
  expect(windows.record({ ...report('research', 1, next), digest: previous.digest })).toBe(true)
  expect(windows.claim(next.id, dispatch)).toBe(true)
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ occurrence: next.id }))
  expect(counts(db)).toEqual({ windows: 2, events: 3, attempts: 1 })

  setTime(firstWindow.deadline + reportRetentionMs - 1)
  expect(windows.prune()).toBe(0)
  setTime(firstWindow.deadline + reportRetentionMs)
  expect(windows.prune()).toBe(1)
  expect(counts(db)).toEqual({ windows: 1, events: 2, attempts: 1 })
  expect(windows.open(firstWindow)).toBe(false)
  expect(windows.record(previous)).toBe(false)
  setTime(next.deadline + reportRetentionMs)
  expect(windows.prune()).toBe(1)
  expect(counts(db)).toEqual({ windows: 0, events: 0, attempts: 0 })
})

it('prevents a revoked occurrence from being reopened or claimed after restart', () => {
  const { close, connect, windows, report } = fixture()
  expect(windows.record(report('research'))).toBe(true)
  expect(windows.record(report('operations'))).toBe(true)
  expect(windows.revoke(firstWindow.id)).toBe(true)
  close()

  const reopened = connect()
  const dispatch = vi.fn()
  expect(reopened.windows.open(firstWindow)).toBe(false)
  expect(reopened.windows.record(report('research', 2))).toBe(false)
  expect(reopened.windows.claim(firstWindow.id, dispatch)).toBe(false)
  expect(dispatch).not.toHaveBeenCalled()
  expect(counts(reopened.db)).toEqual({ windows: 1, events: 2, attempts: 0 })
})

it('isolates a replacement directory at the same project path', () => {
  const { folder, windows, report } = fixture()
  expect(windows.record(report('research'))).toBe(true)
  expect(windows.record(report('operations'))).toBe(true)
  renameSync(folder, folder + '-original')
  mkdirSync(folder)
  const dispatch = vi.fn()
  expect(windows.claim(firstWindow.id, dispatch)).toBe(false)
  expect(windows.record(report('research', 2))).toBe(false)

  const replacement = { ...firstWindow, id: 'replacement' }
  const project = directoryIdentity(folder)!
  expect(windows.open(replacement)).toBe(true)
  expect(windows.record(report('research', 1, replacement))).toBe(false)
  expect(windows.record({ ...report('operations', 1, replacement), project })).toBe(true)
  expect(windows.claim(replacement.id, dispatch)).toBe(false)
  expect(windows.record({ ...report('research', 1, replacement), project })).toBe(true)
  expect(windows.claim(replacement.id, dispatch)).toBe(true)
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ occurrence: replacement.id }))
})

it('rolls back a completion and its attempt before allowing a retry after restart', () => {
  const { db, windows, close, connect, report } = fixture()
  const second = report('operations')
  const dispatch = vi.fn()
  expect(windows.record(report('research'))).toBe(true)
  expect(() => transaction(db, () => {
    expect(windows.record(second)).toBe(true)
    expect(windows.claim(firstWindow.id, dispatch)).toBe(true)
    expect(counts(db)).toEqual({ windows: 1, events: 2, attempts: 1 })
    expect(dispatch).not.toHaveBeenCalled()
    throw new Error('abort completion')
  })).toThrow('abort completion')
  expect(dispatch).not.toHaveBeenCalled()
  close()

  const reopened = connect()
  expect(counts(reopened.db)).toEqual({ windows: 1, events: 1, attempts: 0 })
  expect(reopened.windows.claim(firstWindow.id, dispatch)).toBe(false)
  expect(reopened.windows.record(second)).toBe(true)
  expect(reopened.windows.claim(firstWindow.id, dispatch)).toBe(true)
  expect(dispatch).toHaveBeenCalledTimes(1)
})

it('serializes overlapping completions and preserves a single dispatch across restart', () => {
  const first = fixture()
  const second = first.connect()
  const last = first.report('operations')
  expect(first.windows.record(first.report('research'))).toBe(true)
  expect(second.windows.record(last)).toBe(true)
  const dispatch = vi.fn(() => counts(second.db)?.attempts)
  transaction(first.db, () => {
    expect(first.windows.claim(firstWindow.id, dispatch)).toBe(true)
    expect(counts(second.db)).toEqual({ windows: 1, events: 2, attempts: 0 })
    // Both handles see complete inputs. The second claim contends with the uncommitted first claim.
    expect(() => second.windows.claim(firstWindow.id, dispatch)).toThrow(expect.objectContaining({ errcode: 5 }))
    expect(dispatch).not.toHaveBeenCalled()
  })
  expect(dispatch).toHaveReturnedWith(1)
  expect(second.windows.record(last)).toBe(false)
  expect(second.windows.claim(firstWindow.id, dispatch)).toBe(false)
  first.close()
  second.close()

  const reopened = first.connect()
  expect(reopened.windows.record(last)).toBe(false)
  expect(reopened.windows.claim(firstWindow.id, dispatch)).toBe(false)
  expect(dispatch).toHaveBeenCalledTimes(1)
  expect(counts(reopened.db)).toEqual({ windows: 1, events: 2, attempts: 1 })
  expect(reopened.db.prepare('SELECT inputs FROM report_attempts').get()?.inputs).toBe(JSON.stringify(
    sources.map(source => ({
      source, revision: 1, resultRef: first.report(source).resultRef, digest: first.report(source).digest,
    })),
  ))
})
