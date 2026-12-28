// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StatementSync } from 'node:sqlite'
import { runInNewContext } from 'node:vm'
import { afterAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { CARRY_ATTEMPTS, carriedMarker, carryOnce, carryToAppScheme, fileOriginEntries, legacyPageValue, readSavedView, type StoragePage, writeLocalStorage } from '../../src/main/pageStorage'
import { openDb } from '../../src/main/store/db'
import { planDayAccess, readPlanDay } from '../../src/main/store/planDay'
import { dayStorageKey, emptyDayStorage } from '../../src/shared/planStorage'
import { batch, log } from './leveldbFiles'

/** A local storage as a page sees it. */
function storage(entries: Record<string, string> = {}) {
  const map = new Map(Object.entries(entries))
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, String(v)),
  }
}

/** A page that runs scripts against `local`, as the hidden window does once it loads a page of Orbit's scheme. */
function fakePage(local: ReturnType<typeof storage>, fail: { load?: boolean; run?: boolean } = {}) {
  const page: StoragePage & { closed: number; loads: string[] } = {
    closed: 0,
    loads: [],
    load: async (url) => {
      if (fail.load) throw new Error('ERR_FILE_NOT_FOUND')
      page.loads.push(url)
    },
    run: async (script) => {
      if (fail.run) throw new Error('its page process ended (crashed)')
      return runInNewContext(script, { localStorage: local })
    },
    close: () => void page.closed++,
  }
  return page
}

/** A local storage database key or value as Chromium writes one: 1 then Latin-1, or 0 then UTF-16LE. */
const latin1 = (s: string) => `\u0001${s}`
const utf16 = (s: string) => `\u0000${Buffer.from(s, 'utf16le').toString('latin1')}`
const fileKey = (k: string) => `_file://\u0000${latin1(k)}`

describe('the file: origin’s entries in Chromium’s local storage database', () => {
  it('decodes keys and values in both encodings, and leaves out every other origin and record', () => {
    const db = new Map(
      Object.entries({
        VERSION: '1',
        'META:file://': 'x',
        'METAACCESS:file://': 'x',
        [fileKey('orbit.terminal.height')]: latin1('312'),
        [fileKey('orbit.composer.sent')]: utf16('["résumé", "日本語", "🚀"]'),
        [`_file://\u0000${utf16('ключ')}`]: latin1('v'),
        '_https://example.com\u0000\u0001other': latin1('not ours'),
        [fileKey('broken')]: '\u0002?',
      }).map(([k, v]) => [k, Buffer.from(v, 'latin1')]),
    )
    expect(fileOriginEntries(db)).toEqual([
      ['orbit.terminal.height', '312'],
      ['orbit.composer.sent', '["résumé", "日本語", "🚀"]'],
      ['ключ', 'v'],
    ])
  })
})

describe('writing the entries on Orbit’s scheme', () => {
  it('writes what the origin lacks, keeps what it holds, and closes the page', async () => {
    const local = storage({ a: 'new' })
    const page = fakePage(local)
    const entries: [string, string][] = [['a', 'old'], ['b', 'old b'], ['quote "and" \u2028 line', 'v\u2029']]
    expect(await writeLocalStorage(page, entries, 'orbit-app://orbit/assets/index-abc.css')).toBe(2)
    expect(Object.fromEntries(local.map)).toEqual({ a: 'new', b: 'old b', 'quote "and" \u2028 line': 'v\u2029' })
    expect(page.loads).toEqual(['orbit-app://orbit/assets/index-abc.css'])
    expect(page.closed).toBe(1)
  })

  it('closes the page when its load or script fails, and rejects with why', async () => {
    const failedLoad = fakePage(storage(), { load: true })
    await expect(writeLocalStorage(failedLoad, [['a', '1']], 'orbit-app://orbit/x.css')).rejects.toThrow('ERR_FILE_NOT_FOUND')
    expect(failedLoad.closed).toBe(1)
    const crashed = fakePage(storage(), { run: true })
    await expect(writeLocalStorage(crashed, [['a', '1']], 'orbit-app://orbit/x.css')).rejects.toThrow('page process ended')
    expect(crashed.closed).toBe(1)
  })
})

const dirs: string[] = []
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))
function folders(logRecords: Buffer[] | null) {
  const base = mkdtempSync(join(tmpdir(), 'orbit-carry-'))
  dirs.push(base)
  mkdirSync(join(base, 'renderer', 'assets'), { recursive: true })
  writeFileSync(join(base, 'renderer', 'assets', 'index-abc.js'), '')
  writeFileSync(join(base, 'renderer', 'assets', 'index-abc.css'), '')
  const storageDir = join(base, 'Local Storage', 'leveldb')
  if (logRecords) {
    mkdirSync(storageDir, { recursive: true })
    writeFileSync(join(storageDir, '000003.log'), log(logRecords))
  }
  return { renderer: join(base, 'renderer'), userData: base }
}

