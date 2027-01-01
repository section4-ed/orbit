import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { toUSVString } from 'node:util'
import { isRecord } from '../../shared/guards'
import { isObserved, markHolds } from '../../shared/outside'
import { validReplyText, type ReplyDraft, type SessionRef } from '../../shared/thread'
import { isCliProvider, type AgentChoice, type Run } from '../../shared/types'
import { discardAttachments, isRecorded, saveAttachments, sendOrDiscard } from '../attachments'
import type { BoardProjection } from '../boardProjection'
import type { ClaudeAdapter } from '../providers/claude/adapter'
import type { ManagedRuns } from '../managedRuns'
import { hasManagedReview, managedRequests } from '../managedRequests'
import { userInput } from '../providers/codex/adapter'
import type { TurnSteerParams } from '../providers/codex/protocol/v2/TurnSteerParams'
import type { TurnSteerResponse } from '../providers/codex/protocol/v2/TurnSteerResponse'
import type { McpProgress } from '../providers/mcpProgress'
import { DeliveryCancelledError, type DeliveryGuard } from '../providers/types'
import { heldElsewhere, sendInOrbit, type SessionsDeps } from '../sessions'
import { oneDiscoveryPerAction } from '../skills/discover'
import { runActivity } from '../outside/file'
import { waitAtMost } from '../timeout'
import { stmt, transaction } from '../store/db'
import { readReplyDraft, replaceReplyDraft, reserveReplyDraft, saveReplyDraft } from '../store/replyDrafts'
import { appendEvent, getRun, hasOpenPendingForRun, hasUncertainDelivery, listOpenPendingForRun, runDoneMark } from '../store/runs'
import type { RunSupervisor } from '../supervisor'
import { approvalJSON, controlActions, dropQueuedFollowUp, mobileAnswer, mobilePrompt, mobileToolProgress, mobileTurn, queuedFor, queueFollowUp, sessionSettings, type MobilePrompt } from './controls'
import { attachmentHashInput, mobileComposerSupport, mobileMessage } from './message'
import { deliveryPending, deliveryRoom, retireInactiveDeliveries, withDeliveryReceipt } from './receipts'
import { mobilePlanReview, type PlanPrompt } from './planReview'
import { mobileImage } from './images'
import { transcriptWindow } from './transcript'
import { mobileTheme } from './theme'

export interface CompletedThread {
  session: string
  doneRevision: number
  revision?: number
}

export interface Target {
  id: string
  nativeRef: string
  folder: string
  doneOffer?: CompletedThread
}

interface MobileRequestSource {
  currentRequest(runId: string, providerRequestId: string): { request: unknown; generation: string } | undefined
}

export interface MobileDeps extends SessionsDeps {
  renderImage?: (bytes: Buffer, full: boolean) => Promise<Buffer | undefined>
  displayBoard?: BoardProjection
  sendPush?: import('./apns').Push
  supervisor: SessionsDeps['supervisor'] & Pick<RunSupervisor, 'continueRun' | 'answer' | 'terminalHolds' | 'folderChangeBusy'> &
    Partial<Pick<RunSupervisor, 'currentStopTurn' | 'interruptCurrentTurn' | 'heldFor' | 'setModel' | 'setEffort'>>
  startingChoice?: () => AgentChoice
  claude: Pick<ClaudeAdapter, 'currentRequest'>
  codex?: MobileRequestSource
  gemini?: MobileRequestSource
  copilot?: MobileRequestSource
  mcpProgress?: Pick<McpProgress, 'current'>
  extended?: () => boolean
  reminderRevision?: () => number
  planReviews?: () => boolean
  answerManaged?: (runId: string, requestId: string, accept: boolean) => Promise<void>
  replyDrafts?: () => boolean
  replyDraftChanged?: (runId: string, revision: string) => void
  mobileOutputSeen?: (id: string) => void
  copilotHome?: () => boolean
  interactive?: () => boolean
  controlRevision?: () => number
  saveSessionDone?: (refs: SessionRef[], done: boolean) => void
  work?: {
    managed: Pick<ManagedRuns, 'mobileList' | 'mobileDraft' | 'state' | 'runNow' | 'mobilePortfolio'>
    assumptions?(): Promise<import('../../shared/agentWeekly').Assumptions>
    todosChanged(): void
    day?: import('./day').MobileDaySources
    agentGroups?(): unknown
    ensureGroups?(): Promise<void>
  }
  /** Codex's strict steer, on Orbit's owning connection. Recheck current immediately before the native RPC write. */
  steer?: {
    recorded?(runId: string): void
    current(runId: string, nativeRef: string, turnId: string): boolean
    send(runId: string, params: TurnSteerParams, current: () => boolean): Promise<TurnSteerResponse | undefined>
  }
}

