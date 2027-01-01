import { automationCatalog, publicTopic, type EventTool } from '../../shared/automation'
import { sessionSource } from '../automation/sources'
import { parseIntent } from '../automation/subscriptions'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { asStructured, planContent, planSummary } from '../../shared/agentPlan'
import { isRecord, isUuid } from '../../shared/guards'
import {
  hasManagedSchedule, managedEffort, managedModelError, managedSchedule, MANAGED_ACTIONS, type ManagedConfig, type ManagedConversation,
  type ManagedDraft, type ManagedModel, type ManagedRequest,
} from '../../shared/managedRuns'
import { followsRevision } from '../../shared/managedWorkflows'
import { parsePortableDefinition, type AgentDraft, type Revision } from '../../shared/portableAgents'
import type { MANAGED_TOOLS } from '../../shared/sessionToolNames'
import { isTerminal } from '../../shared/status'
import { isCliProvider, type CliProvider } from '../../shared/types'
import { tooBroad } from '../approvals/protocol'
import { managedRequests, type Pending } from '../managedRequests'
import { projectFolder, type ManagedRuns } from '../managedRuns'
import { isInside, orbitHome, realOrSelf } from '../paths'
import type { PortableAgents } from '../portableAgents'
import { belowWorktree, isProtectedFolder } from '../protectedPaths'
import { requiresAgentReview } from '../sessions'
import { stmt, transaction } from '../store/db'
import { withFailureText } from '../store/managedAttempts'
import { getRun } from '../store/runs'
import { resolveChildProject, userWords } from './directedChild'
import { userAskedFor } from './managedIntent'
import { waitBudgetMs } from './launch'

type Project = ReturnType<typeof projectFolder>
type Tool = keyof typeof MANAGED_TOOLS | EventTool
type Proposal = Omit<Pending, 'resolve' | 'cancel' | 'cleanup' | 'expiresAt' | 'reissued'>
type Prepared = { proposal: Proposal; provider: CliProvider; allowIntent: boolean }
// An auto-done change rides on configure. Each direction is its own action, apart from other settings.
const actionKey = (runId: string, view: ManagedRequest) => JSON.stringify([runId, view.draft.id, view.action, view.autoDone])
type Missed = {
  notice: NonNullable<ManagedConversation['cancelled']>
  proposal: Proposal
  tool: Tool
  args: Record<string, unknown>
  review?: { id: string; expiresAt: number }
}

const REF = ['id', 'revision', 'bindingVersion']
const REQUEST_LIFETIME_MS = 30 * 60_000
const asManaged = (draft: AgentDraft): ManagedDraft | null =>
  draft.definition.schemaVersion !== 1 && !draft.imported
    ? { id: draft.id, revision: draft.revision, definition: draft.definition } : null

const accepted = (view: ManagedRequest) =>
  'Request accepted and applied.' + (view.disconnected?.length
    ? ' Removed connections. Offer to restore only through separate request_event_subscription reviews with fresh binding versions. ' + JSON.stringify(view.disconnected) : '') +
  (view.workflows ? ' ' + followsRevision(view.workflows) : '') + (view.proposed ? ' Saved revision ' + view.proposed.revision + '.' : '')

function only(args: Record<string, unknown>, keys: readonly string[], message = 'Unexpected managed agent argument.') {
  if (Object.keys(args).some((key) => !keys.includes(key))) throw new Error(message)
}

function revisePlan(definition: ManagedDraft['definition'], args: Record<string, unknown>) {
  const { instructions = definition.instructions, plan } = args
  if (plan === undefined) {
    if (args.instructions === undefined) throw new Error('Supply instructions or plan sections to revise.')
    return { ...definition, instructions }
  }
  if (!isRecord(plan) || !Object.keys(plan).length) throw new Error('Supply at least one plan section to revise.')
  const structured = asStructured(definition)
  return { ...structured, instructions, plan: { ...structured.plan, ...plan } }
}

