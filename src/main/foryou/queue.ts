import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { FOR_YOU_ENABLED_AT_KEY } from '../../shared/foryou'
import { PROVIDER_TRAITS } from '../../shared/providerTraits'
import { runDisplayTitle } from '../../shared/runs'
import type { Provider, Run } from '../../shared/types'
import { publishPrivate } from '../automation/dispatch'
import type { AppState } from '../outside/sources/types'
import type { ProviderHistory, ProviderHistoryTurn } from '../providers/types'
import { stmt, transaction } from '../store/sqlite'
import { getMark, type Mark, type NewTodoInput, queueInput, setMark } from '../store/followups'
import { USER_EVENTS, USER_MESSAGE } from '../store/runs'
import { getSetting, setSetting } from '../store/settings'
import { intakeWasOn } from './intakeSettings'
import { readForYouMode } from './settings'

/** A queued turn's answer keeps at most this many characters, from the end (where the outcome usually is). */
export const FINAL_TEXT_MAX = 4_000

/**
 * A turn's key: the first 16 hex characters of SHA-256 over its end time and final answer. Some turns have no id,
 * and Codex keeps whole seconds, so the answer tells apart turns that end in the same second.
 */
export const turnKey = (endedAt: string, assistantFinal: string): string =>
  createHash('sha256').update(`${endedAt}\n${assistantFinal}`).digest('hex').slice(0, 16)

/** The tracked work a history belongs to: an outside session's row or a run, and what a queued item says of it. */
export interface QueueTarget {
  kind: 'session' | 'run'
  /** The external_sessions or runs row that holds the mark. */
  id: string
  provider: Provider
  nativeRef: string
  title: string | null
  folder: string | null
}

/** A run as a queue target, when it has a session to read. */
export const runTarget = (run: Run): QueueTarget | null =>
  run.nativeRef
    ? { kind: 'run', id: run.id, provider: run.provider, nativeRef: run.nativeRef, title: runDisplayTitle(run), folder: run.folder || null }
    : null

/** A tracked outside session (not filed) as a queue target. */
export const sessionTarget = (s: Pick<QueueTarget, 'id' | 'provider' | 'nativeRef' | 'title' | 'folder'>): QueueTarget => ({
  kind: 'session',
  id: s.id,
  provider: s.provider,
  nativeRef: s.nativeRef,
  title: s.title,
  folder: s.folder,
})

/** When Tasks was first on, set now if it never was; the first sighting queues turns that ended since then. */
function enabledAt(db: DatabaseSync): number {
  const stored = Number(getSetting(db, FOR_YOU_ENABLED_AT_KEY))
  if (Number.isFinite(stored) && stored > 0) return stored
  const now = Date.now()
  setSetting(db, FOR_YOU_ENABLED_AT_KEY, String(now))
  return now
}

const eligible = (db: DatabaseSync, { provider, nativeRef }: QueueTarget): boolean =>
  PROVIDER_TRAITS[provider].analyzed &&
  !stmt(db, 'SELECT 1 FROM for_you_session WHERE provider = ? AND native_ref = ?').get(provider, nativeRef)

interface Ending {
  turn: ProviderHistoryTurn & { assistantFinal: string; endedAt: string }
  index: number
  key: string
}

/**
 * The completed turns after the mark, oldest first. Keys are hashed from the newest turn back only until the mark's
 * own turn is reached, so a record with nothing new costs one hash. When the record does not show the mark's turn
 * (it fell out of the read window, an older record landed late, or the mark holds only a time), those that ended
 * after the mark's time; with no mark time (none had completed, or a first sighting), every one.
 */
function endingsAfter(history: ProviderHistory, mark: Mark): Ending[] {
  const after: Ending[] = []
  for (let index = history.turns.length - 1; index >= 0; index--) {
    const t = history.turns[index]!
    if (t.status !== 'completed' || t.assistantFinal === null || t.endedAt === null) continue
    const key = turnKey(t.endedAt, t.assistantFinal)
    if (key === mark.key) return after.reverse()
    after.push({ turn: { ...t, assistantFinal: t.assistantFinal, endedAt: t.endedAt }, index, key })
  }
  after.reverse()
  if (mark.endedAt === null) return after
  const since = Date.parse(mark.endedAt)
  return after.filter((e) => Date.parse(e.turn.endedAt) > since)
}

function markOf(ending: Ending | undefined): Mark {
  return ending ? { key: ending.key, endedAt: ending.turn.endedAt, ...(ending.turn.turnId && { turnId: ending.turn.turnId }) } : NO_MARK
}

/** Older marks and turns completed while Tasks was off have only a time to page back to.
 * A filed run also imports messages, including every turn in the last imported second. */
