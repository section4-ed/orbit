import { appendFileSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { BrowserWindow } from 'electron'
import { errorMessage } from '../shared/errors'
import { APP_ORIGIN } from './appScheme'
import { readLevelDb } from './leveldb'

/**
 * The file, in Electron's userData folder beside the storage it speaks for, that records each attempt to carry the
 * page's local storage to Orbit's scheme, one line each. Builds before the scheme loaded the page from a file: URL, and
 * local storage is kept per origin, so what the page kept there (prompt history, where a thread was left off, the
 * terminal's height, the board's host filter) would be lost with the move.
 */
export const carriedMarker = (userData: string): string => join(userData, 'Orbit page storage carried')

/** Launches that try the carry before it is given up: a failure that keeps repeating must not slow every launch. */
export const CARRY_ATTEMPTS = 3

export type CarryOutcome = 'complete' | 'retry' | 'incomplete' | 'legacy'
type CarryResult = { written: number; complete: boolean }

/** How Chromium keys an entry of the file: origin's local storage: `_`, the origin, a NUL, then the entry's key. */
const FILE_ORIGIN_PREFIX = Buffer.from('_file://\u0000', 'latin1')

/** A string as Chromium stores one in local storage: a 1 then Latin-1, or a 0 then UTF-16LE. */
function storedString(bytes: Buffer): string | null {
  if (bytes[0] === 1) return bytes.subarray(1).toString('latin1')
  if (bytes[0] === 0 && bytes.length % 2 === 1) return bytes.subarray(1).toString('utf16le')
  return null
}

/**
 * The entries the file: origin's local storage holds, from the keys and values of Chromium's local storage database
 * (readLevelDb). With the file privileges fuse off, no page can read them any more: a file: page has an opaque origin.
 */
export function fileOriginEntries(db: ReadonlyMap<string, Buffer>): [string, string][] {
  const entries: [string, string][] = []
  for (const [id, value] of db) {
    const key = Buffer.from(id, 'latin1')
    if (!key.subarray(0, FILE_ORIGIN_PREFIX.length).equals(FILE_ORIGIN_PREFIX)) continue
    const name = storedString(key.subarray(FILE_ORIGIN_PREFIX.length))
    const text = storedString(value)
    if (name !== null && text !== null) entries.push([name, text])
  }
  return entries
}

// Earlier markers did not distinguish a complete read from a partial final carry. Only recheck
// the requested key on first migration. Replaying the whole carry could resurrect deleted settings.
export function legacyPageValue(userData: string, key: string) {
  let skipped = false
  const db = readLevelDb(join(userData, 'Local Storage', 'leveldb'), () => { skipped = true })
  if (skipped) throw new Error('Saved Plan data could not be verified.')
  const prefix = FILE_ORIGIN_PREFIX.toString('latin1')
  const bytes = db.get(prefix + '\x01' + key) ?? db.get(prefix + '\x00' + Buffer.from(key, 'utf16le').toString('latin1'))
  if (!bytes) return null
  const value = storedString(bytes)
  if (value === null) throw new Error('Saved Plan data could not be verified.')
  return value
}

/** A page main loads and runs a script in: a hidden window, in tests a fake. */
export interface StoragePage {
  load(url: string): Promise<void>
  run(script: string): Promise<unknown>
  close(): void
}

/** A script that writes `entries` the origin's local storage does not already hold, and returns how many it wrote. */
const writeStorage = (entries: readonly (readonly [string, string])[]): string =>
  `(() => { let n = 0; for (const [k, v] of ${JSON.stringify(entries)}) if (localStorage.getItem(k) === null) { localStorage.setItem(k, v); n++ } return n })()`

/**
 * Writes `entries` into the local storage of the origin `to` loads in (a file of Orbit's scheme with no script of its
 * own, so nothing of the app runs), keeping any key that origin already holds, and returns how many it wrote. The page
 * is closed however it ends.
 */
export async function writeLocalStorage(page: StoragePage, entries: readonly (readonly [string, string])[], to: string): Promise<number> {
  try {
    await page.load(to)
    const wrote = await page.run(writeStorage(entries))
    if (typeof wrote !== 'number') throw new Error('the copy returned no count')
    return wrote
  } finally {
    page.close()
  }
}

const storageWindows = new WeakSet<BrowserWindow>()
export const isAppWindow = (win: BrowserWindow) => !storageWindows.has(win)

/**
 * A hidden, sandboxed window with no preload, on the default session (where the app's page keeps its storage). Each
 * call settles with the load or script it runs, or fails at once when the window's page process ends, so the carry
 * never waits on a page that is gone.
 */
export function hiddenStoragePage(): StoragePage {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } })
  storageWindows.add(win)
  const gone = new Promise<never>((_resolve, reject) => {
    win.webContents.once('render-process-gone', (_event, details) => reject(new Error(`its page process ended (${details.reason})`)))
    win.once('closed', () => reject(new Error('its window closed')))
  })
  gone.catch(() => {})
  return {
    load: (url) => Promise.race([win.webContents.loadURL(url), gone]),
    run: (script) => Promise.race([win.webContents.executeJavaScript(script) as Promise<unknown>, gone]),
    close: () => {
      if (!win.isDestroyed()) win.destroy()
    },
  }
}