/** The session tool can only stage a proposal. Only the user can answer through the composer or an authorized phone review. */
export class ManagedAgentConversation {
  private readonly pending: Map<string, Pending>
  // A cancelled tool call never becomes live again. Keep only the most recent
  // proposal per conversation, in memory and outside typed answers and Needs you.
  private readonly missed = new Map<string, Missed>()
  // Dismissing or replacing a notice must not turn the same words into approval.
  // Keep only action identifiers, independent of the recoverable proposals.
  private readonly withdrawn = new Set<string>()

  constructor(
    private readonly db: DatabaseSync,
    private readonly agents: PortableAgents,
    private readonly managed: ManagedRuns,
    private readonly home: string,
    private readonly changed: (runId: string) => void,
  ) {
    this.pending = managedRequests(db)
  }

  private caller(runId: string, source: 'tool' | 'recovery') {
    const run = getRun(this.db, runId)
    if (!run || run.origin !== 'orbit' || !isCliProvider(run.provider) || !run.nativeRef)
      throw new Error('Open a started Orbit session to manage agents.')
    // Only the user's native review can originate after Stop. Never race a Stop in progress.
    return { folder: run.folder, provider: run.provider, ended: run.stopping || (source === 'tool' && isTerminal(run.status)) }
  }

  private project(folder: string): Project | null {
    try {
      const project = projectFolder(folder)
      if (!tooBroad(project.folder, realpathSync(this.home)) &&
          !isProtectedFolder(belowWorktree(project.folder.split(sep).filter(Boolean)))) return project
    } catch {
      // A missing or unreadable project has no MCP scope.
    }
    return null
  }

  private selectProject(value: unknown): Project {
    if (typeof value !== 'string' || !value.trim()) throw new Error('Choose a project folder.')
    const path = resolveChildProject(this.db, value, this.home)
    const project = this.project(path)
    if (!project || isInside(realOrSelf(orbitHome()), project.folder))
      throw new Error('Choose an accessible, unprotected project folder.')
    return project
  }

  private scoped(record: AgentDraft, runId: string, project: Project | null) {
    const draft = asManaged(record)
    if (!draft) return
    try {
      const binding = this.managed.bindingSummary(draft)
      const visible = binding
        ? binding.folder === project?.folder && binding.folderId === project.folderId
        : record.sourceRunId === runId
      if (visible)
        return { draft, updatedAt: record.updatedAt, schedule: binding?.schedule ?? null }
    } catch {
      // An unreadable binding cannot establish project scope.
    }
  }

  /** An investigation has one target. Scratch gets no project access until the user approves a repair. */
  private records(project: Project | null, scope: ReturnType<ManagedRuns['investigation']>) {
    if (!scope) return this.agents.list().drafts
    if (!scope.folderId || scope.folderId !== project?.folderId) return []
    try {
      return [this.agents.get(scope.id)]
    } catch {
      return [] // Archived or unreadable.
    }
  }

  private list(runId: string, project: Project | null, scope: ReturnType<ManagedRuns['investigation']>) {
    const names = new Map<string, number>()
    const entries = this.records(project, scope).flatMap(record => {
      const entry = this.scoped(record, runId, project)
      if (!entry) return []
      const key = entry.draft.definition.name.trim().toLowerCase()
      names.set(key, (names.get(key) ?? 0) + 1)
      return [{ ...entry, key }]
    })
    return entries.map(({ draft: { id, revision, definition }, key, updatedAt, schedule }) => ({
      id, revision, name: definition.name,
      ...(names.get(key)! > 1 && { updatedAt, preview: planSummary(definition).slice(0, 160), schedule }),
    }))
  }

  private removeProposal(runId: string, requestId: string, outcome: 'accepted' | 'dismissed' | 'cancelled' | 'expired' = 'expired') {
    const request = this.pending.get(runId)
    if (!request || request.view.id !== requestId) return
    request.cleanup()
    if (outcome !== 'accepted') request.resolve('Request ' + outcome + '. No changes applied.')
    this.pending.delete(runId)
    this.changed(runId)
  }

  archive(ref: Revision) {
    this.managed.archive(ref)
    for (const [runId, { proposal: { view } }] of this.missed) {
      if (view.draft.id === ref.id || view.replace?.draft.id === ref.id) this.clearMissed(runId)
    }
    for (const [runId, { view }] of this.pending) {
      if (view.draft.id === ref.id || view.replace?.draft.id === ref.id) this.removeProposal(runId, view.id)
    }
  }