export function historyThrough(db: DatabaseSync, target: QueueTarget, importedThrough?: number | null) {
  if (target.provider !== 'codex') return
  let mark
  try {
    mark = getMark(db, target)
  } catch {
    // A damaged mark must not block observation. The queue reports the failure after the read.
    return
  }
  return codexBoundary(mark, importedThrough)
}

function codexBoundary(mark: Mark | null | undefined, importedThrough?: number | null): string | number | undefined {
  if (!mark?.endedAt) return
  if (importedThrough == null && mark.turnId) return mark.turnId
  return Math.min(Date.parse(mark.endedAt), importedThrough ?? Infinity)
}

const NO_MARK: Mark = { key: null, endedAt: null }

interface ReadyTurn {
  inputs: NewTodoInput[]
  queuedAt: number
}

interface PendingRunTurn {
  target: QueueTarget
  mark: Mark | undefined
  since: number
  queuedAt: number
  completedAt: number
  seq: number
  expectsAnswer: boolean
  turnId?: string
}

type TurnResult = ReadyTurn | PendingRunTurn

const resultId = (...parts: (string | number)[]): string =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex')

function publishTurn(db: DatabaseSync, id: string, result: TurnResult): void {
  stmt(db, 'INSERT INTO task_turn_results (id, payload) VALUES (?, ?) ON CONFLICT (id) DO NOTHING').run(id, JSON.stringify(result))
  publishPrivate(db, 'session.turn.completed', id, id)
}

/** The mark covers what was seen, including work old enough to skip or observed while Tasks was off. */
function turnInputs(
  db: DatabaseSync, target: QueueTarget, history: ProviderHistory, previous: Mark | undefined, since: number | null,
  observedAt: number, state?: AppState,
) {
  const endings = endingsAfter(history, previous ?? NO_MARK)
  if (previous && !endings.length) return { mark: undefined, inputs: [] }
  const mark = markOf(endings.at(-1))
  if (since === null) return { mark, inputs: [] }
  const fresh = endings.filter(({ turn }) => {
    const at = Date.parse(turn.endedAt)
    return (previous !== undefined || at >= since) && intakeWasOn(db, at, history.precision, observedAt)
  })
  const inputs = fresh.map((ending, index): NewTodoInput => {
    const app = index === fresh.length - 1 && ending.index === history.turns.length - 1 ? state : undefined
    return {
      provider: target.provider,
      native_ref: target.nativeRef,
      turn_key: ending.key,
      session_title: target.title,
      folder: target.folder,
      final_text: ending.turn.assistantFinal.slice(-FINAL_TEXT_MAX),
      app_summary: app?.summary ? JSON.stringify(app.summary) : null,
      wrap_up: app?.wrapUp ?? null,
    }
  })
  return { mark, inputs }
}

/** Publishes confirmed turns from an already-read history in the transaction saving that observation. */
export function publishObservedTurns(db: DatabaseSync, target: QueueTarget, history: ProviderHistory, state?: AppState): void {
  if (!eligible(db, target)) return
  transaction(db, () => {
    const previous = getMark(db, target)
    if (previous === null) return
    const since = readForYouMode(db) === 'off' ? null : enabledAt(db)
    const queuedAt = Date.now()
    const { inputs, mark } = turnInputs(db, target, history, previous, since, queuedAt, state)
    for (const input of inputs) {
      if (stmt(db, 'SELECT 1 FROM todo_inputs WHERE provider = ? AND native_ref = ? AND turn_key = ?')
        .get(input.provider, input.native_ref, input.turn_key)) continue
      publishTurn(db, resultId('observed', input.provider, input.native_ref, input.turn_key), { inputs: [input], queuedAt })
    }
    if (mark) setMark(db, target, mark)
  })
}

/** Marks a freshly started Orbit run before it can receive any provider events. */
export function markNewRun(db: DatabaseSync, run: Run): void {
  if (PROVIDER_TRAITS[run.provider].analyzed) setMark(db, { kind: 'run', id: run.id }, NO_MARK)
}

/** Saves the live turn's read request with its completion, before the provider history can be read asynchronously. */
export function publishRunTurn(
  db: DatabaseSync, run: Run, seq: number, completion: { completedAt?: string; turnId?: string }, expectsAnswer = false,
): void {
  const target = runTarget(run)
  if (!target || !eligible(db, target)) return
  const queuedAt = Date.now()
  if (readForYouMode(db) === 'off') {
    setMark(db, target, { key: null, endedAt: new Date(queuedAt).toISOString() })
    return
  }
  const mark = getMark(db, target)
  if (mark === null) return
  const at = completion.completedAt ? Date.parse(completion.completedAt) : NaN
  const id = resultId('run', run.provider, target.nativeRef, run.id, seq)
  publishTurn(db, id, {
    target, mark, since: enabledAt(db), queuedAt, seq, expectsAnswer, completedAt: Number.isFinite(at) ? at : queuedAt,
    ...(completion.turnId && { turnId: completion.turnId }),
  })
}

