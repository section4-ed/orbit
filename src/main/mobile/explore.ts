import { createHmac, randomBytes } from 'node:crypto'
import { toUSVString } from 'node:util'
import { Worker } from 'node:worker_threads'
import { PLUGIN_CONTEXT } from '../../shared/orbitContext'
import { authoredText } from '../../shared/search'
import type { Run } from '../../shared/types'
import type { DatabaseSync } from 'node:sqlite'
import { stmt } from '../store/db'
import type { MobileDeps } from './run'
import { artifacts, excerpt, recordedText, toolLabel } from './exploreArtifacts'
import { instructionColumn, messageDetail, mobileText } from './message'

const key = randomBytes(32)
export const exploreDenied = { status: 'denied' }
export const exploreLocked = { status: 'locked' }
const stale = { status: 'stale' }
const unavailable = { status: 'unavailable' }

export function exploreRequest(raw: Record<string, unknown>) {
  return Object.entries(raw).every(([field, value]) =>
    field === 'includeDone' || (raw.action === 'search' && field === 'includeCopilot') ? value === true :
    ['action', 'session', 'text', 'generation', 'project'].includes(field) &&
    typeof value === 'string' && value.length <= 1024) &&
    Buffer.byteLength(JSON.stringify(raw)) <= 8192
}

export type MobileState = 'working' | 'needsYou' | 'failed' | 'idle'
interface SearchSession {
  id: string
  session: string
  project: string
  title: string
  folder: string
  liveRun: () => Run | undefined
  liveState: (run: Run) => MobileState | undefined
}

export function mobileSearchScope(sessions: SearchSession[]) {
  const byID = new Map(sessions.map(entry => [entry.id, entry]))
  const projects = new Map(sessions.map(entry => [entry.project, entry]))
  return { key: randomBytes(16).toString('base64url'), sessions, byID, projects, runs: [...byID.keys()] }
}

type MobileSearchScope = ReturnType<typeof mobileSearchScope>

export function cursor(scope: unknown, ...values: number[]) {
  const data = values.join('.')
  const mac = createHmac('sha256', key).update(JSON.stringify([scope, data])).digest('base64url')
  return data + '.' + mac
}

export function decodeCursor(scope: unknown, token: unknown, count: number) {
  if (typeof token !== 'string' || token.length > 150) return
  const values = token.split('.').slice(0, -1).map(Number)
  if (values.length !== count || values.some(n => !Number.isSafeInteger(n) || n < 0)) return
  if (cursor(scope, ...values) === token) return values
}

// Measure the JSON handed to the gateway after serializing the nested payload.
// Quotes, backslashes, control characters and multibyte text all count.
function result(payload: object): { status: string; explore?: string } {
  const response = { status: 'ok', explore: JSON.stringify(payload) }
  return Buffer.byteLength(JSON.stringify(response)) <= 64_000 ? response : unavailable
}

function page<T>(groups: Iterable<{ item: T; next: string }>, continuation?: string, reverse = false) {
  const items: T[] = []
  let next: string | undefined
  const finish = (next?: string) => result({ items: reverse ? items.reverse() : items, next })
  for (const entry of groups) {
    if (items.length === 18) return finish(next)
    items.push(entry.item)
    if (result({ items, next: entry.next }).status !== 'ok') {
      items.pop()
      return items.length ? finish(next) : unavailable
    }
    next = entry.next
  }
  return finish(continuation)
}

interface EventRow {
  seq: number
  at: number
  type: string
  payload: string
}

const messageFilter = `type = 'message' AND json_extract(payload, '$.role') IN ('user','assistant')
  AND (length(json_extract(payload, '$.text')) > 0 OR json_array_length(payload, '$.images') > 0)`