export function targetOf(run: Run, home = false, includeCopilot = false): Target | undefined {
  if ((run.provider === 'copilot' && !includeCopilot) || (!home && run.provider !== 'claude') || !isCliProvider(run.provider) || run.origin !== 'orbit' || isObserved(run) || !run.nativeRef ||
      run.permissionProfile !== 'auto' || run.extraFolders.length || run.extraFoldersError ||
      run.stopping || run.stopUnfinished || !run.folder) return
  return { id: run.id, nativeRef: run.nativeRef, folder: run.folder }
}

export function selected(deps: MobileDeps, target: Target, run = getRun(deps.db, target.id), home = false, allowDone = false) {
  const { db } = deps
  if (!run || targetOf(run, home, deps.copilotHome?.() === true)?.nativeRef !== target.nativeRef || run.folder !== target.folder ||
      (run.provider === 'copilot' && (deps.interactive?.() !== true || deps.extended?.() === false)) ||
      heldElsewhere(deps, run) || deps.providerShown?.(run.provider) === false) return
  if (!allowDone) {
    const mark = runDoneMark(db, run)
    if (!mark) return
    if (home ? markHolds(mark.doneAt, runActivity(run)) : mark.doneAt !== null) {
      const offer = target.doneOffer
      if (!home || !offer || !deps.interactive?.() || !deps.saveSessionDone ||
          offer.revision !== deps.controlRevision?.() || offer.doneRevision !== mark.doneRevision) return
    }
  }
  return run
}

export const mobileTitle = (run: Run) => (run.sessionTitle || run.generatedTitle || run.title || 'Claude session').slice(0, 160)

// Fetch the exact input from the current Claude process. An id in the database
// alone cannot distinguish a cancelled approval from its replacement.
function approval({ db, claude, controlRevision }: MobileDeps, run: Run) {
  const open = listOpenPendingForRun(db, run.id)
  if (!open.length) return null
  const pending = open[0]
  if (open.length !== 1 || pending.kind !== 'approval') return
  if (run.provider !== 'claude') return
  const live = claude.currentRequest(run.id, pending.providerRequestId)
  const req = live?.request
  if (!live || req?.subtype !== 'can_use_tool' || req.tool_name !== 'Bash' || !isRecord(req.input)) return
  const { command, description, timeout } = req.input
  if (typeof command !== 'string' || !command.trim() || command.length > 4096 ||
      command.includes('\0') || toUSVString(command) !== command ||
      (description !== undefined && (typeof description !== 'string' || description.length > 4096 || toUSVString(description) !== description)) ||
      (timeout !== undefined && (!Number.isSafeInteger(timeout) || Number(timeout) < 0)) ||
      Object.keys(req.input).some(k => !['command', 'description', 'timeout'].includes(k))) return
  if (req.cwd !== undefined && req.cwd !== run.folder) return
  if (req.description !== undefined && (typeof req.description !== 'string' || req.description.length > 4096 ||
      toUSVString(req.description) !== req.description)) return
  const path = req.blocked_path
  if (path !== undefined && (typeof path !== 'string' || path.length > 2048 || toUSVString(path) !== path)) return
  // Older phones already render the entire command field verbatim. Put the complete review there too.
  const review = approvalJSON({ input: req.input, cwd: run.folder, requestedPath: path, reason: req.description })
  if (Buffer.byteLength(JSON.stringify(review)) > 12_000) return
  const generation = 'bash-v1:' + createHash('sha256').update(JSON.stringify([
    run.id, run.nativeRef, controlRevision?.(), pending.id, live.generation, review,
  ])).digest('hex')
  return { id: pending.id, generation, nativeGeneration: live.generation, command: review }
}

export interface SessionCompletion {
  generation: string
  done: boolean
  family?: { generation: string; sideCount: number }
}