type ReadHistory = (provider: Provider, nativeRef: string, through?: string | number) => Promise<ProviderHistory | null>

/** Resolves just this event's provider record before claim. A failed read leaves the reference available for retry. */
export async function prepareTurn(db: DatabaseSync, resultRef: string, readHistory: ReadHistory): Promise<void> {
  const read = stmt(db, 'SELECT payload FROM task_turn_results WHERE id = ?')
  const row = read.get(resultRef) as { payload: string } | undefined
  if (!row) return
  const result = JSON.parse(row.payload) as TurnResult
  if ('inputs' in result) return
  const { target, completedAt, turnId, queuedAt, since, seq, expectsAnswer } = result
  const current = getMark(db, target)
  // Reuse a preceding delivery's mark. Keep the captured mark if observation or an off-mode completion has since
  // advanced it past this event.
  const mark = current?.endedAt && Date.parse(current.endedAt) < completedAt ? current : result.mark
  const through = target.provider === 'codex' ? codexBoundary(mark) : undefined
  const history = through === undefined ? await readHistory(target.provider, target.nativeRef)
    : await readHistory(target.provider, target.nativeRef, through)
  if (!history) throw new Error('The completed turn record is unavailable.')
  const boundary = history.turns.findLastIndex(turn => turnId ? turn.turnId === turnId
    : turn.endedAt !== null && Date.parse(turn.endedAt) <= completedAt)
  const expected = turnId ? history.turns[boundary] : history.turns.at(-1)
  const mayStillBeWriting = expected?.status === 'in_progress' &&
    (expected.startedAt === null || Date.parse(expected.startedAt) <= completedAt)
  if ((turnId && !expected) || mayStillBeWriting) throw new Error('The provider record has not confirmed this turn yet.')
  if (expectsAnswer) {
    const ending = history.turns[boundary]
    if (!ending?.endedAt || ending.assistantFinal === null) throw new Error('The turn answer has not landed in the provider record.')
    if (!turnId) {
      // A stale but readable record can show the preceding turn only. Compare at the provider's time precision.
      const prompt = stmt(db, `SELECT at FROM ${USER_EVENTS} WHERE run_id = ? AND ${USER_MESSAGE}
        AND seq <= ? ORDER BY seq DESC LIMIT 1`).get(target.id, seq) as { at: number } | undefined
      const resolution = history.precision === 's' ? 1_000 : 1
      if (prompt && Date.parse(ending.endedAt) < Math.floor(prompt.at / resolution) * resolution) {
        throw new Error('The turn answer has not landed in the provider record.')
      }
    }
  }
  const turns = history.turns.slice(0, boundary + 1)
  const settled = turnInputs(db, target, { ...history, turns }, mark, since, queuedAt)
  transaction(db, () => {
    const changed = stmt(db, 'UPDATE task_turn_results SET payload = ? WHERE id = ? AND payload = ?')
      .run(JSON.stringify({ inputs: settled.inputs, queuedAt } satisfies ReadyTurn), resultRef, row.payload)
    if (!changed.changes || !settled.mark?.endedAt) return
    const latest = getMark(db, target)
    if (latest === null) return
    const lastEnd = latest?.endedAt ? Date.parse(latest.endedAt) : -Infinity
    const end = Date.parse(settled.mark.endedAt)
    const followsLatest = end === lastEnd && latest?.key != null && (
      latest.key === mark?.key || turns.some(turn => turn.endedAt !== null && turn.endedAt === latest.endedAt && turn.assistantFinal !== null &&
        turnKey(turn.endedAt, turn.assistantFinal) === latest.key)
    )
    if (end > lastEnd || followsLatest) setMark(db, target, settled.mark)
  })
}

/** Called only inside the dispatcher claim. Queue rows and payload cleanup commit with the claim. */
export function consumeTurn(db: DatabaseSync, resultRef: string): void {
  if (!db.isTransaction) throw new Error('Tasks intake requires a claim transaction.')
  const row = stmt(db, 'DELETE FROM task_turn_results WHERE id = ? RETURNING payload').get(resultRef) as { payload: string } | undefined
  if (!row) return
  const result = JSON.parse(row.payload) as TurnResult
  if (!('inputs' in result)) throw new Error('The completed turn has not been prepared.')
  for (const input of result.inputs) queueInput(db, input, randomUUID(), result.queuedAt)
}
