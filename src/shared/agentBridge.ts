import type { CalendarBridge } from './calendarAgent'
import type { StructuredPlan } from './agentPlan'
import type { AgentChoice } from './types'
import type { AgentTriggers, ManagedConfig, ManagedConversation, ManagedProject, ManagedRequest, ManagedState, RevisionConnection, RevisionImpact } from './managedRuns'
import type { AgentDefinition, AgentDraft, DraftList, Host, PlanReview, PortableDefinition, Revision, TestResult } from './portableAgents'

export interface ManagedBridge {
  workflows?: import('./managedWorkflows').WorkflowBridge
  conversation(runId: string, requestOnly?: boolean): Promise<ManagedConversation>
  requestAgain(runId: string, noticeId: string): Promise<ManagedRequest>
  answer(runId: string, requestId: string, accept: boolean): Promise<void>
  state(draft: Revision, conversationRunId?: string, watch?: string): Promise<ManagedState>
  stopState?(watch: string): Promise<void>
  chooseFolder(): Promise<string | null>
  reviewFolder(folder: string): Promise<{ project: ManagedProject; timeZone: string }>
  configure(draft: Revision, token: string | null, config: ManagedConfig, expectedProject: ManagedProject, schedule: { enable: boolean; timeZone: string }): Promise<void>
  setAutoDone?(draft: Revision, token: string, enabled: boolean): Promise<void>
  eventTriggers?(ref: Revision): Promise<AgentTriggers>
  setEventTrigger?(ref: Revision, token: string, source: Revision, enabled: boolean): Promise<void>
  schedule(draft: Revision, token: string, enabled: boolean): Promise<void>
  investigate(draft: Revision, attemptId: string, choice: AgentChoice): Promise<string>
  runNow(draft: Revision, token: string): Promise<void>
  resetSession(draft: Revision, token: string): Promise<void>
}

export interface PortableBridge {
  managed?: ManagedBridge
  /** Omit ids to discover drafts. A run update reads only its known agents. */
  list(ids?: string[], mode?: 'status'): Promise<DraftList>
  saveImpact(previous: Revision): Promise<RevisionImpact>
  save(definition: PortableDefinition, previous?: Revision, imported?: true, templateKey?: string, reviewedImpact?: RevisionConnection[]): Promise<AgentDraft>
  retryPlan?(draft: Revision): Promise<void>
  reviewPlan?(draft: Revision): Promise<PlanReview>
  answerPlan?(draft: Revision, review: PlanReview, accept: boolean): Promise<void>
  history(id: string): Promise<AgentDraft[]>
  archive(previous: Revision): Promise<void>
  generate(request: string, model: string): Promise<AgentDefinition>
  preview(definition: AgentDefinition, model: string): Promise<TestResult[]>
  testPlan(plan: StructuredPlan, model: string): Promise<string[]>
  exportFile(definition: PortableDefinition): Promise<boolean>
  importFile(): Promise<PortableDefinition | null>
  openHost(host: Host): Promise<void>
}

export interface PortableAgentSurface {
  calendarAgent?: CalendarBridge
  portable?: PortableBridge
}
