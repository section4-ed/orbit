import type { PublicTopic } from './automation'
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
export const WORKFLOW_DECISIONS = ['Approve', 'Decline'] as const
export type WorkflowDecision = typeof WORKFLOW_DECISIONS[number]
/** The event a recorded decision publishes. */
export const DECISION_RECORDED = 'workflow.decision.recorded' satisfies PublicTopic
/** What a decision connection sends, wherever the connection is reviewed or listed. */
export const DECISION_SENT = 'The decision, its note and the reviewer’s brief go to this agent’s provider.'
/** How a recorded decision reads. The buttons keep the verbs. */
export const DECIDED: Record<WorkflowDecision, string> = { Approve: 'Approved', Decline: 'Declined' }
/** A run set aside: stored in place of a decision, and how that reads. Out of Needs You and still open to a decision. */
export const NOT_NOW = 'Not now'
/** The event source agents connect to for one choice of one workflow. */
export const decisionSource = (workflow: string, choice: WorkflowDecision) => `workflow:${workflow}:${choice.toLowerCase()}`
/** The workflow and the choice a decision source names. */
export function decisionOf(source: string): { workflow: string; choice: WorkflowDecision } | undefined {
  const [kind, workflow, word, ...rest] = source.split(':')
  const choice = WORKFLOW_DECISIONS.find(item => item.toLowerCase() === word)
  if (kind === 'workflow' && workflow && choice && !rest.length) return { workflow, choice }
}
/** How one decision of a workflow is named as a source or a connection. */
export const decisionLabel = (name: string, choice: WorkflowDecision) => name + ' · ' + DECIDED[choice]
export interface WorkflowRun {
  id: string
  at: number
  steps: (Omit<ManagedAttempt, 'sessionLink'> & { position?: number })[]
  state: 'running' | 'waiting' | 'failed' | 'incomplete' | 'review'
  /** The session whose agent the run waits on: answering it there lets the run continue. */
  answerIn?: string
  decision?: WorkflowDecision
  /** Set aside with Not now. Read from the stored marker, never saved with the run. */
  notNow?: true
  /** An entry without a choice is a note kept from before the run was decided. */
  decisions?: { at?: number; choice?: WorkflowDecision; note: string }[]
  resultAt?: number
  note?: string
  brief?: string
  result?: string
}
/** A verified run that still asks for its decision. */
export const awaitsDecision = (run: WorkflowRun) => run.state === 'review' && !run.decision && !run.notNow
/** How a decided or set-aside run reads. Undefined for any other run. */
export const decisionStatus = (run: WorkflowRun) => run.decision ? DECIDED[run.decision] : run.notNow ? NOT_NOW : undefined
export interface Workflow {
  id: string
  name: string
  folder: string
  projectId?: string
  agents: WorkflowAgent[]
  ready: boolean
  /** Why it cannot run, naming the agent or the connection, when it is not ready. */
  reason?: string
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
/** What saving a new revision of one of their agents means for the workflows it belongs to. */
export const followsRevision = (names: string[]) => names.length === 1
  ? `The workflow ${names[0]} keeps its connections and will use the new revision.`
  : `The workflows ${names.join(', ')} keep their connections and will use the new revision.`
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
  decide(id: string, run: string, decision: WorkflowDecision, note: string): Promise<void>
  addResult(id: string, run: string, result: string): Promise<void>
  notNow(id: string, run: string): Promise<void>
}
