import { maskCredentials } from '../../shared/contextualReply'
import type { Run } from '../../shared/types'
import type { SessionsDeps } from '../sessions'
import { stmt } from '../store/db'
import { getRun } from '../store/runs'
import { unlessAborted } from '../timeout'
import { currentComposerRequest, ownWords, previousParentRequest, type UserWords } from './directedChild'
import type { TurnWaits } from './waits'

interface Selection { limit: 'no_tools' | 'standard' | 'unsupported'; work: 'explain' | 'implement' | 'task'; source: string | null; project: string | null; model: string | null; effort: string | null }
type Interpretation = { action: 'parent' | 'worker' | 'reject' | 'changed'; projects: Selection[] }
type Judgment = { originalIntent: string; followUps: string[]; projects: Selection[] }
const scopes = new WeakMap<AbortSignal, { input: string; hk: object; result: Promise<Judgment> }>()

export function hasLaunchCheck(waits: TurnWaits, caller: Run, words: UserWords) {
  return scopes.has(waits.parentCheck(caller.id, words.turnSeq))
}

export function batchWords(deps: SessionsDeps, caller: Run, retrySeq?: number): UserWords | undefined {
  const current = currentComposerRequest(deps.db, caller, 'batch')
  if (!current) return
  const { seq, turnSeq, revision, fromHome, homeCopilotGrant } = current
  const words = { seq, turnSeq, revision, fromHome, homeCopilotGrant, texts: [current.text], mentions: [], amendments: current.amendments }
  if (!retrySeq || retrySeq === seq) return words
  // A retry must belong to the same caller and survive every intervening composer amendment.
  const rows = stmt(deps.db, `SELECT seq, CASE WHEN json_extract(payload,'$.homeComposer') THEN json_extract(payload,'$.text')
    ELSE json_extract(payload,'$.composerRequest') END AS text FROM events
    WHERE run_id=? AND seq>=? AND seq<=? AND type='message' AND json_extract(payload,'$.role')='user'
    ORDER BY seq LIMIT 17`).all(caller.id, retrySeq, seq)
  if (rows.length > 16 || rows[0]?.seq !== retrySeq || rows.at(-1)?.seq !== seq || rows.some(row => !row.text)) return
  return { ...words, seq: retrySeq, retrySeq: seq, texts: [String(rows[0].text)],
    amendments: [...rows.slice(1).map(row => String(row.text)), ...current.amendments] }
}

// A path component, project-name prefix or portion of a quoted selection cannot grant access.
function completeDestination(text: string, value: string) {
  const quotes: Record<string, string> = { '"': '"', "'": "'", '“': '”', '‘': '’', '`': '`' }
  const component = /[\p{L}\p{N}\p{M}_/~-]/u
  for (let i = text.indexOf(value); i >= 0; i = text.indexOf(value, i + 1)) {
    const end = i + value.length
    const left = text[i - 1] ?? ''
    const right = text[end] ?? ''
    if (quotes[left]) {
      if (quotes[left] === right) return true
      continue
    }
    if (component.test(left) || left === '.' || component.test(right) || (right === '.' && component.test(text[end + 1] ?? ''))) continue
    const prefix = text.slice(0, i)
    if (Object.entries(quotes).some(([open, close]) => open === close
      ? prefix.split(open).length % 2 === 0 && text.slice(end).includes(close)
      : prefix.lastIndexOf(open) > prefix.lastIndexOf(close))) continue
    return true
  }
  return false
}