  private proposal(runId: string) {
    const request = this.pending.get(runId)
    if (request && request.expiresAt <= Date.now()) {
      request.cancel('expired')
      return undefined
    }
    return request
  }

  conversation(runId: string, requestOnly = false): ManagedConversation {
    const run = getRun(this.db, runId)
    if (!run || run.origin !== 'orbit' || !isCliProvider(run.provider)) return { drafts: [], request: null }
    const request = this.proposal(runId)?.view ?? null
    const cancelled = this.missed.get(runId)?.notice
    if (requestOnly) return { drafts: [], request, cancelled }
    const project = this.project(run.folder)
    return {
      drafts: this.records(project, this.managed.investigation(runId)).flatMap(record => {
        const draft = record.sourceRunId === runId ? asManaged(record) : this.scoped(record, runId, project)?.draft
        return draft ? [draft] : []
      }),
      request, cancelled,
    }
  }

  conversationState(runId: string, draft: Revision, observe?: Parameters<ManagedRuns['state']>[2]) {
    const run = getRun(this.db, runId)
    let project: Project | null = null
    if (run?.origin === 'orbit' && isCliProvider(run.provider)) {
      try {
        project = projectFolder(run.folder)
      } catch {
        // Native discovery still shows its source drafts; unavailable folders have no attempt history.
      }
    }
    return this.managed.state(draft, project, observe)
  }

  private scopedDraft(runId: string, project: Project | null, args: Record<string, unknown>) {
    if (!isUuid(args.id) || typeof args.revision !== 'number' || !Number.isSafeInteger(args.revision) || args.revision < 1)
      throw new Error('List managed agents and use a current agent ID and revision.')
    const outsideScope = 'This managed agent is unavailable in the session’s scope.'
    let record: AgentDraft
    try {
      record = this.agents.get(args.id)
    } catch {
      throw new Error(outsideScope)
    }
    const draft = this.scoped(record, runId, project)?.draft
    if (!draft) throw new Error(outsideScope)
    if (draft.revision !== args.revision) throw new Error('This agent changed. List managed agents again.')
    return draft
  }

  call(runId: string, tool: Exclude<Tool, 'request' | 'repair' | 'request_event_subscription'>, args: Record<string, unknown>): string
  call(runId: string, tool: Tool, args: Record<string, unknown>, signal?: AbortSignal): string | Promise<string>
  call(runId: string, tool: Tool, args: Record<string, unknown>, signal?: AbortSignal) {
    const result = this.prepare(runId, tool, args)
    if (typeof result === 'string') return result
    return this.review(runId, result, tool, args, signal)
  }