function snapshot(read: ReturnType<typeof transcriptWindow>['read'], raw: Record<string, unknown>, deps: MobileDeps,
  run: Run, session: string, ask: ReturnType<typeof approval>, busy: boolean,
  turn?: ReturnType<typeof mobileTurn>, prompt?: MobilePrompt | PlanPrompt, completion?: SessionCompletion,
  settings?: ReturnType<typeof sessionSettings>, fastQueue = false, proposal?: string) {
  const { db } = deps
  const receiptID = fastQueue && raw.session === session && typeof raw.receiptID === 'string' &&
    raw.receiptID.length === 36 && operationUUID.test(raw.receiptID)
    ? raw.receiptID : undefined
  const controls = turn?.wire
  const toolProgress = raw.trackResultSeen === true && deps.extended?.() === true && !completion?.done &&
    !proposal && !prompt && ask === null ? mobileToolProgress(deps, run, turn?.start) : undefined
  const page = {
    status: 'ok' as const, session, title: mobileTitle(run), ...mobileComposerSupport, theme: mobileTheme(db),
    folder: run.folder,
    ...(deps.interactive?.() && { imageGrant: deps.controlRevision?.() }),
    ...(toolProgress ? { toolProgress } : {}),
    ...(settings ? { settings } : {}),
    ...(controls ? { controls, queueAttachments: true as const } : {}),
    ...(fastQueue ? { fastQueue: true as const } : {}),
    ...(receiptID ? { receiptID, receiptStatus: operationStatus(db, run.id, session + ':' + receiptID) } : {}),
    ...(completion ? { completion } : {}),
    ...(prompt ? { prompt } : {}),
    ...(proposal ? { reviewOnMac: true, blocked: proposal }
      : ask ? { command: ask.command, generation: ask.generation }
      : ask === undefined ? { reviewOnMac: true, blocked: 'Review this request on your Mac.' }
      : busy && !prompt ? { blocked: 'Waiting for the Mac to finish.' } : {}),
  }
  return read(db, run, deps.controlRevision?.(), page, raw)
}

// Persist 'unknown' until the provider confirms. Only a live operation can still be updating.
const changing = new WeakMap<DatabaseSync, Set<string>>()
const operationUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const replyKey = (id: string) => 'reply:' + id

function receiptStatus(db: DatabaseSync, runId: string, id: string, status: unknown) {
  if (status === 'unknown' && changing.get(db)?.has(id)) return 'updating'
  if (status === 'unknown' && deliveryPending(db, replyKey(id))) return 'sending'
  const queued = queuedFor(db, runId) === id
  return status === 'queued' && !queued ? 'dropped' : status === 'unknown' && queued ? 'sending' : status
}

function operationStatus(db: DatabaseSync, runId: string, id: string) {
  const prior = stmt(db, 'SELECT status FROM mobile_receipts WHERE id = ?').get(id)
  return String(receiptStatus(db, runId, id, prior?.status) ?? 'missing')
}

/** Home receipts disclose only an operation status. The caller has already authenticated the current Home grant. */
export function mobileHomeReceipt(db: DatabaseSync, card: string, operation: unknown) {
  const match = /^([^:\s]{1,80}):[A-Za-z0-9_-]{43}$/.exec(card)
  if (!match || typeof operation !== 'string' || !operation || operation.length > 80) return { status: 'denied' }
  return { status: operationStatus(db, match[1]!, card + ':' + operation) }
}

export function homeComposerFields(deps: MobileDeps) {
  const grant = deps.copilotHome?.() && deps.homeCopilotGrant?.()
  return { homeComposer: true as const, ...(grant && { homeCopilotGrant: grant }) }
}

async function deliverMobileMessage(deps: MobileDeps, run: Run, message: NonNullable<ReturnType<typeof mobileMessage>>,
  homeCard: string | undefined, guard: DeliveryGuard, restoreCancelled = false, resumeSignal?: AbortSignal) {
  const images = await saveAttachments(message.images).catch(() => undefined)
  if (!images) return 'invalid' // No send was attempted. A queued draft can safely be restored.
  try {
    guard()
  } catch {
    await discardAttachments(images)
    return 'invalid'
  }
  // A pairing limited to one conversation cannot authorize a new independent session.
  const stored = { text: message.text, images, ...(homeCard && homeComposerFields(deps)) }
  let dispatched = false
  const check: DeliveryGuard = dispatch => {
    if (dispatch && dispatched) throw new DeliveryCancelledError('Mobile delivery was already attempted')
    guard(dispatch)
    if (dispatch) dispatched = true
  }
  check.existingSessionOnly = true
  check.beforeResume = () => guard()
  check.resumeSignal = resumeSignal
  try {
    await sendOrDiscard(stored, () => oneDiscoveryPerAction(() => sendInOrbit(deps, run, stored, check)), isRecorded)
  } catch (err) {
    if (restoreCancelled && !dispatched && err instanceof DeliveryCancelledError) {
      return 'stale'
    }
    throw err
  }
  return dispatched ? 'accepted' : 'invalid'
}