it('reads a saved view with the app window closed and always disposes the storage page', async () => {
  const { renderer } = folders(null)
  const saved = storage({ 'orbit.plan.day.v1': 'fixture' })
  const page = fakePage(saved)
  const read = () => readSavedView(renderer, "localStorage.getItem('orbit.plan.day.v1')", () => page)
  expect(await read()).toBe('fixture')
  expect(page.loads).toEqual(['orbit-app://orbit/assets/index-abc.css'])
  expect(page.closed).toBe(1)
  const failed = fakePage(saved, { run: true })
  await expect(readSavedView(renderer, 'unused', () => failed)).rejects.toThrow('crashed')
  expect(failed.closed).toBe(1)
})

describe('carrying the page’s local storage to Orbit’s scheme', () => {
  it('reads the old origin’s entries from disk and writes them on a stylesheet of the built page', async () => {
    const { renderer, userData } = folders([
      batch(1, [[fileKey('orbit.board.host'), latin1('codex')], [fileKey('orbit.tmp'), latin1('x')], ['VERSION', '1']]),
      batch(4, [[fileKey('orbit.tmp'), null], [fileKey('orbit.terminal.height'), latin1('280')]]),
    ])
    const local = storage({ 'orbit.board.host': 'claude' })
    const page = fakePage(local)
    expect(await carryToAppScheme(renderer, userData, false, vi.fn(), () => page)).toEqual({ written: 1, complete: true })
    expect(page.loads).toEqual(['orbit-app://orbit/assets/index-abc.css'])
    expect(Object.fromEntries(local.map)).toEqual({ 'orbit.board.host': 'claude', 'orbit.terminal.height': '280' })
  })

  it('opens no page when there is nothing to carry', async () => {
    const page = vi.fn(() => fakePage(storage()))
    for (const empty of [folders(null), folders([batch(1, [['VERSION', '1']])])]) {
      expect(await carryToAppScheme(empty.renderer, empty.userData, false, vi.fn(), page)).toEqual({ written: 0, complete: true })
    }
    expect(page).not.toHaveBeenCalled()
  })

  it('fails on a storage file it cannot read, so it is tried again, and carries the rest only on its last attempt', async () => {
    const { renderer, userData } = folders([batch(1, [[fileKey('orbit.terminal.height'), latin1('280')]])])
    writeFileSync(join(userData, 'Local Storage', 'leveldb', '000005.ldb'), 'not a table')
    const local = storage()
    const log = vi.fn()
    const page = vi.fn(() => fakePage(local))
    await expect(carryToAppScheme(renderer, userData, false, log, page)).rejects.toThrow('1 saved page file could not be read')
    expect(page).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledWith('[orbit] a saved page file could not be read for the carry (000005.ldb): leveldb: not a table')
    expect(await carryToAppScheme(renderer, userData, true, log, page)).toEqual({ written: 1, complete: false })
    expect(local.map.get('orbit.terminal.height')).toBe('280')
  })

  it('carries once, noting it beside the profile, and never rejects', async () => {
    const { userData } = folders(null)
    const log = vi.fn()
    const carry = vi.fn(async () => ({ written: 4, complete: true }))
    await expect(carryOnce(userData, carry, log)).resolves.toBe('complete')
    await expect(carryOnce(userData, carry, log)).resolves.toBe('complete')
    expect(carry).toHaveBeenCalledTimes(1)
    expect(readFileSync(carriedMarker(userData), 'utf8')).toMatch(/^carried-v2 4 \S+\n$/)
    expect(log).toHaveBeenCalledWith("[orbit] carried 4 saved page entries to Orbit's own scheme")
  })

  it('tries again after a failure, and gives up after the last attempt so a failure that repeats stops costing launches', async () => {
    const { userData } = folders(null)
    const log = vi.fn()
    const failing = vi.fn(async () => Promise.reject(new Error('its window\nclosed')))
    for (let i = 0; i < CARRY_ATTEMPTS + 2; i++) {
      await expect(carryOnce(userData, failing, log)).resolves.toBe(i < CARRY_ATTEMPTS - 1 ? 'retry' : 'incomplete')
    }
    // Only the last attempt is told it is the last.
    expect(failing.mock.calls).toEqual([...Array(CARRY_ATTEMPTS - 1).fill([false]), [true]])
    expect(log.mock.calls.map(([m]) => (m as string).includes('trying again next launch'))).toEqual([...Array(CARRY_ATTEMPTS - 1).fill(true), false])
    expect(log.mock.calls.at(-1)![0]).toContain('giving up: its window')
    expect(readFileSync(carriedMarker(userData), 'utf8').trimEnd().split('\n')).toHaveLength(CARRY_ATTEMPTS)
    expect(existsSync(carriedMarker(userData))).toBe(true)

    // A failure, then a success: done, never tried again.
    const other = folders(null).userData
    const flaky = vi.fn().mockRejectedValueOnce(new Error('its page process ended (crashed)')).mockResolvedValue({ written: 2, complete: true })
    await expect(carryOnce(other, flaky, vi.fn())).resolves.toBe('retry')
    for (let i = 0; i < 3; i++) await expect(carryOnce(other, flaky, vi.fn())).resolves.toBe('complete')
    expect(flaky.mock.calls).toEqual([[false], [false]])
  })

  it('rechecks a missing Plan from an older carry without replaying other deleted settings', async () => {
    const day = JSON.stringify(emptyDayStorage())
    const { userData } = folders([batch(1, [[fileKey(dayStorageKey), latin1(day)]])])
    writeFileSync(carriedMarker(userData), 'failed: temporary\nfailed: temporary\ncarried 0 old\n')
    const carry = vi.fn()
    expect(await carryOnce(userData, carry, vi.fn())).toBe('legacy')
    expect(carry).not.toHaveBeenCalled()
    expect(legacyPageValue(userData, dayStorageKey)).toBe(day)
    expect(legacyPageValue(userData, 'absent')).toBeNull()
    writeFileSync(join(userData, 'Local Storage', 'leveldb', '000005.ldb'), 'not a table')
    expect(() => legacyPageValue(userData, dayStorageKey)).toThrow('could not be verified')
  })

  it('keeps a final partial carry distinguishable from a complete carry on later launches', async () => {
    const { userData } = folders(null)
    writeFileSync(carriedMarker(userData), 'failed: temporary\n'.repeat(CARRY_ATTEMPTS - 1))
    const carry = vi.fn(async () => ({ written: 2, complete: false }))
    await expect(carryOnce(userData, carry, vi.fn())).resolves.toBe('incomplete')
    await expect(carryOnce(userData, carry, vi.fn())).resolves.toBe('incomplete')
    expect(carry).toHaveBeenCalledExactlyOnceWith(true)
    expect(readFileSync(carriedMarker(userData), 'utf8')).toMatch(/\npartial 2 \S+\n$/)
  })
})