function* history(
  deps: MobileDeps, run: string, scope: unknown, before: number, end: number,
) {
  const rows = stmt(deps.db, `SELECT seq, at, json_extract(payload, '$.role') AS role,
      json_extract(payload, '$.text') AS text, json_array_length(payload, '$.images') AS images,
      json_extract(payload, '$.composerRequest') AS composerRequest,
      json_extract(payload, '$.requiresFreshInputs') AS requiresFreshInputs, ${instructionColumn}
    FROM events WHERE run_id = ? AND seq <= ? AND ${messageFilter} ORDER BY seq DESC LIMIT 19`).iterate(run, before)
  for (const row of rows) {
    const { seq, at, role, images } = row as { seq: number; at: number; role: string; images: number | null }
    const text = recordedText(mobileText({
      role: role as 'assistant' | 'user', text: typeof row.text === 'string' ? row.text : '',
      composerRequest: typeof row.composerRequest === 'string' ? row.composerRequest : undefined,
      requiresFreshInputs: row.requiresFreshInputs ? true : undefined,
    }, row.first))
    let stop = seq === before && end > 0 ? Math.min(end, text.length) : text.length
    do {
      let start = Math.max(0, stop - 4000)
      if (start && /[\uDC00-\uDFFF]/.test(text[start]!)) start--
      const part = start > 0 || stop < text.length
      const detail = !part && role === 'assistant' && messageDetail(role, text, undefined)
      yield {
        item: {
          id: seq + ':' + stop, at, role, text: text.slice(start, stop),
          ...(part ? { part: true } : {}),
          ...(detail && Buffer.byteLength(JSON.stringify(detail)) <= 4000 ? { detail } : {}),
          ...(images && stop === text.length ? { attachments: images } : {}),
        },
        next: start ? cursor(scope, seq, start) : cursor(scope, seq - 1, 0),
      }
      stop = start
    } while (stop)
  }
}


function* activity(deps: MobileDeps, run: Run) {
  const rows = stmt(deps.db, `SELECT seq, at, type, payload FROM events WHERE run_id = ?
    AND type IN ('tool.started','thought','files.written','turn.started','turn.completed','run.failed')
    AND json_extract(payload, '$.historical') IS NULL ORDER BY seq DESC LIMIT 18`).iterate(run.id)
  for (const row of rows as Iterable<unknown> as Iterable<EventRow>) {
    const event = JSON.parse(row.payload)
    const changes = artifacts(run.folder, row.type, event)
    switch (row.type) {
      case 'tool.started': yield { ...activityRow(row), title: toolLabel(event.name), paths: changes.map(file => file.title) }; break
      case 'thought': yield { ...activityRow(row), title: 'Progress', text: excerpt(recordedText(String(event.text ?? '')), 600) }; break
      case 'files.written': yield { ...activityRow(row), title: 'Files changed', paths: changes.map(file => file.title) }; break
      case 'turn.started': yield { ...activityRow(row), title: 'Turn started' }; break
      case 'turn.completed': yield { ...activityRow(row), title: 'Turn completed' }; break
      case 'run.failed': yield { ...activityRow(row), title: 'Turn failed' }; break
    }
  }
}

const activityRow = (row: EventRow) => ({ id: String(row.seq), at: row.at })

const fileEvents = `type IN ('tool.started','files.written') AND json_array_length(payload, '$.paths') > 0 OR
  type = 'message' AND json_extract(payload, '$.role') = 'assistant' AND (
    instr(json_extract(payload, '$.text'), '\`\`\`') OR instr(json_extract(payload, '$.text'), '~~~') OR
    instr(json_extract(payload, '$.text'), 'data:image/')
  )`

// Avoid materializing attachments or entire recorded messages for file discovery.
const artifactFields = `CASE WHEN type = 'message'
  THEN json_object('role', json_extract(payload, '$.role'), 'text', substr(json_extract(payload, '$.text'), 1, 160000))
  ELSE json_object('paths', json_extract(payload, '$.paths')) END AS payload`

function filePage(deps: MobileDeps, run: Run, session: string, scope: unknown, before: number, index: number) {
  const rows = stmt(deps.db, `SELECT seq, at, type, ${artifactFields} FROM events
    WHERE run_id = ? AND seq <= ? AND (${fileEvents}) ORDER BY seq DESC LIMIT 25`).all(run.id, before) as unknown as EventRow[]
  const older = rows.length === 25 ? rows.pop() : undefined
  function* entries() {
    for (const row of rows) {
      const found = artifacts(run.folder, row.type, JSON.parse(row.payload))
      for (let i = row.seq === before ? index : 0; i < found.length; i++) {
        const { kind, title, content } = found[i]!
        yield {
          item: { id: row.seq + ':' + i, at: row.at, kind, title, previewID: content ? cursor([session, 'preview'], row.seq, i) : undefined },
          next: cursor(scope, row.seq, i + 1),
        }
      }
    }
  }
  return page(entries(), older && cursor(scope, older.seq, 0))
}