// Never send the proposed prompts or destinations to the authority check.
export async function interpretScope(deps: SessionsDeps, waits: TurnWaits, caller: Run, words: UserWords, signal?: AbortSignal): Promise<Interpretation> {
  const jobs = deps.handoffJobs
  const hk = jobs?.housekeeper()
  const text = ownWords(words.texts[0]!).trim()
  const amendments = (words.amendments ?? []).map(value => ownWords(value).trim())
  const messages = [text, ...amendments]
  // Prior composer words can supply the subject and narrow execution, never grant a launch.
  const prior = previousParentRequest(deps.db, caller.id, words.seq)
  const context = prior ? ownWords(prior.text).trim() : undefined
  const input = JSON.stringify({ previousTurn: context, originalRequest: text, followUps: amendments })
  if (!jobs || !hk || input.length > 8192 || [...messages, ...(context === undefined ? [] : [context])].some(value => !value ||
    maskCredentials(value) !== value || /-----BEGIN .*PRIVATE KEY-----/u.test(value)))
    throw new Error('Cannot verify launch scope with current housekeeping settings.')
  const turn = waits.parentCheck(caller.id, words.turnSeq)
  const check = () => {
    turn.throwIfAborted()
    const live = getRun(deps.db, caller.id)
    const current = live && currentComposerRequest(deps.db, live, 'batch')
    if (jobs.housekeeper() !== hk || current?.turnSeq !== words.turnSeq || current.revision !== words.revision || current.seq !== (words.retrySeq ?? words.seq))
      throw new Error('The user request changed before launch.')
    return input
  }
  check()
  let pending = scopes.get(turn)
  if (pending?.input !== input || pending.hk !== hk) {
    const stop = AbortSignal.any([turn, AbortSignal.timeout(30_000)])
    const result = unlessAborted(jobs.limited(async () => {
      const { value } = await hk.run<Judgment>('launch_scope', check(), check, stop)
      // An incomplete answer is a failed check, not a cancellation of saved retries.
      if (value.followUps.length !== amendments.length) throw new Error('Launch message count could not be verified.')
      return value
    }), stop)
    pending = { input, hk, result }
    scopes.set(turn, pending)
    void result.catch(() => { if (scopes.get(turn)?.result === result) scopes.delete(turn) })
  }
  const value = await (signal ? unlessAborted(pending.result, signal) : pending.result)
  check()
  // A later status request cannot undo an earlier cancellation or expand the original grant.
  const { originalIntent: action, followUps: effects } = value
  if (!effects.every(effect => effect === 'report_only' || effect === 'retry_same' || effect === 'comment_only'))
    return { action: 'changed', projects: [] }
  if (action !== 'parent' && action !== 'worker') return { action: 'reject', projects: [] }
  if (!Array.isArray(value.projects) || value.projects.some(selection => !selection ||
    (selection.source !== null && (!selection.source.trim() || (!text.includes(selection.source) && !context?.includes(selection.source)))) ||
    [selection.project, selection.model, selection.effort].some(span => span !== null &&
      (typeof span !== 'string' || !span.trim() || !text.includes(span))))) throw new Error('Unverified launch destination.')
  if (value.projects.some(({project}) => project && !completeDestination(text, project))) throw new Error('Incomplete launch destination.')
  if (value.projects.some(p => p.limit === 'unsupported')) throw new Error('The requested execution limits cannot be enforced.')
  return { action, projects: value.projects }
}

const normalize = (s: string) => s.trim().normalize('NFC').toLowerCase().replace(/\s+/g, ' ')

export interface BatchTask { source: string; prompt: string; folder?: string; model?: string; provider?: string; effort?: string }

// The references distinguish tasks. Only the composer interpretation can supply authority.
export function batchTasks(deps: SessionsDeps, source: string, words: UserWords, input: unknown): BatchTask[] {
  if (!Array.isArray(input) || !input.length || input.length > 16) throw new Error('Supply 1–16 tasks.')
  const seen = new Set<string>()
  const prompts = new Set<string>()
  const recent = stmt(deps.db, `SELECT substr(json_extract(payload,'$.text'),1,8192) AS text FROM events
    WHERE run_id=? AND seq<=? AND type='message' AND json_extract(payload,'$.role') IN ('user','assistant')
    ORDER BY seq DESC LIMIT 32`).all(source, words.seq).map(row => normalize(ownWords(String(row.text))))
  return input.map(task => {
    if (!task || typeof task.source !== 'string' || typeof task.prompt !== 'string' || !task.prompt.trim())
      throw new Error('Independent tasks require a source and prompt.')
    const ref = normalize(task.source)
    const prompt = normalize(task.prompt)
    if (ref.length < 3 || seen.has(ref) || prompts.has(prompt) || !recent.some(text => text.includes(ref)))
      throw new Error('Use a distinct excerpt from the conversation for each task source.')
    seen.add(ref)
    prompts.add(prompt)
    return { source: ref, prompt: task.prompt, folder: task.folder, model: task.model, provider: task.provider, effort: task.effort }
  })
}

// The caller may reorder a batch. A task-specific choice needs a source span from the
// composer. Interchangeable choices need no mapping, even for references like “both”.
export function bindSelections(tasks: BatchTask[], scope: Interpretation) {
  const options = new Set(scope.projects.map(({project, model, effort, limit}) => JSON.stringify([project, model, effort, limit])))
  if (options.size === 1 && scope.projects[0]?.limit !== 'no_tools') return tasks.map(() => scope.projects[0]!)
  const bySource = new Map(scope.projects.map(selection => [normalize(selection.source ?? ''), selection]))
  return tasks.map(task => {
    const selected = bySource.get(task.source)
    if (!selected || bySource.size !== tasks.length) throw new Error('Use the distinct composer excerpt for each task with different launch settings.')
    return selected
  })
}

export function nativeTasks(scope: Interpretation): BatchTask[] {
  const seen = new Set<string>()
  return scope.projects.map(({source, work, limit}) => {
    if (!source || normalize(source).length < 3 || seen.has(normalize(source)))
      throw new Error('Each numbered task needs a distinct composer source.')
    seen.add(normalize(source))
    const prompt = limit === 'no_tools' ? 'Explain without tools: ' + source
      : work === 'explain' ? 'Explain: ' + source
      : work === 'implement' ? 'Implement the requested change: ' + source : source
    return { source, prompt }
  })
}
