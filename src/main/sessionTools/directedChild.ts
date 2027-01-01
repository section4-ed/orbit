import { realpathSync } from 'node:fs'
import { basename, isAbsolute } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { maskCredentials } from '../../shared/contextualReply'
import { sessionRefKey } from '../../shared/board'
import { type ModelMention, modelMentions } from '../../shared/modelNames'
import { agentLabel, choiceForModel, type ModelInfo, modelKey, modelLabel } from '../../shared/models'
import { parseOrbitUrl } from '../../shared/orbitLinks'
import { FENCED_BLOCK, readLink } from '../../shared/parseMarkdown'
import { expandHome, isOrbitDriven } from '../../shared/outside'
import type { AgentChoice, CliProvider, Provider, Run } from '../../shared/types'
import { mayTouchInBackground } from '../backgroundAccess'
import type { Housekeeper } from '../housekeeping'
import type { TurnWaits } from './waits'
import { proposeStart } from '../managedRequests'
import { directoryIdentity, isInside, orbitHome, realOrSelf } from '../paths'
import type { DeliveryGuard } from '../providers/types'
import { recentFolders, type SessionsDeps } from '../sessions'
import { unlessAborted } from '../timeout'
import { stmt } from '../store/db'
import { inShift } from '../store/shifts'
import { getRun, USER_EVENTS, USER_MESSAGE } from '../store/runs'
import { launchDirectory } from '../tickets/policy'
import { isScratchWorkspace } from './scratch'
import { assertNotWorker } from './delegation'

// Case and word separators let "Field Notes" name "field-notes". Folder contents and activity do not vote.
const projectKey = (name: string) => name.normalize('NFC').toLowerCase().replace(/[\s_-]+/g, '')

export function resolveChildProject(db: DatabaseSync, folder: string, home: string): string {
  const path = expandHome(folder, home)
  if (isAbsolute(path)) return path
  const key = projectKey(folder)
  if (folder.includes('/') || !key) throw new Error('Use an absolute path or a project folder name.')
  const matches = [...new Set(recentFolders(db, 'background', Infinity, (path) => projectKey(basename(path)) === key)
    .map((path) => mayTouchInBackground(path) ? realOrSelf(path) : path))]
  if (matches.length === 1) return matches[0]!
  throw new Error(matches.length
    ? `More than one project in session history is named "${folder}". Ask the user for its absolute path.`
    : `No project in session history is named "${folder}". Use the project’s absolute path.`)
}