export function mobileExplore(deps: MobileDeps, run: Run, session: string, state: MobileState, raw: Record<string, unknown>) {
  const scope = [session, raw.text]
  const { generation } = raw
  if (raw.project !== undefined) return exploreDenied
  if (raw.text === 'history') {
    const position = generation === undefined ? [Number.MAX_SAFE_INTEGER, 0] : decodeCursor(scope, generation, 2)
    if (!position) return stale
    return page(history(deps, run.id, scope, position[0]!, position[1]!), undefined, true)
  }
  if (raw.text === 'activity' && generation === undefined) {
    const items = [...activity(deps, run)]
    while (items.length) {
      const response = result({ state, items })
      if (response.status === 'ok') return response
      items.pop()
    }
    return result({ state, items })
  }
  if (raw.text === 'files') {
    const position = generation === undefined ? [Number.MAX_SAFE_INTEGER, 0] : decodeCursor(scope, generation, 2)
    return position ? filePage(deps, run, session, scope, position[0]!, position[1]!) : stale
  }
  if (raw.text === 'preview') {
    const position = decodeCursor(scope, generation, 2)
    if (!position) return stale
    const row = stmt(deps.db, `SELECT type, ${artifactFields} FROM events WHERE run_id = ? AND seq = ?`).get(run.id, position[0]!)
    const file = row && artifacts(run.folder, String(row.type), JSON.parse(String(row.payload)))[position[1]!]
    return file?.content ? result({ preview: file }) : unavailable
  }
  return exploreDenied
}

const normalized = (text: string) => toUSVString(text).toLowerCase()

interface MessageHit {
  rowid: number
  run: string
  seq: number
  at: number
  snippet: string
  end: number
}

interface SearchBatch {
  hits: MessageHit[]
  before?: number
}

// The worker owns a short-lived read-only connection and reads only this
// batch. The rowid range uses the table's index in reverse order. The text
// filter runs after the candidate limit, so sparse matches cannot defeat it.
const searchWorkerSource = String.raw`
  const { DatabaseSync } = require('node:sqlite')
  const { toUSVString } = require('node:util')
  const { parentPort } = require('node:worker_threads')

  const selectText = (${authoredText.toString()})
  const banner = ${JSON.stringify(PLUGIN_CONTEXT)}
  let eligible
  function scan({ file, query, before, runs, stopped }) {
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      if (runs) eligible = new Set(runs)
      const keys = db.prepare('SELECT rowid, run_id, type FROM events WHERE rowid < ? ORDER BY rowid DESC LIMIT 1025')
      const read = db.prepare('SELECT seq, at, payload, ${instructionColumn} FROM events WHERE rowid = ?')
      const hits = []
      let last
      let count = 0
      let units = 0
      for (const key of keys.iterate(before)) {
        if (Atomics.load(stopped, 0)) return null
        if (count++ === 1024) return { hits, before: last }
        last = key.rowid
        if (key.type !== 'message' || !eligible.has(key.run_id)) continue
        const row = read.get(key.rowid)
        if (!row) continue
        const event = JSON.parse(row.payload)
        if ((event.role !== 'user' && event.role !== 'assistant') || typeof event.text !== 'string') continue
        units += event.text.length
        // Match and render the same local-path and embedded-image replacements
        // as recordedText. Raw payloads never cross back to the app.
        const text = toUSVString(selectText(event, row.first, banner))
          .replace(/!\[[^\]\n]*\]\(data:image\/[^\s)]+\)/gi, '[Embedded image]')
          .replace(/file:\/\/[^\s"'<>\x60)]+|(?<![\w/:])(?:~\/|\/(?!\/))[^\s"'<>\x60)]+/g, '[local path]')
        const match = text.toLowerCase().indexOf(query)
        if (match >= 0) {
          const start = Math.max(0, match - 90)
          let end = Math.min(text.length, match + query.length + 100)
          if (/[\uDC00-\uDFFF]/.test(text[end] ?? '')) end++
          const preview = toUSVString(text.slice(start, start + 320))
          const snippet = (start ? '…' : '') + preview + (text.length > start + 320 ? '…' : '')
          hits.push({ rowid: key.rowid, run: key.run_id, seq: row.seq, at: row.at, snippet, end })
        }
        if (hits.length === 18 || units >= 2_000_000) return { hits, before: last }
      }
      return { hits }
    } finally {
      db.close()
    }
  }

  parentPort.on('message', request => {
    try { parentPort.postMessage(scan(request)) }
    catch { parentPort.postMessage(null) }
  })
`

