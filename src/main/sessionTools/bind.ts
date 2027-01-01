import { emptySections, type PlanSections } from '../../shared/agentPlan'
import { isRecord } from '../../shared/guards'
import { roleDraft } from '../../shared/innovationWorkflow'
import { MANAGED_AGENTS_LABEL, type AgentDraft } from '../../shared/portableAgents'
import { MANAGED_TOOLS } from '../../shared/sessionToolNames'
import { draftTemplates, templateDraft } from '../../shared/templatePlan'
import type { ManagedRuntime } from '../agents/runtime'
import type { ShowNotice } from '../notices'
import type { Reminders } from '../reminders'
import { reviewer } from '../reviewer'
import type { SessionsDeps } from '../sessions'
import { getRun } from '../store/runs'
import type { RunSupervisor } from '../supervisor'
import { projectApproval } from '../tickets/projectApproval'
import { sessionCapabilities, type DiscoverySources } from './capabilities'
import { discoverConnectors } from './connectorDiscovery'
import { requestAttention } from './attention'
import { NOT_LIVE } from './mcp'
import { nativeProjectRequest } from './nativeProjects'
import { preferenceRequest, type PreferenceReview } from './preferences'
import type { SessionToolsServer } from './server'
import { orbitUpdateHandler, sessionToolHandlers, type OrbitUpdateTools, type ReadUsage } from './tools'
import type { TurnWaits } from './waits'

export interface SessionToolOptions extends DiscoverySources {
  ready: Promise<unknown>
  server: Pick<SessionToolsServer, 'bind'>
  waits: TurnWaits
  readUsage: ReadUsage
  showNotice?: ShowNotice
  reminders?: Reminders
  updates?: OrbitUpdateTools
  supervisor: Pick<RunSupervisor, 'agentLive' | 'connectorSnapshot'>
  saveAgent: ManagedRuntime['saveAgent']
  /** Saved drafts, newest first, as Templates lists them. */
  listDrafts(): readonly AgentDraft[]
  conversation: Pick<ManagedRuntime['conversation'], 'call'>
  preferences?: PreferenceReview
  attentionChanged?(runId: string): void
  projectApproved?(folder: string): void
  confirmProjectApproval(detail: string, signal?: AbortSignal): Promise<boolean>
}

function managedDraftInput(args: Record<string, unknown>) {
  if (Object.keys(args).some(key => !['name', 'instructions', 'plan', 'template'].includes(key)))
    throw new Error('Unexpected agent draft argument.')
  const { name, instructions = '', plan = emptySections(), template: templateKey } = args
  if (templateKey === undefined) return { definition: { schemaVersion: 3, name, instructions, plan } }
  const template = typeof templateKey === 'string' ? draftTemplates.get(templateKey) : undefined
  if (typeof templateKey !== 'string' || !template)
    throw new Error('Unknown template. Use one of these keys. ' + [...draftTemplates.keys()].join('; ') + '.')
  // Saving validates each entry. The template rule only needs text where a section is text and a list where it is a list.
  const empty = emptySections()
  const shaped = isRecord(plan) && Object.entries(plan).every(([key, value]) => Object.hasOwn(empty, key) &&
    (Array.isArray(empty[key as keyof PlanSections]) ? Array.isArray(value) : typeof value === 'string')) &&
    (!Array.isArray(plan.sources) || plan.sources.every(source => typeof source === 'string'))
  if (typeof name !== 'string' || typeof instructions !== 'string' || !shaped)
    throw new Error('Expected an agent name, instructions and plan sections.')
  return { definition: templateDraft(template, name, instructions, plan as Partial<PlanSections>), templateKey }
}