it('defers Plan on a failed file-origin carry, then prepares it with the window closed after the next launch', async () => {
  const legacy = { ...emptyDayStorage(), adHoc: [{ id: 'fixture-meeting', title: 'Synthetic meeting', start: 100, end: 200, kind: 'adhoc', evidence: [] }] }
  const { renderer, userData } = folders([batch(1, [[fileKey(dayStorageKey), latin1(JSON.stringify(legacy))]])])
  const badFile = join(userData, 'Local Storage', 'leveldb', '000005.ldb')
  writeFileSync(badFile, 'not a table')
  const local = storage()
  const db = openDb(':memory:')
  onTestFinished(() => db.close())
  const page = vi.fn(() => fakePage(local))
  const launch = async () => {
    const carry = await carryOnce(userData, last => carryToAppScheme(renderer, userData, last, vi.fn(), page), vi.fn())
    return planDayAccess(db, async () => ({
      value: await readSavedView(renderer, `localStorage.getItem(${JSON.stringify(dayStorageKey)})`, page), absenceVerified: carry === 'complete',
    }))
  }

  const first = await launch()
  await expect(first.read()).rejects.toThrow('could not be verified')
  expect(readPlanDay(db)).toBeNull()
  rmSync(badFile)

  const next = await launch()
  expect(readPlanDay(db)).toBeNull()
  await next.prepare()
  expect(readPlanDay(db)).toEqual({ revision: 1, data: legacy })
  expect(page).toHaveBeenCalledTimes(3)
  expect(page.mock.results.map(({ value }) => value.closed)).toEqual([1, 1, 1])

  const reads = vi.spyOn(StatementSync.prototype, 'get')
  try {
    await next.prepare()
    expect(reads.mock.instances.map(statement => (statement as StatementSync).sourceSQL)).toEqual(['SELECT 1 FROM plan_day WHERE id = 1'])
    expect(page).toHaveBeenCalledTimes(3)
  } finally { reads.mockRestore() }
})

it('only initializes an empty Plan after a verified absence, sharing a pending read with background preparation', async () => {
  const db = openDb(':memory:')
  onTestFinished(() => db.close())
  const read = vi.fn(async () => ({ value: null, absenceVerified: true }))
  const plan = planDayAccess(db, read)
  const [value] = await Promise.all([plan.read(), plan.prepare()])
  expect(value).toEqual({ revision: 1, data: emptyDayStorage() })
  expect(read).toHaveBeenCalledTimes(1)
})