// Only commentary about the approval or the returned link can leave a parent request intact.
// Never combine a steer with the instruction or let it authorize a different operation.
const PARENT_COMMENT = /^(?:and )?(?:you (?:should(?:n['’]t| not)|don['’]t) need (?:my )?(?:approval|permission)(?: (?:if|when|since|because) i (?:already )?(?:told|asked) you to(?: do (?:it|that))?)?|(?:please )?(?:send|show|return) (?:me )?(?:the|its) (?:session )?link)[.!]?$/iu

/** Only a composer message that began the current turn can authorize a start. */
export function currentComposerRequest(db: DatabaseSync, run: Run, scope: 'mac' | 'parent' | 'worker' | 'batch' | 'evidence' = 'mac') {
  if (run.status !== 'running' || run.stopping || !isOrbitDriven(run)) return
  if (scope !== 'mac' && scope !== 'evidence' && stmt(db, "SELECT 1 FROM outbox WHERE kind='run' AND key=? AND error IS NULL LIMIT 1").get(run.id)) return
  // Receipt attribution has no authority to start work. Queued messages cannot erase evidence.
  if (scope === 'evidence') scope = 'batch'
  const query = stmt(db, `SELECT seq, type, json_extract(payload, '$.composerRequest') AS request,
      CASE WHEN json_extract(payload, '$.homeComposer') THEN json_extract(payload, '$.text') END AS homeText,
      json_extract(payload, '$.homeCopilotGrant') AS homeCopilotGrant,
      json_extract(payload, '$.steer') AS steer, json_extract(payload, '$.replayed') AS replayed FROM events
    WHERE run_id = ? AND (type IN ('turn.started', 'turn.completed', 'run.failed', 'delivery.uncertain')
      OR (type = 'message' AND json_extract(payload, '$.role') = 'user' AND json_extract(payload, '$.historical') IS NULL))
    ORDER BY seq DESC LIMIT ?`)
  // Only parent starts may need to read past a steer. Stop at the first turn boundary.
  const events = (scope === 'parent' || scope === 'batch' ? query.iterate(run.id, 18) : query.all(run.id, 2)) as Iterable<{
      seq: number; type: string; request: string | null; homeText: string | null; homeCopilotGrant: string | null
      steer: number | null; replayed: number | null
    }>
  const amendments: string[] = []
  let revision: number | undefined
  let start
  let message
  for (const event of events) {
    if (start) {
      message = event
      break
    }
    if (scope === 'batch' && event.type === 'message' && event.steer) {
      const text = event.request ?? event.homeText
      if (!text || event.replayed) return
      revision ??= event.seq
      amendments.unshift(text)
      continue
    }
    if (scope === 'parent' && event.type === 'message' && event.steer &&
        PARENT_COMMENT.test((event.request ?? event.homeText ?? '').trim())) continue
    if (event.type !== 'turn.started') return
    start = event
  }
  const text = message?.request ?? (scope !== 'mac' ? message?.homeText : null)
  if (start && !start.replayed && message?.type === 'message' && !message.steer && text?.trim()) {
    return { amendments, revision, seq: message.seq, turnSeq: start.seq, text, fromHome: message.homeText !== null, homeCopilotGrant: message.homeCopilotGrant }
  }
}

export interface ProjectGrant {
  folder: string
  identity: string
}

function projectIdentity(folder: string): string | null {
  try {
    return realpathSync.native(folder) === folder ? directoryIdentity(folder) : null
  } catch {
    return null
  }
}

/** Verify the exact project again before creating the child or delivering any turn to it. */
function checkProject(grant: ProjectGrant) {
  if (projectIdentity(grant.folder) !== grant.identity) throw new Error('The approved project folder changed. Choose the folder again in Orbit.')
}

/**
 * The user's request this turn, while the live turn is one their message in Orbit's composer began
 * (currentComposerRequest): that message and, when it is a short reaffirmation ("try now", "yes, do it"), the user's
 * message right before it, if they sent that one from the composer too. Only these words approve a side session: its
 * project from `texts`, its model from `mentions` (each text's model names), both newest first. What the user said
 * earlier in the conversation approves nothing now. Text the user pasted counts as their own, as typed text does;
 * fenced code and quoted lines are left out: they mark someone else's words.
 */
export interface UserWords {
  /** The source matters only for provider access, never for whether the user asked to start. */
  fromHome?: boolean
  homeCopilotGrant?: string | null
  /** A parent retry consumes the original request once, but the retry must still be the live message. */
  amendments?: string[]
  revision?: number
  retrySeq?: number
  retryProject?: ProjectGrant
  seq: number
  turnSeq: number
  texts: string[]
  mentions: ModelMention[][]
}

/** A message that only says to go ahead: a few words, no model names, counted as sent (fenced or quoted text included). */
const REAFFIRMS_WORDS = 6
const reaffirms = (sent: string) => sent.trim().split(/\s+/).length <= REAFFIRMS_WORDS && !modelMentions(sent).length

const CARRIED = [FENCED_BLOCK, /^[ \t]*>.*$/gmu]
export const ownWords = (text: string) => CARRIED.reduce((left, pattern) => left.replace(pattern, ' '), text)

// Only an explicit retry can carry a parent start. A short question or cancellation cannot.
const PARENT_RETRY = /^(?:(?:this|it|that) (?:should be|is) fixed[.,!]?\s+)?(?:please )?(?:now try(?: again)?|try now|(?:try again|retry)(?: now)?)[.!]?$/iu

export function previousParentRequest(db: DatabaseSync, runId: string, before: number) {
  const last = stmt(db, `SELECT seq, json_extract(payload, '$.composerRequest') AS request,
      json_extract(payload, '$.homeComposer') AS home, json_extract(payload, '$.steer') AS steer,
      json_extract(payload, '$.historical') AS historical,
      CASE WHEN json_extract(payload, '$.homeComposer') OR seq = 1 THEN json_extract(payload, '$.text') END AS text
    FROM ${USER_EVENTS} WHERE run_id = ? AND seq < ? AND ${USER_MESSAGE}
    ORDER BY seq DESC LIMIT 1`).get(runId, before)
  if (!last || last.steer || last.historical !== null) return
  if (typeof last.request === 'string') return { seq: Number(last.seq), text: last.request }
  if (typeof last.text !== 'string') return
  // Before Home marked composer messages, only a successful phone start can attest to the opening instruction.
  if (!last.home && !stmt(db, `SELECT 1 FROM mobile_starts m JOIN runs r ON r.id = m.run_id
    WHERE m.run_id = ? AND m.status IN ('accepted', 'linked') AND r.instruction = ?`).get(runId, last.text)) return
  return { seq: Number(last.seq), text: last.text }
}

// A source link supplies context. Its title cannot choose the model, effort or destination.
function parentInstruction(sent: string) {
  const text = ownWords(sent).trim()
  const end = text.indexOf('\n')
  if (end < 0) return text
  const line = text.slice(0, end).trim().replace(/^using\s+/iu, '')
  const link = line.startsWith('[') ? readLink(line, 0) : null
  const url = link?.end === line.length ? link.href : line.replace(/^<([^>]+)>$|^`([^`]+)`$/u, '$1$2')
  return parseOrbitUrl(url) ? text.slice(end + 1).trimStart() : text
}

export function userWords(db: DatabaseSync, run: Run, scope: 'mac' | 'parent' = 'mac', failed?: ProjectGrant & { seq: number }): UserWords | undefined {
  const current = currentComposerRequest(db, run, scope)
  if (!current) return
  if (scope === 'parent') {
    // A bare yes can retry only the immediately preceding failed attempt. It is never a new instruction.
    if (PARENT_COMMENT.test(current.text.trim())) return
    const yes = /^yes[.!]?$/iu.test(current.text.trim())
    const prior = PARENT_RETRY.test(current.text.trim()) || (yes && failed) ? previousParentRequest(db, run.id, current.seq) : undefined
    if (yes && (!prior || prior.seq !== failed?.seq)) return
    const text = parentInstruction((prior ?? current).text)
    return { seq: prior?.seq ?? current.seq, retrySeq: prior && current.seq, retryProject: yes ? failed : undefined, turnSeq: current.turnSeq,
      fromHome: current.fromHome, homeCopilotGrant: current.homeCopilotGrant, texts: [text], mentions: [modelMentions(text)] }
  }
  // The message that began the turn and the user's message before it. One the composer did not send (another
  // session's, a slash command) has no request: a reaffirmation reaches no further back than it.
  const [asked, before] = (stmt(db, `SELECT json_extract(payload, '$.composerRequest') AS request FROM events
    WHERE run_id = ? AND seq <= ? AND type = 'message' AND json_extract(payload, '$.role') = 'user'
      AND json_extract(payload, '$.historical') IS NULL
    ORDER BY seq DESC LIMIT 2`).all(run.id, current.seq) as { request: string | null }[]).map(({ request }) => request)
  const requests = [asked!, ...(before && reaffirms(asked!) ? [before] : [])]
  const texts = requests.map(ownWords)
  return { seq: current.seq, turnSeq: current.turnSeq, texts, mentions: texts.map(modelMentions) }
}

/** Whether the user named exactly this provider's model, by any of its names (modelNames.ts). */
export function userNamedModel(words: Pick<UserWords, 'mentions'>, choice: Pick<AgentChoice, 'provider' | 'model'>): boolean {
  const key = modelKey(choice.model, choice.provider)
  return words.mentions.some((mentions) => mentions.some(({ provider, model }) => provider === choice.provider && model && modelKey(model.id, provider) === key))
}

/**
 * The model the user means for a start the agent gave only a provider: the one their newest message naming that
 * provider's models names. Throws the question to ask when that message names more than one, or one Orbit lacks.
 */
export function userChosenModel(words: UserWords, provider: Provider): ModelInfo | undefined {
  for (const mentions of words.mentions) {
    const own = mentions.filter((m) => m.provider === provider)
    if (!own.length) continue
    const unknown = own.find((m) => !m.model)
    if (unknown) throw new Error(unknown.question)
    const models = [...new Map(own.map(({ model }) => [modelKey(model!.id, provider), model!])).values()]
    if (models.length === 1) return models[0]
    throw new Error(`The user named ${models.map((m) => m.label).join(' and ')}: ask which one to use, then pass it as model.`)
  }
}

/** Paths as written: after a space or opening bracket, starting at ~ or /, or whole inside quotes. */
const PATHS = /(?:^|[\s(\[])((?:~|\/)[^\s"'`“”‘’)\]]*)|["'`“‘]((?:~|\/)[^"'`”’\n]+)["'`”’]/gu

function matchesProjectPath(path: string, folder: string, home: string) {
  try {
    return realpathSync.native(expandHome(path, home)) === folder
  } catch {
    return false
  }
}

/** A path in the request needs no project history. A bare name must have resolved from it. */
function userNamedProject(db: DatabaseSync, words: UserWords, folder: string, given: string | undefined, home: string): boolean {
  const paths = new Set(words.texts.flatMap((text) => [...text.matchAll(PATHS)].map((m) => (m[1] ?? m[2])!.replace(/[.,;:!?]+$/u, ''))))
  if ([...paths].some(path => matchesProjectPath(path, folder, home))) return true
  const byName = given && !/^[~/]/.test(given) ? given : undefined
  const names = byName ? [folder, byName] : [folder]
  const keys = new Set(names.map((name) => projectKey(basename(name))).filter((key) => key.length > 1))
  const longest = Math.max(0, ...[...keys].map((key) => key.length))
  const named = words.texts.some((text) => {
    const parts = text.split(/[^\p{L}\p{M}\p{N}_.-]+/u).map((part) => projectKey(part.replace(/^[.-]+|[.-]+$/gu, ''))).filter(Boolean)
    // A name of several words, joined as projectKey joins them, no longer than the longest name.
    return parts.some((_, i) => {
      let joined = ''
      for (let j = i; j < parts.length; j++) {
        joined += parts[j]
        if (joined.length > longest) return false
        if (keys.has(joined)) return true
      }
      return false
    })
  })
  return named && (!!byName || recentFolders(db, 'background', 1, (path) => realOrSelf(path) === folder).length > 0)
}

/** How long a start proposal waits on the user, at most: as long as a managed agent request. */
const PROPOSAL_LIFETIME_MS = 30 * 60_000
/** What a proposal leaves of its call's time limit for the launch after the user approves (process starts can queue). */
const LAUNCH_ALLOWANCE_MS = 60_000

// A task can describe the work, but cannot change launch settings, defer the start or specify an exact prompt.
const TASK_OVERRIDE = /\b(?:instead|effort|reasoning|prompt|actually|switch (?:to|projects?)|in (?:another|a different) (?:project|folder|repo))\b/iu
const START_CONDITION = /\b(?:but|before|only|ask me|check with me|confirm|go[ -]?ahead|start(?:ing)?|launch(?:ing)?|hold|delay|defer|as (?:soon|long) as|assuming|(?<!the )provided(?! by)|the moment(?! library| package|\.))\b/iu
// A separate condition qualifies the launch. Inside the task, "pending invoices" and
// "invoices subject to sales tax" describe the work and do not ask us to wait.
const TRAILING_CONDITION = /(?:[,;:—–]|\s-)\s*(?:pending|subject to|contingent on|awaiting)\b/iu
const APPROVAL_TERM = /\b(?:approval|permission|sign[ -]?off|consent|clearance|authori[sz]ation)\b/iu

function awaitsApproval(task: string) {
  if (TRAILING_CONDITION.test(task)) return true
  if (!APPROVAL_TERM.test(task)) return false
  return task.split(/[,;:—–]|\band\b/iu).some(clause => {
    const approval = APPROVAL_TERM.exec(clause)
    if (!approval) return false
    const before = clause.slice(0, approval.index).trim()
    const after = clause.slice(approval.index + approval[0].length).trimStart()
    return /\b(?:pending|subject to|contingent on|awaiting|requires?)\b/iu.test(before) ||
      /^with\b/iu.test(before) || /\b(?:with|my|your)$/iu.test(before) ||
      /^(?:is )?(?:required|needed|first)\b/iu.test(after)
  })
}

const DEFERRED_START = /\b(?:at \d+|in \d+(?:\.\d+)?\s*[smh]|seconds?|minutes?|hours?|days?|weeks?|next month|(?:mon|tues|wednes|thurs|fri|satur|sun)day|morning|evening|noon|midnight|\d+\s*(?:am|pm))\b/iu

// The agent selects the parent tool. A user asking for a new session need not know Orbit calls it a parent.
const REQUEST_PREFIX = /^(?:(?:yes|agree|agreed|ok(?:ay)?)[,!]\s*)?(?:(?:can|could|would|will) you |let['’]s |i (?:want|need) you to |i['’]d like you to )?(?:please )?/iu
const NEW_SESSION = /^(?:(?:start|create|launch|spin up) (?:an? )?(?:new |another )?|open (?:an? )?new |(?:hand|send|pass|transfer) (?:this|it) (?:off )?to (?:an? )?new )(?:(?:parent|top[ -]level|independent|standalone|root|separate) )?session\b/iu

const WITHDRAWN_OR_DEFERRED = /\b(?:not|never|don['’]t|unless|if|cancel|ignore|disregard|hold off|scratch that|never mind|nevermind|after|when|once|until|later|tomorrow|wait|tonight|scheduled?)\b/iu

interface ParentRequest {
  task?: string
  model?: string
  effort?: string
  project?: string
}

// A correction of the current location names no destination. Keep the entire destination
// of a context handoff, including multiword names, and parse no trailing instructions.
const WRONG_FOLDER = /^(?:we are|we['’]re|i am|i['’]m) in the wrong (?:working directory|folder|project|repo)[,.!]\s+/iu
const CONTEXT_HANDOFF = /^(?:(?:send|give|pass) a (?:new|separate|independent) session (?:this|the) context|(?:send|pass|hand) (?:this|the) context (?:off )?to a (?:new|separate|independent) session) and (?:start|launch|open) it in (.+)$/iu
const WORKING_DIRECTORY = /^the (.+) work(?:d)?ing directory$/iu

export function parentRequest(text: string, prompt: string): ParentRequest | undefined {
  if (WITHDRAWN_OR_DEFERRED.test(text)) return
  const sentences = text.trim().replace(WRONG_FOLDER, '').split(/[\r\n\u2028\u2029]|[.!?](?:\s|$)/u).map(line => line.trim()).filter(Boolean)
  const first = sentences.shift()?.replace(REQUEST_PREFIX, '')
  if (!first) return
  const destination = CONTEXT_HANDOFF.exec(first)?.[1]
  if (!destination && !NEW_SESSION.test(first)) return
  let quotedTask: string | undefined
  for (const line of sentences) {
    if (/^(?:return its (?:Orbit )?link|do nothing else)$/iu.test(line)) continue
    const task = /^give it the prompt "([^"]+)"$/iu.exec(line)
    if (!task || task[1] !== prompt.trim() || modelMentions(line).length) return
    quotedTask = task[1]
  }
  // An unquoted project consumes the whole suffix. "Road to Launch" cannot authorize work in "Road".
  const settings = /^(?: (?:on|using) ([\w.-]+(?: \d+(?:\.\d+)?)?))?(?: (?:with )?((?:very|extra)[ -]high|xhigh|low|medium|high|max|ultra)(?: reasoning| effort)?)?(?: in ("[^"]+"|“[^”]+”|'[^']+'|‘[^’]+’|`[^`]+`|[^"“'‘`].*))?(?: to (.+))?$/iu
  const match = settings.exec(destination ? ' in ' + destination : first.replace(NEW_SESSION, ''))
  if (!match) return
  const [, model, level, project, task] = match
  if (task && (TASK_OVERRIDE.test(task) || START_CONDITION.test(task) || awaitsApproval(task) ||
      DEFERRED_START.test(task) || modelMentions(task).length)) return
  const effort = launchEffort(level)
  const directory = project && WORKING_DIRECTORY.exec(project)?.[1]
  return { model, effort, task: task ?? quotedTask, project: (directory || project)?.replace(/^["“'‘`]|["”'’`]$/gu, '') }
}

export const launchEffort = (level?: string | null) => level?.toLowerCase().replace(/^(?:very|extra)[ -]high$/u, 'xhigh')

// Reuse only the interpretation for this live composer turn, never the launch grant.
const interpretations = new WeakMap<AbortSignal, { hk: Housekeeper; request?: ParentRequest }>()

// Keep a quoted destination intact even if the task mentions another project. As in a
// local command, an unquoted project consumes the full suffix, including any task prose.
function completeProject(text: string, project: string) {
  const destinations = [...text.matchAll(/\bin\s+(?:"([^"]+)"|“([^”]+)”|'([^']+)'|‘([^’]+)’|`([^`]+)`|([^"“'‘`].*?)$)(?=\s|[.,;:!?]|$)/giu)]
  if (destinations.length !== 1) return false
  const [, straight, curly, single, smart, code, bare] = destinations[0]!
  return (straight ?? curly ?? single ?? smart ?? code ?? bare?.replace(/[.!?]$/u, '')) === project
}

// Only the composer instruction goes to the tool-free model. A proposed folder, task or agent
// message never reaches it. Keep half the available review time for a proposal on short calls.
async function classifyParentRequest(
  jobs: NonNullable<SessionsDeps['handoffJobs']>, turn: AbortSignal, text: string, check: () => void,
  lifetimeMs: number, signal?: AbortSignal,
): Promise<ParentRequest | undefined> {
  if (!text || text.length > 4096 || maskCredentials(text) !== text || /-----BEGIN .*PRIVATE KEY-----/u.test(text)) return
  // Keep a launch condition distinct from a description of the work that follows it.
  const instruction = text.split(/\s+to\s+/iu, 1)[0]!
  if (WITHDRAWN_OR_DEFERRED.test(instruction) || awaitsApproval(text) ||
      /\b(?:give it the prompt|ask me|check with me|confirm before)\b/iu.test(text)) return
  const hk = jobs.housekeeper()
  if (!hk) return
  turn.throwIfAborted()
  const cached = interpretations.get(turn)
  if (cached?.hk === hk) return cached.request
  const input = JSON.stringify({ message: text })
  const timeout = AbortSignal.timeout(Math.max(0, Math.floor((lifetimeMs - LAUNCH_ALLOWANCE_MS) / 2)))
  const stop = AbortSignal.any(signal ? [signal, turn, timeout] : [turn, timeout])
  const current = () => {
    stop.throwIfAborted()
    if (jobs.housekeeper() !== hk) throw new Error('Housekeeping changed during the handoff.')
    check()
    return input
  }
  try {
    // A launch that is already refused takes no model slot.
    stop.throwIfAborted()
    const { value } = await unlessAborted(jobs.limited(() =>
      hk.run<{ direct: boolean; project: string | null }>('parent_request', current(), current, stop)), stop)
    current()
    const valid = value.project === null || completeProject(text, value.project)
    const request = value.direct === true && valid ? { project: value.project ?? undefined } : undefined
    interpretations.set(turn, { hk, request })
    return request
  } catch {
    signal?.throwIfAborted()
    if (turn.aborted) throw new Error('The user request changed before the parent session started.')
    return undefined
  }
}

function matchesRequestedProject(db: DatabaseSync, project: string, folder: string, given: string | undefined, home: string) {
  if (/^[~/]/.test(project)) return matchesProjectPath(project, folder, home)
  // Reuse the tool's unique name lookup. For an absolute path, check the user's name independently.
  if (given && !/^[~/]/.test(given)) return projectKey(project) === projectKey(given)
  try {
    return resolveChildProject(db, project, home) === folder
  } catch {
    return false
  }
}

// Automatic delegation chooses a model, never an outside project. Require the whole
// destination in the live instruction. A mention in the task or a prior turn is insufficient.
export function workerDestination(sent: string, choice: AgentChoice) {
  const text = ownWords(sent).trim()
  if (WITHDRAWN_OR_DEFERRED.test(text) || awaitsApproval(text) ||
      /\b(?:instead|or|except|but|ask me|check with me|confirm|actually|only|before)\b/iu.test(text)) return
  const instruction = text.replace(WRONG_FOLDER, '').replace(REQUEST_PREFIX, '').replace(/[.!?]$/u, '')
  const launch = /^(?:start|launch|open|run|create) (?:an? |the )?(?:([\w.-]+) )?(?:side )?(?:session|worker|child) (?:in|from) (.+)$/iu.exec(instruction)
  const destination = launch?.[2] ?? CONTEXT_HANDOFF.exec(instruction)?.[1]
  if (!destination) return
  const modifier = launch?.[1]
  if (modifier && !/^(?:new|separate|side|automatic|delegated)$/iu.test(modifier)) {
    const mentions = modelMentions(modifier)
    if (mentions.length !== 1 || !userNamedModel({ mentions: [mentions] }, choice)) return
  }
  const named = WORKING_DIRECTORY.exec(destination) ?? /^the (.+) (?:project(?: root)?|repo|folder)$/iu.exec(destination)
  return (named?.[1] ?? destination).replace(/^["“'‘\x60]|["”'’\x60]$/gu, '')
}

/** A parent handoff or a side session outside the caller's fence. Pin the project through dispatch.
 * Only side sessions receive a grant for later messages. */
export async function directedStart(
  db: DatabaseSync,
  parent: Run & { nativeRef: string },
  choice: AgentChoice,
  words: UserWords | undefined,
  start: {
    folder: string; given?: string; home: string; prompt: string; worker: boolean; lifetimeMs: number
    topLevel: boolean; sameFolder?: boolean; handoffJobs?: SessionsDeps['handoffJobs']; waits?: TurnWaits
    onExpired?: (project: ProjectGrant) => void
    checkAccess?: () => void; itemKey?: string; scopeProject?: string | null
    /** The launch scope check, still running. Nothing starts or reaches the user until it passes. */
    verified?: Promise<void>
  },
  signal?: AbortSignal,
) {
  const { folder, given, home, topLevel } = start
  start.checkAccess?.()
  const kind = topLevel ? 'parent' : 'side'
  const scope = topLevel && start.scopeProject !== undefined ? 'batch' : topLevel ? 'parent' : start.worker ? 'worker' : 'mac'
  if (topLevel && (!words || inShift(db, parent.id))) {
    throw new Error('Ask the user to request a new parent session in this session’s Orbit composer outside a Shift.')
  }
  // An independent session may stay in the caller's own Scratch workspace, never another one.
  if (isInside(realOrSelf(orbitHome()), folder) && !(topLevel && start.sameFolder && isScratchWorkspace(folder))) {
    throw new Error(`${folder} is Orbit's own data, so a ${kind} session cannot work from it.`)
  }
  if (start.worker) {
    const current = currentComposerRequest(db, parent, 'worker')
    const project = current && (start.scopeProject ?? workerDestination(current.text, choice))
    if (!current || !project || !matchesRequestedProject(db, project, folder, undefined, home)) {
      throw new Error('Automatic workers need a direct request naming the outside project. Keep this work in the current folder.')
    }
    words = { seq: current.seq, turnSeq: current.turnSeq, texts: [current.text], mentions: [] }
  }
  const identity = projectIdentity(folder)
  if (!identity) throw new Error(`${folder} cannot be read as a project folder.`)
  // A live provider can still be in the original directory after its path has been replaced.
  // A missing row predates directory tracking. Pin the current directory for this launch on either device.
  const original = topLevel && start.sameFolder ? launchDirectory(db, parent.id) : undefined
  if (original !== undefined && original !== identity) {
    throw new Error('The original project folder could not be verified. Start a new session in the intended project.')
  }
  const grant = { folder, identity }
  if (words?.retryProject) {
    if (words.retryProject.folder !== folder) throw new Error('Retry the original project or ask for a new handoff.')
    checkProject(words.retryProject)
  }
  const requested = async (): Promise<ProjectGrant | undefined> => {
    if (!words) return
    if (start.worker) return grant
    if (!topLevel) return userNamedProject(db, words, folder, given, home) ? grant : undefined
    if (start.scopeProject !== undefined) {
      const valid = start.scopeProject === null ? start.sameFolder : matchesRequestedProject(db, start.scopeProject, folder, given, home)
      if (!valid) throw new Error('destination_conflict')
      return grant
    }
    const text = words.texts[0]!
    const request = parentRequest(text, start.prompt)
    const effort = request?.effort ?? choiceForModel(choice.model, parent.fast, parent, choice.provider).effort
    if (choice.effort !== effort) return
    if (request?.model) {
      if (!userNamedModel({ mentions: [modelMentions(request.model)] }, choice)) return
    } else if (choice.provider !== parent.provider || modelKey(choice.model, choice.provider) !== modelKey(parent.model, parent.provider)) return
    if (request?.project) return matchesRequestedProject(db, request.project, folder, given, home) ? grant : undefined
    const checkDestination = !request?.model && !request?.effort &&
      /\b(?:project|folder|repo)\b/iu.test(text) && start.handoffJobs?.housekeeper()
    if (words.retryProject && !request) return
    if (!request || (!request.model && words.mentions[0]!.length) || text.match(PATHS) || checkDestination) {
      if (!start.handoffJobs || !start.waits || request?.model || request?.effort) return
      const intent = await classifyParentRequest(start.handoffJobs, start.waits.parentCheck(parent.id, words.turnSeq),
        text, checkLive, start.lifetimeMs, signal)
      await start.verified
      if (!intent) return
      // A project name may have become ambiguous while either check was running.
      if (intent.project) return matchesRequestedProject(db, intent.project, folder, undefined, home) ? grant : undefined
    }
    if (start.sameFolder) return grant
    if (words.retryProject) return
    throw new Error('destination_conflict: The requested project differs from the supplied folder.')
  }
  const sameRequest = (live: Run) => {
    start.checkAccess?.()
    const current = currentComposerRequest(db, live, scope)
    if (!words || current?.turnSeq !== words.turnSeq || current.revision !== words.revision || current.seq !== (words.retrySeq ?? words.seq)) throw new Error(`The user request changed before the ${kind} session started.`)
  }
  const checkLive = () => {
    const live = getRun(db, parent.id)
    if (!live) throw new Error('The session requesting a handoff is gone.')
    sameRequest(live)
  }
  const began = Date.now()
  const approved = await requested()
  // Most launches need no destination check, so this is where they wait for the scope check.
  await start.verified
  if (words && approved) return launchGrant(db, parent, approved, words.seq, sameRequest, topLevel, signal, start.itemKey)
  signal?.throwIfAborted()
  if (topLevel) checkLive()
  const label = topLevel ? agentLabel(choice.model, choice.fast, choice.effort, choice.provider) : modelLabel(choice.model, choice.provider)
  // Only a session the user works in from Orbit's composer shows a proposal; a shift runs with no one to approve it.
  if (!topLevel && (parent.origin !== 'orbit' || inShift(db, parent.id))) {
    throw new Error(`${folder} is outside this session's folder, so a ${label} side session can start there only if the user names that project in their message: ask the user to name it, or give its path, in their reply.`)
  }
  // Show the complete task the user is approving.
  const outcome = await proposeStart(db, parent.id, {
    provider: choice.provider as CliProvider, model: label, folder, task: start.prompt.trim(),
    ...(topLevel && { topLevel }),
  }, Math.min(PROPOSAL_LIFETIME_MS, Math.max(0, start.lifetimeMs - (Date.now() - began) - LAUNCH_ALLOWANCE_MS)), signal)
  signal?.throwIfAborted()
  if (outcome === 'expired') start.onExpired?.(grant)
  if (outcome !== 'accepted') {
    throw new Error(outcome === 'dismissed'
      ? `The user declined starting a ${label} ${kind} session in ${folder}. Do not ask again unless they bring it up.`
      : `The user did not approve starting a ${label} ${kind} session in ${folder} in time: ask them whether to start it there.`)
  }
  if (topLevel && words) return launchGrant(db, parent, grant, words.seq, sameRequest, true, signal, start.itemKey)
  // Each approval is its own request: a value no composer message's sequence number can take.
  return launchGrant(db, parent, grant, -Date.now() * 1000 - (proposalCount++ % 1000), (live) => {
    if (live.stopping) throw new Error('This session stopped before the side session started.')
  }, false, signal)
}

let proposalCount = 0

/**
 * The grant for a directed start: the parent as it was (its session, folder and permissions), still the same request
 * (`current`, given the parent as it is now), and the project folder the same one.
 */
function launchGrant(
  db: DatabaseSync, parent: Run & { nativeRef: string }, grant: ProjectGrant, requestSeq: number, current: (live: Run) => void, topLevel: boolean, signal?: AbortSignal, itemKey = '',
) {
  let creation: 'pending' | 'creating' | 'cancelled' = 'pending'
  const check = () => {
    signal?.throwIfAborted()
    if (creation === 'cancelled') throw new Error('The earlier side session launch ended before creation.')
    const live = getRun(db, parent.id)
    if (!live || live.nativeRef !== parent.nativeRef || live.folder !== parent.folder ||
        live.permissionProfile !== parent.permissionProfile || inShift(db, parent.id)) {
      throw new Error(`The user request changed before the ${topLevel ? 'parent' : 'side'} session started.`)
    }
    current(live)
    if (!topLevel) assertNotWorker(db, parent.id)
    checkProject(grant)
  }
  check()
  let reserved: string | undefined
  const guard: DeliveryGuard = Object.assign(check, {
    requiresFreshInputs: true,
    onNativeCreate: () => { creation = 'creating' },
  })
  return {
    folder: grant.folder,
    project: grant,
    guard,
    claim(child: Run) {
      if (topLevel) {
        const inserted = stmt(db, `INSERT INTO parent_session_starts (run_id, source_key, request_run_id, request_seq, item_key)
          VALUES (?, ?, ?, ?, ?) ON CONFLICT (request_run_id, request_seq, item_key) DO NOTHING`)
          .run(child.id, sessionRefKey(parent.provider, parent.nativeRef), parent.id, requestSeq, itemKey)
        if (!inserted.changes) throw new Error('This request already started a parent session. Check the Orbit board.')
        reserved = child.id
        return
      }
      // Consume this launch for the requested provider and project even if the provider's delivery is uncertain.
      const inserted = stmt(db, `INSERT INTO directed_child_projects
        (run_id, parent_key, request_run_id, request_seq, provider, folder, identity, item_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (request_run_id, request_seq, provider, folder, item_key) DO NOTHING`)
        .run(child.id, sessionRefKey(parent.provider, parent.nativeRef), parent.id, requestSeq, child.provider, grant.folder, grant.identity, itemKey)
      if (inserted.changes === 0) throw new Error('This request already started a child for this provider and project. Check its session in Orbit.')
      reserved = child.id
    },
    releaseBeforeCreate() {
      // Once the provider may have received creation, even a timeout with no native ref can be a live child.
      if (reserved && creation === 'pending' && !getRun(db, reserved)?.nativeRef) {
        // Aborted provider preparation can still reach its creation hook after the tool call has ended.
        creation = 'cancelled'
        stmt(db, topLevel ? 'DELETE FROM parent_session_starts WHERE run_id = ?' : 'DELETE FROM directed_child_projects WHERE run_id = ?').run(reserved)
        return true
      }
      return false
    },
  }
}

/** Only the parent can send into the approved child and only within its original project scope. */
export function directedChildGuard(db: DatabaseSync, parent: Run & { nativeRef: string }, child: Run & { nativeRef: string }) {
  const grant = stmt(db, 'SELECT folder, identity FROM directed_child_projects WHERE run_id = ? AND parent_key = ?')
    .get(child.id, sessionRefKey(parent.provider, parent.nativeRef)) as ProjectGrant | undefined
  if (!grant) return
  return () => {
    const live = getRun(db, child.id)
    if (!live || live.nativeRef !== child.nativeRef || live.folder !== grant.folder || live.extraFolders.length ||
        live.extraFoldersError || (live.permissionProfile === 'full' && parent.permissionProfile !== 'full')) {
      throw new Error('The side session’s access changed. Reply to it in Orbit.')
    }
    checkProject(grant)
  }
}