/** Bind the socket once. A reattached session can call before launch has reconciled its run. */
export function bindSessionTools(sessions: SessionsDeps, options: SessionToolOptions): void {
  const { db } = sessions
  const { ready, supervisor, saveAgent, listDrafts, conversation, linear, updater, commands, sites } = options
  const tools = sessionToolHandlers(sessions, options.readUsage, options.waits, options.showNotice, options.reminders)
  const update = options.updates && orbitUpdateHandler(db, options.updates)
  const { attentionChanged } = options
  const reminder = tools.reminder
  const launches = tools.launches?.bind(tools)
  const findRelatedWork = tools.findRelatedWork
  const request = options.preferences && preferenceRequest(db, id => supervisor.agentLive(id), options.preferences)
  const requestProject = nativeProjectRequest(db, supervisor)
  /** Whether the session's own agent list shows this agent. A session that cannot list agents learns nothing about one. */
  function listed(runId: string, id: string) {
    try {
      return (JSON.parse(conversation.call(runId, 'list', {})) as { id: string }[]).some(entry => entry.id === id)
    } catch {
      return false
    }
  }
  const approveProject = projectApproval(db, (id) => supervisor.agentLive(id), options.confirmProjectApproval, options.projectApproved)
  options.server.bind({
    capabilities: (runId, args, exposed, signal) => ready.then(() => args.service !== undefined
      ? discoverConnectors(db, runId, args, (id, provider) => supervisor.connectorSnapshot(id, provider, signal), signal)
      : sessionCapabilities(db, runId, args, exposed, { linear, updater, commands, sites })),
    start: (...args) => ready.then(() => tools.start(...args)),
    launches: launches && ((runId, args, signal) => ready.then(() => launches(runId, args, signal))),
    send: (runId, args, signal) => ready.then(() => tools.send(runId, args, signal)),
    wait: (runId, args, signal) => ready.then(() => tools.wait(runId, args, signal)),
    read: (runId, args) => ready.then(() => tools.read(runId, args)),
    findRelatedWork: findRelatedWork && ((runId, query, limit, signal) => ready.then(() => {
      if (!supervisor.agentLive(runId)) throw new Error(NOT_LIVE)
      return findRelatedWork(runId, query, limit, signal)
    })),
    list: (...args) => ready.then(() => tools.list(...args)),
    cost: (runId) => ready.then(() => tools.cost(runId)),
    preferences: request && ((id, args, signal) => ready.then(() => request(id, args, signal))),
    nativeProject: (id, args, signal) => ready.then(() => requestProject(id, args, signal)),
    projectApproval: (runId, args, signal) => ready.then(() => approveProject(runId, args, signal)),
    trackerPolicy: tools.trackerPolicy,
    draft: (runId, args, kind) => ready.then(() => {
      if (!getRun(db, runId)) throw new Error('Unknown session.')
      const planned = kind === 'plan' ? managedDraftInput(args) : null
      // Templates offers a role's draft button only until one draft exists.
      const existing = planned?.templateKey && roleDraft(listDrafts, planned.templateKey)
      if (existing) {
        throw new Error('This workflow role already has a draft' + (listed(runId, existing.id)
          ? ', “' + existing.definition.name + '”. Draft ID ' + existing.id + ', revision ' + existing.revision +
            '. Revise that draft with ' + MANAGED_TOOLS.request + ' instead of drafting the role again.'
          : '. Open Templates in Orbit to review it.'))
      }
      const draft = planned
        ? saveAgent(planned.definition, undefined, false, runId, planned.templateKey)
        : saveAgent(reviewer(args))
      const saved = 'Saved local draft “' + draft.definition.name + '” in Agents → ' + MANAGED_AGENTS_LABEL +
        '. No deployment or subscription was created.'
      return kind === 'plan'
        ? saved + ' Draft ID ' + draft.id + ', revision ' + draft.revision +
          '. Open Orbit Managed beside the composer to review its plan and set up a run or schedule.'
        : saved
    }),
    managed: (runId, tool, args, signal) => ready.then(() => conversation.call(runId, tool, args, signal)),
    reminder: reminder && ((runId, args) => ready.then(() => reminder(runId, args))),
    attention: attentionChanged && ((runId, args) => ready.then(() => {
      if (!supervisor.agentLive(runId)) throw new Error(NOT_LIVE)
      return requestAttention(db, runId, args, attentionChanged)
    })),
    notify: (runId, args) => ready.then(() => tools.notify(runId, args)),
    update: update && ((runId, tool, args, signal) => ready.then(() => update(runId, tool, args, signal))),
    live: (runId) => ready.then(() => supervisor.agentLive(runId)),
  })
}