// The host shares one batch worker. Each connection owns its own current page
// and cancels at row boundaries without waiting for the worker to exit.
let searchWorker: Worker | undefined
let workerRuns: string[] | undefined
let inFlight: Promise<SearchBatch | null> | undefined
let completeSearch: ((batch: SearchBatch | null) => void) | undefined

async function searchBatch(file: string, query: string, before: number, runs: string[], stopped: Int32Array) {
  while (inFlight && !Atomics.load(stopped, 0)) await inFlight
  if (Atomics.load(stopped, 0)) return null
  try {
    if (!searchWorker) {
      const worker = new Worker(searchWorkerSource, { eval: true, execArgv: [] })
      searchWorker = worker
      workerRuns = undefined
      worker.on('message', (batch: SearchBatch | null) => {
        if (searchWorker === worker) completeSearch?.(batch)
      })
      const exited = () => {
        if (searchWorker !== worker) return
        searchWorker = undefined
        workerRuns = undefined
        completeSearch?.(null)
      }
      worker.on('error', exited)
      worker.on('exit', exited)
      worker.unref()
    }
    const batch = new Promise<SearchBatch | null>(resolve => {
      completeSearch = result => {
        inFlight = undefined
        completeSearch = undefined
        resolve(result)
      }
    })
    inFlight = batch
    searchWorker.postMessage({ file, query, before, stopped, runs: workerRuns === runs ? undefined : runs })
    workerRuns = runs
    return batch
  } catch {
    workerRuns = undefined
    completeSearch?.(null)
    return null
  }
}

function prepareSearch(view: MobileSearchScope, query: string, project: unknown) {
  const scope = [view.key, query, project]
  const metadata = [
    ...(!project ? [...view.projects.values()].filter(({ folder }) => normalized(folder).includes(query))
      .map(entry => ({ kind: 'project' as const, entry })) : []),
    ...view.sessions.filter(({ title, folder }) => normalized(title).includes(query) || normalized(folder).includes(query))
      .map(entry => ({ kind: 'session' as const, entry })),
  ]
  return { view, query, project, scope, metadata }
}

type SearchJob = {
  ceiling: number
  before: number
  pending: string
  stopped?: Int32Array
  timer?: ReturnType<typeof setTimeout>
  failed?: true
}

const searchCancellations = new WeakMap<DatabaseSync, Set<() => void>>()
const searchLeaseMs = 2_000

export function cancelMobileSearch(db: DatabaseSync) {
  for (const cancel of searchCancellations.get(db) ?? []) cancel()
}