// Reserve the id before dispatch. If Orbit quits or loses a receipt in the
// middle of a write, the phone can look it up but never dispatch it again.
export function mobileRun(deps: MobileDeps, target: Target, peer: string, active: () => boolean, card?: string, completion?: SessionCompletion,
  transcript = transcriptWindow()) {
  const { db, supervisor } = deps
  if (!card) retireInactiveDeliveries(db) // Home retires these when its connection opens.
  const current = () => active() ? selected(deps, target, undefined, !!card) : undefined
  const interactive = () => !!card && deps.interactive?.() === true
  const denied = { status: 'denied' }
  return async (sender: string, raw: unknown): Promise<(ReturnType<typeof snapshot> | { status: string }) & { replyDraft?: ReplyDraft; replyDraftsDisabled?: true }> => {
    if (sender !== peer || !isRecord(raw)) return denied
    const { action, id: operation, text, generation, draftRevision } = raw
    const completedRead = (action === 'read' || action === 'image') && completion?.done && interactive()
    const run = completedRead && active() ? selected(deps, target, undefined, true, true) : current()
    if (!run) {
      if (action === 'read') transcript.clear()
      return denied
    }
    const session = card ?? run.id
    if (action === 'image') {
      if (raw.session !== session) return denied
      return mobileImage(deps, run.id, raw, () => completedRead
        ? active() && interactive() && !!selected(deps, target, undefined, true, true)
        : !!current())
    }
    const busy = () => run.status !== 'idle' || !!supervisor.folderChangeBusy(run.id) || hasUncertainDelivery(db, run.id)
    const drafts = interactive() && deps.replyDrafts?.() === true && raw.session === session && typeof draftRevision === 'string' && draftRevision.length <= 64
    // A legacy phone cannot decode a larger draft, including one returned on a save conflict.
    const fitsPhone = (value: string) => raw.longText === true || value.length <= 32_000
    if (action === 'saveDraft') {
      if (!drafts || !draftRevision) return denied
      if (!validReplyText(text) || !fitsPhone(text) ||
          Object.keys(raw).some(key => !['action', 'session', 'text', 'draftRevision', 'longText'].includes(key))) {
        return { status: 'invalid' }
      }
      const replyDraft = saveReplyDraft(db, run, draftRevision, text, deps.replyDraftChanged)
      if (!fitsPhone(replyDraft.text)) return { status: 'conflict' }
      return { status: replyDraft.text === text ? 'ok' : 'conflict', replyDraft }
    }
    if (action === 'read') {
      const proposal = hasManagedReview(db, run.id)
      const enabled = interactive()
      const controls = enabled && !completion?.done
      // Completed conversations can take messages. Keep other actions on the Mac.
      const ask = proposal ? null : completion?.done
        ? (hasOpenPendingForRun(db, run.id) ? undefined : null)
        : approval(deps, run)
      const turn = enabled ? mobileTurn(deps, run, undefined, proposal || ask !== null) : undefined
      if (turn && completion?.done) turn.wire.stop = false
      let prompt: MobilePrompt | PlanPrompt | undefined
      let macReview: string | undefined
      if (proposal) {
        const { planGeneration } = raw
        const supported = !!card && !completion?.done && typeof planGeneration === 'string'
        if (supported && controls) prompt = mobilePlanReview(deps, run, turn?.start, planGeneration)?.wire
        if (!prompt) {
          macReview = supported && !deps.planReviews?.() && managedRequests(db).get(run.id)?.view?.action === 'revise'
            ? 'Enable plan reviews on your Mac.' : 'Review this proposal on your Mac.'
        }
      } else if (controls && ask === undefined) prompt = mobilePrompt(deps, run)?.wire
      const page = snapshot(transcript.read, raw, deps, run, session, ask, busy(), turn, prompt,
        completion, controls ? sessionSettings(deps, run) : undefined, enabled && !!supervisor.heldFor, macReview)
      // Only an opted-in phone allows a larger response. Keep draft bytes
      // independent of the transcript window and its unchanged digest.
      const replyDraft = drafts && page.status === 'ok' && readReplyDraft(db, run, draftRevision)
      if (typeof draftRevision === 'string' && page.status === 'ok' && (!drafts || (replyDraft && !fitsPhone(replyDraft.text)))) {
        return { ...page, replyDraftsDisabled: true }
      }
      return replyDraft ? { ...page, replyDraft } : page
    }
    if (raw.session !== session || typeof operation !== 'string' || !operation || operation.length > 80) return denied
    const id = card ? card + ':' + operation : operation
    const prior = stmt(db, 'SELECT hash, status FROM mobile_receipts WHERE id = ?').get(id)
    const priorStatus = receiptStatus(db, run.id, id, prior?.status)
    if (action === 'receipt') return { status: priorStatus ? String(priorStatus) : 'missing' }
    const shared = draftRevision !== undefined && (action === 'reply' || action === 'queue' || action === 'steer')
    if (shared && (!drafts || !draftRevision)) return { status: 'stale' }
    const reserve = (hash: string, status: string) => {
      const release = shared && typeof draftRevision === 'string' ? reserveReplyDraft(db, run, draftRevision, text) : undefined
      if (shared && !release) return
      try {
        stmt(db, 'INSERT INTO mobile_receipts(id,hash,status) VALUES(?,?,?)').run(id, hash, status)
        return { release }
      } catch (err) {
        release?.()
        throw err
      }
    }
    const clearDraft = () => {
      // Dispatch already checked permission. Retire only the accepted version,
      // even if controls were switched off while awaiting its receipt.
      if (shared && typeof draftRevision === 'string') {
        return replaceReplyDraft(db, run, draftRevision, '', deps.replyDraftChanged)
      }
    }
    if (controlActions.has(action)) {
      if (!interactive()) return denied
      // A later opt-in must never authorize an earlier pending write.
      const revision = deps.controlRevision?.()
      const interactiveRun = () => interactive() && deps.controlRevision?.() === revision ? current() : undefined
      const fields = action === 'sessionSetting' ? ['model', 'effort'] : action === 'queue' ? ['text', 'images'] : action === 'steer' ? ['text']
        : action === 'stop' ? ['confirmed'] : action === 'answer' ? ['answers'] : []
      if (shared) fields.push('draftRevision')
      if (Object.keys(raw).some(key => !['action', 'id', 'session', 'generation'].includes(key) && !fields.includes(key))) return { status: 'invalid' }
      // The control envelope keeps its limit. Bound message text and files separately.
      const { images, ...envelope } = raw
      if (action === 'queue' || action === 'steer') delete envelope.text
      if (Buffer.byteLength(JSON.stringify(envelope)) >= 8192) return { status: 'invalid' }
      const queuedMessage = action === 'queue' ? mobileMessage(text, images) : undefined
      if (action === 'queue' && (!queuedMessage || (images !== undefined && !queuedMessage.images.length))) return { status: 'invalid' }
      const hash = createHash('sha256').update(JSON.stringify([session, action, generation, text, raw.answers, raw.confirmed,
        ...(action === 'sessionSetting' ? [raw.model, raw.effort] : []),
        ...(queuedMessage ? attachmentHashInput(queuedMessage.images) : [])])).digest('hex')
      if (prior) return { status: prior.hash === hash ? String(priorStatus) : 'conflict' }
      if (action === 'sessionSetting') {
        const settings = sessionSettings(deps, run)
        if (!settings || settings.generation !== generation) return { status: 'stale' }
        const { model, effort } = raw
        const change = typeof model === 'string' && effort === undefined && settings.models.some(m => m.id === model)
          ? (check: () => () => void) => supervisor.setModel!(run.id, model, check)
          : typeof effort === 'string' && model === undefined && settings.efforts.includes(effort)
            ? (check: () => () => void) => supervisor.setEffort!(run.id, effort, check) : undefined
        if (!change) return { status: 'invalid' }
        stmt(db, "INSERT INTO mobile_receipts(id,hash,status) VALUES(?,?,'unknown')").run(id, hash)
        const pending = changing.get(db) ?? new Set<string>()
        changing.set(db, pending)
        pending.add(id)
        let status = 'stale'
        const apply = async () => {
          try {
            // Wait behind earlier desktop picks before validating. A provider can also wait behind a send.
            await change(() => {
              const latest = interactiveRun()
              if (!latest || sessionSettings(deps, latest)?.generation !== generation) throw new Error('Settings changed')
              status = 'refused'
              return () => {
                const current = interactiveRun()
                if (!current || hasManagedReview(db, current.id)) throw new Error('Mobile control changed')
              }
            })
            status = 'updated'
          } catch { /* A provider refusal rolls the change back in the supervisor. */ }
          pending.delete(id)
          // A peer can reconnect after dispatch but before acknowledgement.
          // Complete only the original reservation, never a replacement grant's request.
          stmt(db, "UPDATE mobile_receipts SET status = ? WHERE id = ? AND hash = ? AND status = 'unknown'").run(status, id, hash)
        }
        // The gateway handles one request at a time. Leave it free for Stop during a slow provider update.
        const settled = await waitAtMost(apply(), 250)
        return active() ? { status: settled ? status : 'updating' } : denied
      }
      if (action === 'savePlan' || action === 'dismissPlan') {
        if (!deps.planReviews?.() || !deps.answerManaged) return denied
        const review = mobilePlanReview(deps, run, mobileTurn(deps, run, undefined, true)?.start)
        if (!review || generation !== review.wire.generation) return { status: 'stale' }
        reserve(hash, 'unknown')
        // The same handler as the Mac composer consumes the live request and
        // validates the project, revision, schedule and affected connections.
        const status = await deps.answerManaged(run.id, review.id, action === 'savePlan')
          .then(() => 'answered', () => 'stale')
        stmt(db, 'UPDATE mobile_receipts SET status = ? WHERE id = ?').run(status, id)
        return active() ? { status } : denied
      }
      const turnAction = action === 'queue' || action === 'steer' || action === 'stop' ? action : undefined
      const turn = turnAction ? mobileTurn(deps, run, turnAction) : undefined
      const prompt = !turnAction && !hasManagedReview(db, run.id) && approval(deps, run) === undefined ? mobilePrompt(deps, run) : undefined
      if (typeof generation !== 'string' || generation !== (turnAction ? turn?.wire.generation : prompt?.wire.generation)) {
        return { status: 'stale' }
      }
      const message = action === 'steer' ? mobileMessage(text, undefined) : undefined
      const answer = prompt && mobileAnswer(prompt, action, raw.answers)
      if ((action === 'stop' && raw.confirmed !== true) || (action === 'steer' && !message) ||
          (!turnAction && !answer)) return { status: 'invalid' }
      if (action === 'queue' && (!turn?.wire.queue || supervisor.heldFor?.(run.id).length)) return { status: 'busy' }
      if (action === 'steer' && !turn?.wire.steer) return { status: 'stale' }
      const receipt = reserve(hash, action === 'queue' ? 'queued' : 'unknown')
      if (!receipt) return { status: 'stale' }
      const { release } = receipt
      if (queuedMessage && turn) {
        const cleared = clearDraft()
        release?.()
        const restore = cleared && typeof text === 'string' && text ? () => {
          replaceReplyDraft(db, run, cleared, text, deps.replyDraftChanged)
        } : undefined
        queueFollowUp(deps, run.id, id, turn.start, active, interactiveRun, (next, guard) =>
          deliverMobileMessage(deps, next, queuedMessage, card, guard, true).then(status => status === 'accepted'), restore)
        return { status: 'queued' }
      }
      const sameTurn = () => {
        const next = interactiveRun()
        const fresh = next && mobileTurn(deps, next, turnAction)
        return fresh?.wire.generation === generation ? fresh : undefined
      }
      let status = 'unknown'
      try {
        if (action === 'stop') {
          const stopped = turn?.stopTurn && await supervisor.interruptCurrentTurn?.(run.id, turn.stopTurn, () => !!sameTurn())
          if (stopped && turn && active()) dropQueuedFollowUp(db, run.id, turn.start)
          status = stopped ? 'stopRequested' : 'stale'
        } else if (action === 'steer' && turn?.codexTurn && message && deps.steer) {
          const stillSteerable = () => sameTurn()?.wire.steer === true
          const result = await oneDiscoveryPerAction(() => deps.steer!.send(run.id, {
            threadId: target.nativeRef, expectedTurnId: turn.codexTurn!, input: userInput({ text: message.text, images: [] }),
          }, stillSteerable))
          status = !result ? 'stale' : result.turnId === turn.codexTurn ? 'accepted' : 'unknown'
        } else if (prompt && answer) {
          const result = await supervisor.answer(prompt.id, answer, {
            generation: prompt.nativeGeneration,
            current: () => {
              const next = interactiveRun()
              return !!next && mobilePrompt(deps, next)?.wire.generation === generation
            },
          })
          status = result.ok ? 'answered' : 'stale'
        }
      } catch { /* A provider may have received the write. Keep the receipt reserved. */ }
      finally { release?.() }
      const steered = action === 'steer' && status === 'accepted' && message && getRun(db, run.id)?.nativeRef === target.nativeRef
      transaction(db, () => {
        if (steered) {
          clearDraft()
          appendEvent(db, run.id, { type: 'message', role: 'user', text: message.text, final: true, steer: true })
        }
        if (active() || (shared && status === 'accepted')) {
          stmt(db, 'UPDATE mobile_receipts SET status = ? WHERE id = ? AND hash = ?').run(status, id, hash)
        }
      })
      if (steered) deps.steer?.recorded?.(run.id)
      return active() ? { status } : denied
    }
    const message = action === 'reply' ? mobileMessage(text, raw.images) : undefined
    if (action === 'reply' && !message) return { status: 'invalid' }
    const hash = createHash('sha256').update(JSON.stringify([session, action, text, generation,
      ...(message ? attachmentHashInput(message.images) : [])])).digest('hex')
    if (prior) return { status: prior.hash === hash ? String(raw.pendingReceipt === true ? priorStatus : prior.status) : 'conflict' }
    if (hasManagedReview(db, run.id)) return { status: message ? 'busy' : 'stale' }
    const ask = approval(deps, run)
    const revision = deps.controlRevision?.()
    const key = replyKey(id)
    if (message) {
      if (!deliveryRoom(db, key, run.id) || ask !== null || busy()) return { status: 'busy' }
    } else if (action === 'allow' || action === 'deny') {
      if (!ask || ask.generation !== generation) return { status: 'stale' }
    } else return { status: 'invalid' }
    const receipt = reserve(hash, 'unknown')
    if (!receipt) return { status: 'stale' }
    const { release } = receipt
    if (message) return withDeliveryReceipt(db, key, run.id, raw.pendingReceipt, active, async lease => {
      let status = 'unknown'
      try {
        status = await deliverMobileMessage(deps, run, message, card, dispatch => {
          lease.signal.throwIfAborted()
          if (!current() || deps.controlRevision?.() !== revision || hasManagedReview(db, run.id) || listOpenPendingForRun(db, run.id).length) {
            throw new DeliveryCancelledError('Mobile session unavailable')
          }
          if (dispatch) lease.dispatched()
        }, raw.pendingReceipt === true, lease.signal)
      } catch { /* An attempted write may have reached the provider. */ }
      finally { release?.() }
      if (lease.signal.aborted) return denied
      if (status === 'accepted') clearDraft()
      if (active() || (shared && status === 'accepted')) {
        stmt(db, 'UPDATE mobile_receipts SET status = ? WHERE id = ? AND hash = ?').run(status, id, hash)
      }
      return active() ? { status } : denied
    })
    let status = 'unknown'
    try {
      if (ask) {
        const result = await supervisor.answer(ask.id, { kind: 'approval', decision: action === 'allow' ? 'accept' : 'decline' }, {
          generation: ask.nativeGeneration,
          current: () => {
            const latest = current()
            return !!latest && !hasManagedReview(db, run.id) && approval(deps, latest)?.generation === ask.generation
          },
        })
        status = result.ok ? 'answered' : 'stale'
      }
    } catch { /* Unknown delivery stays reserved. Never expose a provider error to the phone. */ }
    if (!active()) return denied
    stmt(db, 'UPDATE mobile_receipts SET status = ? WHERE id = ?').run(status, id)
    return { status }
  }
}
