import { createHash, randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { defaults, scorecard, summarize, type Summary } from '../../shared/agentWeekly'
import { calendarTemplate } from '../../shared/calendarAgent'
import { parseSchedule, SCHEDULE_KEY, weekBounds } from '../../shared/schedule'
import library from '../../shared/templates.json'
import { planTemplates } from '../../shared/workflowTemplates'
import { getSetting } from '../store/settings'
import { REPLY_DRAFT_LIMIT } from '../../shared/thread'
import { GROUP_LABEL_MAX } from '../../shared/board'
import { isRecord, isUuid } from '../../shared/guards'
import type { ManagedState } from '../../shared/managedRuns'
import type { AgentDraft } from '../../shared/portableAgents'
import { CLI_PROVIDERS, type Run, type Todo } from '../../shared/types'
import { proposalLabel } from './planReview'
import { hasManagedReview } from '../managedRequests'
import { DeliveryCancelledError } from '../providers/types'
import { heldOnBoard } from '../sessions'
import { afterCommit, stmt, transaction } from '../store/db'
import { externalSessionsOfRuns } from '../store/external'
import { objectUrl } from '../store/linkedWork'
import { getRun, lastEventSeq } from '../store/runs'
import { recentShiftRuns } from '../store/shifts'
import { closeTodo, createTodo, openTodoPage } from '../store/todos'
import { isLinkPreview, mobileDay } from './day'
import { excerpt, recordedText } from './exploreArtifacts'
import { selected, targetOf, type MobileDeps } from './run'

const pageSize = 16
const shiftLimit = 6
const shiftItemLimit = 4
const agentLimit = 12
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('base64url')
const status = (status: string) => ({ status })
function safeText(text: string, limit: number) {
  const visible = recordedText(text).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
  return visible.length > limit ? excerpt(visible, limit - 1) + '…' : visible
}

function taskText(value: unknown) {
  if (typeof value !== 'string' || value.length > REPLY_DRAFT_LIMIT || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) return
  return value.replace(/\r\n?/g, '\n').trim() || undefined
}

function taskDraft(text: string, longText: boolean) {
  if (!longText && text.length > 1000) return
  const draft = taskText(text)
  return draft && !/^[!/]/.test(draft) ? draft : undefined
}

interface StartScope {
  projectRuns(folder: string): Run[]
  model(provider: string, model: string): string | undefined
}

type AgentGroup = { id: string; label: string; order: number }

type WorkSource = NonNullable<MobileDeps['work']>

function indexAgentGroups(layout: unknown) {
  const membership = new Map<string, AgentGroup>()
  if (Array.isArray(layout)) {
    const ids = new Set<string>()
    for (const [order, group] of layout.entries()) {
      if (!isRecord(group)) continue
      const { id, label: name, members } = group
      if (!isUuid(id) || typeof name !== 'string' || !Array.isArray(members) || ids.has(id)) continue
      const label = safeText(name, GROUP_LABEL_MAX).trim()
      if (!label) continue
      ids.add(id)
      const entry = { id, label, order }
      for (const member of members) {
        if (isUuid(member)) membership.set(member, entry)
      }
    }
  }
  return membership
}

export function mobileWork(deps: MobileDeps, active: () => boolean, cardId: (run: Run) => string, startScope: () => StartScope,
  day = mobileDay(deps, cardId)) {
  const { db, work } = deps
  const epoch = randomUUID()
  const revision = () => [epoch, deps.controlRevision?.()]
  const permitted = () => active() && deps.interactive?.() === true

  function eligibleRun(id: string | null | undefined, managed = false) {
    if (!id) return
    const run = getRun(db, id)
    const target = run && targetOf(run, true, deps.copilotHome?.() === true)
    // Managed checks can continue after an automatic Done. A manual Done clears managedResult.
    return run && target && selected(deps, target, run, true, managed && run.managedResult === 'done') &&
      !heldOnBoard(deps, run, externalSessionsOfRuns(db, [id]).get(id) ?? null) ? run : undefined
  }

  function session(id: string | null | undefined, managed = false) {
    const run = eligibleRun(id, managed)
    return run && cardId(run)
  }

  function taskGeneration(todo: Todo) {
    return digest([revision(), todo.id, todo.lastEvent?.id, todo.state, todo.sent?.runId, todo.source?.runId])
  }

  function taskRow(todo: Todo, longText: boolean) {
    const source = eligibleRun(todo.source?.runId)
    const sourceSession = source && source.nativeRef === todo.source?.nativeRef && source.provider === todo.source?.provider
      ? cardId(source) : undefined
    const text = safeText(todo.text, 600)
    return { id: todo.id, text, dueOn: todo.dueOn, generation: taskGeneration(todo),
      canDraft: !!taskDraft(todo.text, longText), session: session(todo.sent?.runId) ?? sourceSession,
      linked: !!(todo.sent || todo.source) }
  }

  function shiftPage() {
    const runs = recentShiftRuns(db, shiftLimit + 1, shiftItemLimit + 1)
    return { status: 'ok', more: runs.length > shiftLimit, shifts: runs.slice(0, shiftLimit).map(({ run, active }) => ({
      id: run.id, title: safeText(run.name, 100), startedAt: run.startedAt,
      state: run.stopped ? 'stopped' : active ? 'active' : 'finished',
      more: run.items.length > shiftItemLimit,
      items: run.items.slice(0, shiftItemLimit).map(item => {
        const link = session(item.runId)
        return { id: item.id, title: safeText(item.task, 220), state: item.phase, check: item.check?.result,
          brief: link && item.summary ? safeText(item.summary, 350) : undefined, session: link, linked: !!item.runId }
      }),
    })) }
  }

  function agentRow(draft: AgentDraft, managed: NonNullable<MobileDeps['work']>['managed'], scope: StartScope, displayed?: ManagedState) {
    const ref = { id: draft.id, revision: draft.revision }
    const base = { id: ref.id, title: safeText(draft.definition.name, 120) }
    if (draft.imported || draft.definition.schemaVersion === 1) return { wire: { ...base, state: 'reference' } }
    const state = displayed ?? managed.state(ref)
    const binding = state.binding
    const current = eligibleRun(state.runId, true)
    const card = current && cardId(current)
    const needsReview = current && !current.stopping && (hasManagedReview(db, current.id) ||
      !!(current.nativeRef && deps.approvals?.forSession(current.provider, current.nativeRef).length))
    const model = binding && scope.model(binding.provider, binding.model)
    const witnesses = binding && !state.runId ? scope.projectRuns(binding.folder) : []
    // A saved session must still be reachable by Home. A first run can only
    // use a project Home already offers and the exact locally approved model.
    const canRun = state.canRun && binding?.approved && model && (state.runId ? current : witnesses.length > 0)
    const generation = canRun && binding ? digest([revision(), ref, binding.token, state.history[0]?.id,
      card, current && lastEventSeq(db, current.id), model]) : undefined
    const wire = {
      ...base, generation,
      state: !binding ? (state.error ? 'unavailable' : 'unconfigured') : !binding.approved ? 'needsReview' :
        state.busy ? 'busy' : generation ? 'ready' : 'unavailable',
      needsYou: current && (needsReview || state.needsYou),
      detail: needsReview ? proposalLabel(deps, current.id) : current && state.status ? safeText(state.status, 80) : undefined,
      project: generation && binding ? safeText(basename(binding.folder), 80) : undefined,
      model: generation ? model : undefined, scheduled: binding?.enabled, session: card, linked: !!state.runId,
      attempts: state.history.slice(0, 3).map(a => ({
        id: a.id, at: a.at, state: a.outcome, trigger: a.trigger,
        session: a.runId === state.runId ? card : session(a.runId, true), linked: !!a.runId,
      })),
    }
    return { wire, binding, current, witnesses }
  }

  const weeklyGrant = () => digest([revision(), deps.copilotHome?.(),
    CLI_PROVIDERS.map(provider => deps.providerShown?.(provider) !== false)])

  async function weeklyPage(source: WorkSource) {
    if (!deps.extended?.()) return status('locked')
    const grant = deps.controlRevision?.()
    const values = await source.assumptions?.() ?? defaults()
    if (!permitted() || !deps.extended() || deps.controlRevision?.() !== grant) return status('locked')
    const now = Date.now()
    const { start } = weekBounds(now, parseSchedule(getSetting(db, SCHEDULE_KEY)).timeZone)
    const { drafts, more, incomplete, portfolio } = source.managed.mobilePortfolio(agentLimit)
    const visible = new Map<string, boolean>()
    const included: Summary[] = []
    const rows = drafts.map(({ id, definition }) => {
      const title = safeText(definition.name, 120)
      const snapshot = portfolio[id]
      const row = summarize({ id, name: title, snapshot }, start, now, values)
      // A reconfigured agent may have history in a project this phone cannot open.
      if (row.attempts.some(({ runId }) => {
        if (!runId) return false
        if (!visible.has(runId)) visible.set(runId, !!eligibleRun(runId, true))
        return !visible.get(runId)
      })) return { id, title, reason: 'Review history on your Mac' }
      included.push(row)
      const { runs, useful, cost, runtime, saved, net, roi, reason } = row
      return { id, title, runs, useful, cost, runtime, saved, net, roi, reason }
    })
    const totals = scorecard(included)
    return { status: 'ok', generation: weeklyGrant(), weekly: { rows, totals }, more, incomplete }
  }

  let groupLayout: unknown
  let membership = new Map<string, AgentGroup>()
  function agentsPage(source: WorkSource) {
    const { managed } = source
    const { drafts, more, incomplete, states } = managed.mobileList(agentLimit)
    const scope = startScope()
    const layout = deps.extended?.() === true ? source.agentGroups?.() : undefined
    if (layout !== groupLayout) {
      membership = indexAgentGroups(layout)
      groupLayout = layout
    }
    const groups = new Set<AgentGroup>()
    const agents = drafts.map(draft => {
      const group = membership.get(draft.id)
      if (group) groups.add(group)
      return { ...agentRow(draft, managed, scope, states.get(draft.id)).wire, ...(group && { groupId: group.id }) }
    })
    const agentGroups = [...groups].sort((a, b) => a.order - b.order).map(({ id, label }) => ({ id, label }))
    return { status: 'ok', agents, more, incomplete, ...(agentGroups.length > 0 && { agentGroups }) }
  }

  function receipt(id: string, hash?: string) {
    const prior = stmt(db, 'SELECT hash, status FROM mobile_receipts WHERE id=?').get(id)
    if (!prior) return
    return status(hash && prior.hash !== hash ? 'conflict' : String(prior.status))
  }

  const reserve = (id: string, hash: string, value: string) =>
    stmt(db, 'INSERT INTO mobile_receipts(id,hash,status) VALUES(?,?,?)').run(id, hash, value)

  return async (raw: Record<string, unknown>) => {
    const { action, id, text, offset, workSection, workTarget, generation, confirmed } = raw
    const only = (...fields: string[]) => Object.keys(raw).every(key => key === 'action' || fields.includes(key))
    if (isLinkPreview(raw)) {
      const result = await day.read(raw, active)
      // Installed phones interpret invalid as an older Mac, even for a broken URL in a valid preview request.
      const brokenLink = result.status === 'invalid' && workSection === 'resolve' &&
        typeof workTarget === 'string' && only('workSection', 'workTarget')
      return result.status === 'locked' || brokenLink ? status('unavailable') : result
    }
    if (!work) return status('unsupported')
    if (!permitted()) return status('locked')
    try {
      if (action === 'work') {
        if (work.ensureGroups && deps.extended?.() && workSection === 'agents') {
          const grant = deps.controlRevision?.()
          await work.ensureGroups()
          if (!permitted() || !deps.extended() || deps.controlRevision?.() !== grant) return status('locked')
        }
        if (workSection === 'today' || workSection === 'reminders' || workSection === 'links') {
          return deps.extended?.() === false ? status('locked') : day.read(raw, active)
        }
        const start = offset ?? 0
        if (workSection === 'tasks' && only('workSection', 'offset', 'longText') &&
            typeof start === 'number' && Number.isSafeInteger(start) && start >= 0) {
          const rows = openTodoPage(db, pageSize + 1, start)
          const tasks = rows.slice(0, pageSize).map(row => taskRow(row, raw.longText === true))
          return { status: 'ok', tasks, more: rows.length > pageSize }
        }
        if (workSection === 'templates' && only('workSection')) {
          const templates = [calendarTemplate, ...library, ...planTemplates].map(({ name, category, summary, scope }) =>
            ({ name, category, summary, scope }))
          return { status: 'ok', templates }
        }
        if (workSection === 'roi' && only('workSection', 'generation')) {
          if (generation === undefined) return await weeklyPage(work)
          // Recheck the displayed report's grant without rereading attempts or saved settings.
          return status(deps.extended?.() && generation === weeklyGrant() ? 'unchanged' : 'locked')
        }
        if (workSection === 'shifts' && only('workSection')) return shiftPage()
        if (workSection === 'agents' && only('workSection')) return agentsPage(work)
        return status('invalid')
      }

      if (action === 'workTaskDraft') {
        if (!isUuid(workTarget) || !only('workTarget', 'generation', 'longText')) return status('invalid')
        const todo = openTodoPage(db, 1, 0, workTarget)[0]
        if (!todo || taskGeneration(todo) !== generation) return status('stale')
        const draft = taskDraft(todo.text, raw.longText === true)
        return draft ? { status: 'ok', workDraft: draft } : status('unavailable')
      }
      if (!isUuid(id)) return status('invalid')
      // This namespace cannot address a Home thread or a single-session receipt.
      const key = 'work/' + createHash('sha512').update(id.toLowerCase()).digest('base64url')
      if (action === 'workReceipt') return only('id') ? receipt(key) ?? status('missing') : status('invalid')
      const hash = digest([action, text, workTarget, generation])
      const commitTask = (change: () => void) => transaction(db, () => {
        change()
        reserve(key, hash, 'accepted')
        afterCommit(db, () => work.todosChanged())
        return status('accepted')
      })
      if (action === 'workTaskAdd' || action === 'workMeetingTaskAdd') {
        const meeting = action === 'workMeetingTaskAdd'
        if (meeting && deps.extended?.() !== true) return status('locked')
        const captured = taskText(text)
        if (!captured || !(meeting ? only('id', 'text', 'workTarget', 'generation') : only('id', 'text'))) return status('invalid')
        const prior = receipt(key, hash)
        if (prior) return prior
        const create = () => createTodo(db, { text: captured, by: 'chad', origin: 'manual' })
        if (!meeting) return commitTask(create)
        // withMeeting owns the transaction. Check for concurrent retries after reading Plan.
        return await day.withMeeting(workTarget, generation, active, link => {
          const prior = receipt(key, hash)
          if (prior) return prior
          link(objectUrl(db, 'task', create().id))
          reserve(key, hash, 'accepted')
          afterCommit(db, () => work.todosChanged())
          return status('accepted')
        })
      }
      if (!isUuid(workTarget) || typeof generation !== 'string' || generation.length !== 43) return status('invalid')
      if (action === 'workTaskDone') {
        if (!only('id', 'workTarget', 'generation')) return status('invalid')
        const prior = receipt(key, hash)
        if (prior) return prior
        const todo = openTodoPage(db, 1, 0, workTarget)[0]
        if (!todo || taskGeneration(todo) !== generation) return status('stale')
        return commitTask(() => { closeTodo(db, workTarget, 'chad', 'closed') })
      }
      if (action !== 'workAgentRun' || confirmed !== true || !only('id', 'workTarget', 'generation', 'confirmed')) return status('invalid')
      const prior = receipt(key, hash)
      if (prior) return prior

      let draft: AgentDraft
      try { draft = work.managed.mobileDraft(workTarget) } catch { return status('stale') }
      const { wire, current, binding, witnesses } = agentRow(draft, work.managed, startScope())
      if (!binding || generation !== wire.generation) return status('stale')
      const original = deps.controlRevision?.()
      const sameGrant = () => permitted() && deps.controlRevision?.() === original
      const priorCard = current && cardId(current)
      const witnessIds = new Set(witnesses?.map(run => run.id))
      let dispatching = false
      const refuse = () => { throw new DeliveryCancelledError('Mobile access changed') }
      const guard = (dispatch?: boolean) => {
        if (!sameGrant()) refuse()
        const scope = startScope()
        const run = eligibleRun(current?.id, true)
        const eligible = current ? run && cardId(run) === priorCard
          : scope.projectRuns(binding.folder).some(run => witnessIds.has(run.id))
        if (!eligible || !scope.model(binding.provider, binding.model)) refuse()
        if (dispatch) dispatching = true
      }
      reserve(key, hash, 'unknown')
      let outcome = 'accepted'
      try {
        await work.managed.runNow({ id: draft.id, revision: draft.revision }, binding.token, guard)
      } catch {
        outcome = dispatching ? 'unknown' : 'failed'
      }
      if (!active()) return status('denied')
      try { stmt(db, 'UPDATE mobile_receipts SET status=? WHERE id=?').run(outcome, key) }
      catch { outcome = 'unknown' }
      return sameGrant() ? status(outcome) : status('locked')
    } catch {
      return status('failed')
    }
  }
}