function storageDocument(rendererDir: string): string {
  const sheet = readdirSync(join(rendererDir, 'assets')).find(name => name.endsWith('.css'))
  if (!sheet) throw new Error('the built page has no stylesheet to load')
  return `${APP_ORIGIN}/assets/${encodeURIComponent(sheet)}`
}

/** Read the same app origin without loading the renderer or its preload after the window closes. */
export async function readSavedView(rendererDir: string, script: string, open = hiddenStoragePage) {
  const url = storageDocument(rendererDir)
  const page = open()
  try {
    await page.load(url)
    return await page.run(script)
  } finally { page.close() }
}

/**
 * Carries the file: origin's local storage, read from Chromium's database in `userData` (fileOriginEntries), to Orbit's
 * scheme, where a hidden page on a stylesheet of the built page in `rendererDir` writes it (writeLocalStorage). Returns
 * how many entries it wrote and whether every storage file was readable. Opens no page when there is nothing to carry.
 * An unreadable database file fails the carry for a later retry, so a missing file cannot cause an older value to win.
 * On the final attempt the readable files are carried and the result records the incomplete read.
 */
export async function carryToAppScheme(
  rendererDir: string,
  userData: string,
  lastAttempt: boolean,
  log: (message: string) => void,
  page: () => StoragePage = hiddenStoragePage,
): Promise<CarryResult> {
  let skipped = 0
  const db = readLevelDb(join(userData, 'Local Storage', 'leveldb'), (name, err) => {
    skipped++
    log(`[orbit] a saved page file could not be read for the carry (${name}): ${errorMessage(err)}`)
  })
  if (skipped && !lastAttempt) throw new Error(`${skipped} saved page ${skipped === 1 ? 'file' : 'files'} could not be read`)
  const entries = fileOriginEntries(db)
  if (!entries.length) return { written: 0, complete: skipped === 0 }
  const url = storageDocument(rendererDir)
  return { written: await writeLocalStorage(page(), entries, url), complete: skipped === 0 }
}

/**
 * Runs `carry` (carryToAppScheme, told whether this is its last attempt) unless `userData`'s marker says it was carried
 * or reached its final attempt, and notes the attempt there. The page can load after any outcome. Only a complete
 * carry establishes that a key absent on Orbit's scheme was also absent from the old origin.
 */
export async function carryOnce(userData: string, carry: (lastAttempt: boolean) => Promise<CarryResult>, log: (message: string) => void): Promise<CarryOutcome> {
  const marker = carriedMarker(userData)
  let lines: string[] = []
  try {
    lines = readFileSync(marker, 'utf8').split('\n')
  } catch {
    // No attempt yet.
  }
  const failures = lines.filter((line) => line.startsWith('failed')).length
  if (lines.some((line) => line.startsWith('carried-v2 '))) return 'complete'
  if (lines.some((line) => line.startsWith('carried '))) return 'legacy'
  if (lines.some((line) => line.startsWith('partial ')) || failures >= CARRY_ATTEMPTS) return 'incomplete'
  const last = failures + 1 >= CARRY_ATTEMPTS
  let note: string
  let outcome: CarryOutcome
  try {
    const { written, complete } = await carry(last)
    outcome = complete ? 'complete' : 'incomplete'
    note = `${complete ? 'carried-v2' : 'partial'} ${written}`
    log(`[orbit] carried ${written} saved page ${written === 1 ? 'entry' : 'entries'} to Orbit's own scheme${complete ? '' : ' from readable files'}`)
  } catch (err) {
    outcome = last ? 'incomplete' : 'retry'
    note = `failed: ${errorMessage(err).replace(/\s+/g, ' ')}`
    log(`[orbit] the page's saved entries were not carried to Orbit's own scheme, ${last ? 'giving up' : 'trying again next launch'}: ${errorMessage(err)}`)
  }
  try {
    appendFileSync(marker, `${note} ${new Date().toISOString()}\n`)
  } catch (err) {
    log(`[orbit] the page storage carry was not recorded: ${errorMessage(err)}`)
  }
  return outcome
}
