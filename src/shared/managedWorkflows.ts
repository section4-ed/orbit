import type { ManagedAttempt } from './managedRuns'
import type { Revision } from './portableAgents'

export type WorkflowAgent = Revision & {
  templateKey?: string
  name: string
  folder: string
  provider: string
  model: string
  token: string
  scheduled: boolean
  screened: boolean
}
export interface WorkflowPolicy {
  parallel: boolean
  start: 'any' | 'workflow' | 'scheduled'
  dailyLimit?: number
}
export type WorkflowDecision = 'Pursue' | 'Defer' | 'Decline'
export interface WorkflowRun {
  id: string
  at: number
  steps: (Omit<ManagedAttempt, 'sessionLink'> & { position?: number })[]
  state: 'running' | 'waiting' | 'failed' | 'incomplete' | 'review'
  /** The session whose agent the run waits on: answering it there lets the run continue. */
  answerIn?: string
  decision?: WorkflowDecision
  decisions?: { at?: number; choice: WorkflowDecision; note: string }[]
  outcomeAt?: number
  note?: string
  brief?: string
  outcome?: string
}
export interface Workflow {
  id: string
  name: string
  folder: string
  projectId?: string
  agents: WorkflowAgent[]
  ready: boolean
  runs: WorkflowRun[]
  policy?: WorkflowPolicy
  usedToday?: number
  moreDecisions?: boolean
}
export interface WorkflowPage {
  workflows: Workflow[]
  agents: WorkflowAgent[]
  projects: { id: string; name: string }[]
}
export type WorkflowDraft = { policy?: WorkflowPolicy; name: string; projectId?: string; agents: (Revision & { token: string })[] }
export interface WorkflowBridge {
  pending(runId: string): Promise<Workflow[]>
  project(projectId: string): Promise<Workflow[]>
  list(teamIds?: string[]): Promise<WorkflowPage>
  picker(): Promise<WorkflowPage>
  earlier(id: string, before: string): Promise<Pick<Workflow, 'runs' | 'moreDecisions'>>
  save(draft: WorkflowDraft): Promise<void>
  remove(id: string): Promise<void>
  run(id: string): Promise<void>
  decide(id: string, run: string, decision: WorkflowDecision, note: string, outcome?: string, previous?: WorkflowDecision): Promise<void>
}