export function mobileSearch(db: DatabaseSync) {
  let search: ReturnType<typeof prepareSearch> | undefined
  let job: SearchJob | undefined
  const pages = new Map<number, SearchBatch>()

  function pause(pending: SearchJob) {
    clearTimeout(pending.timer)
    pending.timer = undefined
    if (pending.stopped) Atomics.store(pending.stopped, 0, 1)
    pending.stopped = undefined
  }

  function stopJob() {
    if (!job) return
    pause(job)
    job = undefined
  }

  function cancel() {
    stopJob()
    search = undefined
    pages.clear()
    searchCancellations.get(db)?.delete(cancel)
  }

  function renew(pending: SearchJob) {
    clearTimeout(pending.timer)
    // Phone backgrounding closes the client, which has no persistent request
    // stream. Stop scanning after a missing poll, but keep the last continuation
    // so an authorized slow client can resume at the last completed batch.
    pending.timer = setTimeout(() => pause(pending), searchLeaseMs).unref()
  }

  async function advance(pending: SearchJob, stopped: Int32Array, current: () => boolean, prepared: ReturnType<typeof prepareSearch>) {
    const file = db.location()
    let batch: SearchBatch | null = null
    if (file) {
      do {
        batch = await searchBatch(file, prepared.query, pending.before, prepared.view.runs, stopped)
        if (job !== pending || pending.stopped !== stopped) return
        if (!current()) {
          cancel()
          return
        }
        if (!batch?.before || batch.hits.length) break
        pending.before = batch.before
      } while (true)
    }
    clearTimeout(pending.timer)
    pending.timer = undefined
    if (batch) {
      pages.set(pending.ceiling, batch)
      if (pages.size > 8) pages.delete(pages.keys().next().value!)
    } else pending.failed = true
  }

  function read(raw: Record<string, unknown>, scopeFor: (project?: string) => { view: MobileSearchScope; current: () => boolean }) {
    const { text, generation } = raw
    const project = typeof raw.project === 'string' ? raw.project : undefined
    if (typeof text !== 'string' || text.length > 256 || text.includes('\0')) return exploreDenied
    const query = normalized(text.trim())
    if (!query && !project) return exploreDenied
    if (typeof generation === 'string' && !generation.includes('.') &&
        (generation !== job?.pending || search?.query !== query || search.project !== project)) return stale
    const { view, current } = scopeFor(project)
    if (search && search.project === project && search.view !== view) cancel()
    const position = generation === undefined ? [0, 0] :
      job && generation === job.pending && search?.query === query && search.project === project
        ? [search.metadata.length, job.ceiling]
        : decodeCursor([view.key, query, project], generation, 2)
    if (!position) return stale
    if (!search || search.query !== query || search.project !== project) {
      cancel()
      search = prepareSearch(view, query, project)
    } else if (generation === undefined) {
      // A refresh retires its pending token. Completed pages are already keyed by the event ceiling.
      stopJob()
    }
    if (!current()) {
      cancel()
      return stale
    }
    const { scope, metadata } = search
    const { runs } = view
    if (project !== undefined && !runs.length) return unavailable
    const [index, before] = position as [number, number]
    const hasHistory = query.length > 0 && runs.length > 0
    const liveRuns = new Map<string, Run | undefined>()
    const states = new Map<string, MobileState | undefined>()
    let inaccessible = false
    function liveRun(entry: SearchSession) {
      if (!liveRuns.has(entry.id)) liveRuns.set(entry.id, entry.liveRun())
      const run = liveRuns.get(entry.id)
      if (!run) inaccessible = true
      return run
    }
    function state(entry: SearchSession) {
      if (!states.has(entry.id)) {
        const run = liveRun(entry)
        states.set(entry.id, run && entry.liveState(run))
      }
      const value = states.get(entry.id)
      if (!value) inaccessible = true
      return value
    }
    function* titles() {
      for (let i = index; i < metadata.length; i++) {
        const { entry, kind } = metadata[i]!
        const { session, title, folder, project } = entry
        const live = kind === 'session' ? state(entry) : undefined
        if (kind === 'session' ? !live : !liveRun(entry)) return
        yield {
          item: kind === 'project' ? { id: 'p:' + project, kind, title: folder, project } :
            { id: 's:' + session, kind, session, title, folder, state: live },
          next: cursor(scope, i + 1, 0),
        }
      }
    }
    if (index < metadata.length) {
      const response = page(titles(), hasHistory ? cursor(scope, metadata.length, 0) : undefined)
      if (!inaccessible) return response
      cancel()
      return stale
    }
    if (!hasHistory) return result({ items: [] })
    const ceiling = before || Number(stmt(db, 'SELECT max(rowid) AS latest FROM events').get()?.latest ?? 0) + 1
    const batch = pages.get(ceiling)
    if (batch === undefined) {
      if (job?.ceiling !== ceiling) {
        stopJob()
        job = { ceiling, before: ceiling, pending: randomBytes(16).toString('base64url') }
        let active = searchCancellations.get(db)
        if (!active) searchCancellations.set(db, active = new Set())
        active.add(cancel)
      }
      if (job.failed) {
        stopJob()
        return { status: 'failed' }
      }
      if (!job.stopped) {
        const pending = job
        const stopped = new Int32Array(new SharedArrayBuffer(4))
        pending.stopped = stopped
        void advance(pending, stopped, current, search).catch(() => {
          if (job === pending && job.stopped === stopped) {
            pause(pending)
            pending.failed = true
          }
        })
      }
      renew(job)
      return result({ items: [], next: job.pending })
    }
    const matches = batch.hits.flatMap(hit => {
      const entry = view.byID.get(hit.run)
      const live = entry && state(entry)
      if (!entry || !live) return []
      return [{
        item: { id: 'm:' + entry.session + ':' + hit.seq, kind: 'message', session: entry.session, title: entry.title,
          folder: entry.folder, state: live, snippet: hit.snippet, at: hit.at,
          anchor: cursor([entry.session, 'history'], hit.seq, hit.end) },
        next: cursor(scope, metadata.length, hit.rowid),
      }]
    })
    if (!inaccessible) return page(matches, batch.before ? cursor(scope, metadata.length, batch.before) : undefined)
    cancel()
    return stale
  }

  return { read, cancel }
}