  private prepare(runId: string, tool: Tool, args: Record<string, unknown>, source: 'tool' | 'recovery' = 'tool'): string | Prepared {
    const run = this.caller(runId, source)
    if (tool === 'orbit_events') {
      only(args, [])
      return JSON.stringify(automationCatalog)
    }
    if (tool === 'repair') {
      only(args, ['destinationFolder', 'enable'])
      if (run.ended) throw new Error('This turn has stopped.')
      if (typeof args.enable !== 'boolean') throw new Error('Choose whether to resume the saved schedule.')
      const caller = projectFolder(run.folder)
      const { draft, config, token, timeZone } = this.managed.folderRepair(runId, caller)
      if (args.enable && !hasManagedSchedule(config)) throw new Error('There is no saved schedule to resume.')
      const destination = this.selectProject(args.destinationFolder === undefined ? config.folder : args.destinationFolder)
      if (args.destinationFolder === undefined && destination.folder !== config.folder)
        throw new Error('The saved path now points elsewhere. Ask which project folder to use.')
      const view: ManagedRequest = {
        id: randomUUID(), action: 'configure', folderRepair: true, draft, timeZone, enable: args.enable,
        config: { ...config, folder: destination.folder },
        ...(destination.folder !== config.folder && { moveFrom: config.folder }),
      }
      view.disconnected = this.managed.configurationImpact(draft, destination, view.config!)
      return { proposal: { view, caller, project: caller, destination, token }, provider: run.provider, allowIntent: false }
    }
    const investigation = this.managed.investigation(runId)
    if (investigation && tool.includes('event_')) throw new Error('Use a project session to manage subscriptions.')
    if (investigation && (!investigation.folderId || (tool !== 'list' && args.id !== investigation.id))) {
      if (tool === 'list') return '[]'
      throw new Error('Only the investigated agent in its verified project is available.')
    }
    // An interview can originate at home. Only a safe project can be the working folder.
    const caller = args.projectFolder === undefined ? this.project(run.folder) : projectFolder(run.folder)
    const project = args.projectFolder === undefined ? caller : this.selectProject(args.projectFolder)
    if (tool === 'list') {
      only(args, ['projectFolder'])
      return JSON.stringify(this.list(runId, project, investigation))
    }
    if (investigation && investigation.folderId !== project?.folderId)
      throw new Error('Only the investigated agent in its verified project is available.')
    if (tool === 'list_event_sources' || tool === 'explain_event_subscription') {
      const launch = sessionSource(this.db, runId)
      if (!project || !launch || project.folder !== launch.folder || project.folderId !== launch.scope)
        throw new Error('Use a new Orbit session started in the verified project.')
      if (tool === 'list_event_sources') {
        only(args, ['topic', 'cursor'])
        const cursor = args.cursor === undefined ? Number.MAX_SAFE_INTEGER : args.cursor
        if (typeof args.topic !== 'string' || !publicTopic(args.topic) ||
            typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor <= 0)
          throw new Error('Choose a public topic and a valid page cursor.')
        return JSON.stringify(this.managed.sources(project, args.topic, cursor))
      }
      only(args, ['subscriptionId'])
      if (!isUuid(args.subscriptionId)) throw new Error('Use a saved subscription ID.')
      return JSON.stringify(this.managed.explain(project, args.subscriptionId))
    }
    if (tool === 'list_event_subscriptions' || tool === 'verify_event_subscription' || tool === 'event_delivery_history') {
      const list = tool === 'list_event_subscriptions'
      only(args, list ? ['projectFolder'] : ['projectFolder', 'subscriptionId'])
      if (!project) throw new Error('Choose a verified project.')
      const id = args.subscriptionId
      if (!list && !isUuid(id)) throw new Error('Use a saved subscription ID.')
      return JSON.stringify(this.managed.subscriptions(project, isUuid(id) ? id : undefined, tool === 'event_delivery_history'))
    }
    if (tool !== 'request' && tool !== 'request_event_subscription') only(args, ['id', 'revision', 'projectFolder'])
    const draft = this.scopedDraft(runId, project, args)
    const settingsOnly = tool === 'request_event_subscription' ||
      (tool === 'request' && args.action !== 'run_now' && args.destinationFolder === undefined)
    const { models, binding, ...state } = settingsOnly
      ? { ...this.managed.reviewSettings(draft), busy: false, canRun: false }
      : this.managed.state(draft, caller)
    const bindingVersion = binding?.token ?? null
    if (tool === 'request_event_subscription') {
      only(args, [...REF, 'projectFolder', 'topic', 'source', 'action', 'enabled', 'pauseSchedule', 'reports'])
      if (!caller || !project || run.ended || !binding || binding.token !== args.bindingVersion)
        throw new Error('Read the approved agent in a started project session again.')
      if (typeof args.enabled !== 'boolean' || (args.pauseSchedule !== undefined && typeof args.pauseSchedule !== 'boolean'))
        throw new Error('Choose whether to enable this subscription.')
      const event = this.managed.reviewEvent(draft, parseIntent(args), args.enabled, args.pauseSchedule === true)
      const view: ManagedRequest = { id: randomUUID(), action: 'configure', draft, config: binding, event, timeZone: state.timeZone }
      return { proposal: { view, caller, project, destination: project, token: bindingVersion }, provider: run.provider, allowIntent: false }
    }
    if (tool !== 'request') {
      const { token: _token, ...settings } = binding ?? {}
      const { name, ...definition } = draft.definition
      return JSON.stringify({
        id: draft.id, revision: draft.revision, name, bindingVersion,
        binding: binding ? settings : null, ...state,
        ...('history' in state && { history: withFailureText(this.db, draft.id, state.history) }),
        ...(tool === 'read' && { ...definition, models }),
      })
    }

    if (run.ended) throw new Error('This turn has stopped.')
    if (!caller || !project) throw new Error('Choose an accessible project in Orbit.')
    if (args.bindingVersion !== bindingVersion) throw new Error('Run settings changed. Read the managed agent again.')
    const action = MANAGED_ACTIONS.find((value) => value === args.action)
    if (!action) throw new Error('Choose a managed agent action.')
    const fields = [...REF, 'action', 'projectFolder']
    let destination = project
    const view: ManagedRequest = { id: randomUUID(), action, draft, config: binding, timeZone: state.timeZone }
    let finishedAttempt: string | undefined
    if (action === 'revise' || action === 'rename') {
      only(args, action === 'revise' ? [...fields, 'instructions', 'plan'] : [...fields, 'name'])
      const definition = parsePortableDefinition(action === 'revise'
        ? revisePlan(draft.definition, args)
        : { ...draft.definition, name: args.name })
      if (definition.schemaVersion === 1 || isDeepStrictEqual(definition, draft.definition)) throw new Error('Propose a change.')
      view.proposed = { id: draft.id, revision: draft.revision + 1, definition }
      view.enable = binding?.enabled
      view.disconnected = this.managed.revisionImpact(draft.id)
      const workflows = this.managed.revisionWorkflows(draft.id)
      if (workflows.length) view.workflows = workflows
    } else if (action === 'configure' && args.autoDone !== undefined) {
      only(args, [...fields, 'autoDone'], 'Change autoDone in a request of its own.')
      if (!binding) throw new Error('Configure this agent in Orbit first.')
      if (typeof args.autoDone !== 'boolean') throw new Error('Choose whether successful runs are marked done.')
      if (args.autoDone === !!binding.autoDone) throw new Error('Propose a change.')
      view.autoDone = args.autoDone
    } else if (action === 'configure') {
      only(args, [...fields, 'destinationFolder', 'provider', 'model', 'effort', 'time', 'cadence', 'days', 'cron', 'slackCheck', 'enable', 'replace'])
      if (args.enable !== undefined && typeof args.enable !== 'boolean') throw new Error('Choose whether to enable the schedule.')
      if (args.destinationFolder !== undefined) destination = this.selectProject(args.destinationFolder)
      const moving = binding && destination.folder !== binding.folder
      if (moving) {
        view.moveFrom = binding.folder
        if (state.busy) {
          if (state.runId !== runId) throw new Error('Wait for the managed session to finish before moving the agent.')
          finishedAttempt = this.managed.detachableAttempt(draft.id)
        }
      }
      const inherit = binding && (moving || !!investigation)
      const settings = inherit ? {
        provider: binding.provider, model: binding.model, time: args.cadence === 'cron' ? null : binding.time, cadence: binding.cadence,
        cron: args.cadence === undefined || args.cadence === 'cron' ? binding.cron : undefined,
        days: args.cadence === undefined || args.cadence === 'custom' ? binding.days : undefined,
        ...args,
      } : args
      view.config = this.requestConfig(settings, destination, binding, models)
      const scheduled = hasManagedSchedule(view.config)
      // A new schedule defaults on, but replacing another agent still needs explicit enablement.
      const defaultEnable = binding ? !!inherit && binding.enabled : scheduled && args.replace === undefined
      view.enable = args.enable ?? defaultEnable
      if (view.enable && !scheduled) throw new Error('Set a schedule time before enabling the schedule.')
    } else {
      only(args, action === 'enable' ? [...fields, 'replace'] : fields)
      if (!binding && action !== 'archive') throw new Error('Configure this agent in Orbit first.')
      if (action === 'enable' && (!binding?.approved || !hasManagedSchedule(binding)))
        throw new Error('Approve a revision with a schedule time first.')
      if (action === 'pause' && !binding?.enabled) throw new Error('The schedule is already paused.')
      if (action === 'run_now' && !state.canRun) throw new Error('The agent is not ready to run. Verify its state.')
      if (action === 'detach') {
        if (!binding?.approved) throw new Error('Approve this revision before detaching.')
        finishedAttempt = this.managed.detachableAttempt(draft.id)
      }
    }
    if ((action === 'configure' || action === 'approve') && view.config && view.autoDone === undefined)
      view.disconnected = this.managed.configurationImpact(draft, destination, view.config)
    if (action === 'archive' || action === 'detach') view.disconnected = this.managed.revisionImpact(draft.id)
    let replaceToken: string | undefined
    if (args.replace !== undefined) {
      if (investigation) throw new Error('An investigation cannot replace another agent’s schedule.')
      if (!isRecord(args.replace) || (action !== 'enable' && !view.enable))
        throw new Error('Replacement requires enabling a schedule.')
      only(args.replace, REF)
      const old = this.scopedDraft(runId, destination, args.replace)
      const previous = this.managed.reviewSettings(old).binding
      if (old.id === draft.id || !previous?.enabled || previous.token !== args.replace.bindingVersion)
        throw new Error('Read a different active schedule to replace.')
      view.replace = { draft: old, config: previous }
      replaceToken = previous.token
    }

    // Scheduling alone does not grant a new Slack source or remove an existing filter.
    const checkChanged = action === 'configure' && JSON.stringify(binding?.slackCheck) !== JSON.stringify(view.config?.slackCheck)
    // A default can select “Approve and enable” in review, but cannot authorize runs by itself.
    const defaultStart = action === 'configure' && !binding && view.enable && args.enable === undefined
    // Only the agent's current conversation can take a correction as permission
    // to revise its own approved plan. A historical link conveys no authority.
    const needsPlanReview = action === 'revise' && (!binding?.approved || state.runId !== runId)
    return {
      proposal: { view, caller, project, destination, token: bindingVersion, replaceToken, finishedAttempt },
      provider: run.provider,
      allowIntent: !investigation && !checkChanged && !needsPlanReview && !defaultStart && !view.disconnected?.length,
    }
  }

  private review(runId: string, { provider, proposal, allowIntent }: Prepared, tool: Tool, args: Record<string, unknown>, signal?: AbortSignal) {
    if (this.proposal(runId)) throw new Error('This session already has a request. Review or dismiss it in Orbit.')
    signal?.throwIfAborted()
    const { view } = proposal
    // Repeating a withdrawn action needs a fresh click, even if the provider
    // submits it as a new tool call while interpreting the user's response.
    const key = actionKey(runId, view)
    const reissued = this.withdrawn.has(key)
    const words = allowIntent && !reissued && userWords(this.db, getRun(this.db, runId)!)
    if (words && userAskedFor(words.texts, view) && !requiresAgentReview(this.db, runId)) {
      this.clearMissed(runId)
      return this.apply(runId, proposal)
        .then(() => accepted(view) + ' The user asked for it in their message, so it applied without a separate review.')
    }
    const lifetime = Math.min(REQUEST_LIFETIME_MS, waitBudgetMs(provider))
    return new Promise<string>((resolve) => {
      const cancel = (reason: 'cancelled' | 'expired' = 'cancelled') => {
        if (this.pending.get(runId)?.view.id !== view.id) return
        this.withdrawn.delete(key)
        if (this.withdrawn.size >= 1024) this.withdrawn.delete(this.withdrawn.values().next().value!)
        this.withdrawn.add(key)
        if (this.missed.size >= 50) this.clearMissed(this.missed.keys().next().value!)
        const notice = { id: randomUUID(), name: view.draft.definition.name, reason }
        // A named project was resolved when the user saw the request. Keep its
        // exact target instead of searching project history for that name again.
        const inputs = { ...args }
        if (args.projectFolder !== undefined) inputs.projectFolder = proposal.project.folder
        if (args.destinationFolder !== undefined) inputs.destinationFolder = proposal.destination.folder
        this.missed.set(runId, { notice, proposal, tool, args: inputs })
        this.removeProposal(runId, view.id, reason)
      }
      const abort = () => cancel()
      const timer = setTimeout(() => cancel('expired'), lifetime).unref()
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
      }
      this.missed.delete(runId)
      this.pending.set(runId, { ...proposal, reissued,
        expiresAt: Date.now() + lifetime, resolve, cancel, cleanup })
      signal?.addEventListener('abort', abort, { once: true })
      this.changed(runId)
    })
  }

  private requestConfig(
    args: Record<string, unknown>, project: Project, binding: ManagedConfig | null,
    models: readonly ManagedModel[],
  ): ManagedConfig {
    const model = models.find((m) => m.provider === args.provider && m.id === args.model)
    if (!model) throw new Error('Choose an available provider and model.')
    // An older caller can edit timing alone. Explicit null requests the provider default.
    const savedEffort = binding?.provider === model.provider && binding.model === model.id ? binding.effort : undefined
    const effort = args.effort === undefined ? savedEffort : managedEffort(args.effort)
    const error = managedModelError(model, effort)
    if (error) throw new Error(error)
    const check = args.slackCheck === undefined ? binding?.slackCheck : args.slackCheck
    return { folder: project.folder, provider: model.provider, model: model.id, effort, ...managedSchedule(args, check) }
  }

  private clearMissed(runId: string) {
    if (this.missed.delete(runId)) this.changed(runId)
  }

  // Rebuild from the same inputs under today's scope, never from renderer data.
  // Reject any change to the targets or effects, including the schedule being replaced.
  private rebuild(runId: string, missed: Missed) {
    const fresh = this.prepare(runId, missed.tool, missed.args, 'recovery')
    // Moving the caller's own schedule no longer needs the busy exception
    // once its follow-up ends. Still require the same completed attempt.
    if (typeof fresh !== 'string' && missed.proposal.finishedAttempt && !fresh.proposal.finishedAttempt)
      fresh.proposal.finishedAttempt = this.managed.detachableAttempt(missed.proposal.view.draft.id)
    if (typeof fresh === 'string' || !isDeepStrictEqual(missed.proposal, {
      ...fresh.proposal, view: { ...fresh.proposal.view, id: missed.proposal.view.id },
    })) throw new Error('The request changed. Ask the agent for a new proposal.')
    return fresh.proposal
  }

  requestAgain(runId: string, noticeId: string): ManagedRequest {
    const missed = this.missed.get(runId)
    if (!missed || missed.notice.id !== noticeId) throw new Error('This notice is no longer current.')
    const { view } = this.rebuild(runId, missed)
    missed.review = { id: view.id, expiresAt: Date.now() + REQUEST_LIFETIME_MS }
    return view
  }

  async answer(runId: string, requestId: string, accept: boolean) {
    const request = this.proposal(runId)
    const missed = this.missed.get(runId)
    if (missed && !accept && missed.notice.id === requestId) return this.clearMissed(runId)
    if (missed?.review && missed.review.id === requestId) {
      if (!accept) return this.clearMissed(runId)
      if (missed.review.expiresAt <= Date.now()) {
        missed.review = undefined
        missed.notice = { ...missed.notice, id: randomUUID(), reason: 'expired' }
        this.changed(runId)
        throw new Error('This review expired. Choose Request again.')
      }
      const fresh = this.rebuild(runId, missed)
      if (!fresh.view.event && (fresh.view.action === 'configure' || fresh.view.action === 'approve')) {
        // A busy session can reject configuration. Its transaction rolls back,
        // so keep the notice available but consume this confirmation once.
        missed.review = undefined
        try {
          await this.confirm(runId, fresh, 'recovery')
          if (this.missed.get(runId) === missed) this.clearMissed(runId)
        } catch (err) {
          if (this.missed.get(runId) === missed) {
            missed.notice = { ...missed.notice, id: randomUUID() }
            this.changed(runId)
          }
          throw err
        }
        return
      }
      this.clearMissed(runId)
      return this.confirm(runId, fresh, 'recovery')
    }
    if (!request || request.view.id !== requestId) {
      this.changed(runId)
      throw new Error('This request expired or was already answered.')
    }
    // An interrupt can fail. Leave the proposal open until the turn actually ends.
    if (accept && getRun(this.db, runId)?.stopping) throw new Error('Wait for Stop to finish before approving.')
    this.removeProposal(runId, requestId, accept ? 'accepted' : 'dismissed')
    if (!accept) return
    try {
      await this.confirm(runId, request, 'tool')
      request.resolve(accepted(request.view))
    } catch (error) {
      request.resolve('Request accepted but failed. Read the current state before retrying.')
      throw error
    }
  }

  private async confirm(runId: string, request: Proposal, source: 'tool' | 'recovery') {
    await this.apply(runId, request, source)
    this.withdrawn.delete(actionKey(runId, request.view))
  }

  private async apply(runId: string, request: Proposal, source: 'tool' | 'recovery' = 'tool') {
    const { caller, project, destination } = request
    const { draft, action, config, timeZone, proposed, enable, replace } = request.view
    const recheck = (expected: Project, current: Project | null) => {
      if (current?.folder !== expected.folder || current.folderId !== expected.folderId)
        throw new Error('The project or agent changed. Request the action again.')
    }
    const run = this.caller(runId, source)
    if (run.ended) throw new Error('This turn has stopped.')
    const origin = run.folder
    const configure = () => {
      if (!config || !isDeepStrictEqual(request.view.disconnected, this.managed.configurationImpact(draft, destination, config)))
        throw new Error('Connections changed. Review this configuration again.')
      const options = request.view.folderRepair ? { repairZone: timeZone } : { finishedAttempt: request.finishedAttempt }
      this.managed.configure(draft, request.token, config, destination, enable, options)
      if (destination !== project)
        stmt(this.db, 'UPDATE managed_investigations SET project_id = ?, token = NULL, scratch_id = NULL WHERE run_id = ?')
          .run(destination.folderId, runId)
    }
    if (request.view.folderRepair) {
      recheck(caller, projectFolder(origin))
      recheck(destination, this.selectProject(destination.folder))
      transaction(this.db, configure)
      return
    }
    recheck(caller, project === caller ? this.project(origin) : projectFolder(origin))
    if (project !== caller) recheck(project, this.project(project.folder))
    if (destination !== project) recheck(destination, this.project(destination.folder))
    const check = (expected: ManagedDraft, token: string | null, scope: Project) => {
      const record = this.agents.current(expected)
      const current = this.scoped(record, runId, scope)?.draft
      if (!current || !isDeepStrictEqual(planContent(current.definition), planContent(expected.definition)))
        throw new Error('The project or agent changed. Request the action again.')
      const state = this.managed.reviewSettings(expected)
      if (state.timeZone !== timeZone || (state.binding?.token ?? null) !== token)
        throw new Error('The timezone or run settings changed. Request the action again.')
    }
    check(draft, request.token, project)
    if ((action === 'archive' || action === 'detach') && !isDeepStrictEqual(request.view.disconnected, this.managed.revisionImpact(draft.id)))
      throw new Error('Connections changed. Review the request again.')
    if (request.view.event) {
      if (this.managed.investigation(runId)) throw new Error('Use a project session to manage subscriptions.')
      this.managed.applyEvent(draft, request.token, request.view.event)
    } else if (proposed) {
      if (!isDeepStrictEqual(request.view.disconnected, this.managed.revisionImpact(draft.id)))
        throw new Error('Connections changed. Review this revision again.')
      this.managed.revise(draft, proposed.definition)
    }
    else if (request.view.autoDone !== undefined) this.managed.setAutoDone(draft, request.token, request.view.autoDone)
    else if (action === 'archive') this.archive(draft)
    else if (action === 'detach') this.managed.resetSession(draft, request.token, request.finishedAttempt)
    else if (action === 'run_now') await this.managed.runNow(draft, request.token)
    else transaction(this.db, () => {
      if (replace) {
        check(replace.draft, request.replaceToken!, destination)
        this.managed.schedule(replace.draft, request.replaceToken, false)
      }
      if (action === 'configure' || action === 'approve') configure()
      else this.managed.schedule(draft, request.token, action === 'enable')
    })
  }
}
