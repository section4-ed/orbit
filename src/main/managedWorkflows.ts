import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Workflow, WorkflowAgent, WorkflowDecision, WorkflowDraft, WorkflowRun } from '../shared/managedWorkflows'
import { maskCredentials } from '../shared/contextualReply'
import { eventBus } from './automation/dispatch'
import { afterCommit, stmt, transaction } from './store/sqlite'
import { WORKFLOW_HELD } from './store/runs'
import { completedWorkflow, workflowRuns } from './store/workflowRuns'

type Definition = {
  id: string
  name: string
  projectId?: string
  folderId: string
  createdAt: number
  agents: WorkflowAgent[]
  subscriptions: string[]
  owned: string[]
}
type Saved = { definition: string }
type Snapshot = { snapshot: string }
type Runtime = {
  agent(id: string): { agent: WorkflowAgent; folderId: string }
  connect(source: WorkflowAgent, receiver: WorkflowAgent): void
  disconnect(id: string): void
  preparing: ReadonlyMap<string, string>
  run(agent: WorkflowAgent, guard: () => void): Promise<void>
  changed(agentIds: string[], runIds: string[]): void
}

function required(value: string, max = 128) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error('Invalid workflow input.')
  return value.trim()
}

const read = (row: Saved): Definition => JSON.parse(row.definition)
const snapshot = (row: Snapshot): WorkflowRun => JSON.parse(row.snapshot)

// The event bus owns delivery. A workflow records the reviewed path and only its own
// subscriptions. A receipt, not the newest session of each agent, connects two steps.
export class ManagedWorkflows {
  constructor(private db: DatabaseSync, private now: () => number, private runtime: Runtime) {}

  private get(id: string) {
    const row = stmt(this.db, 'SELECT definition FROM managed_workflows WHERE id=?').get(required(id))
    if (!row) throw new Error('Workflow no longer available.')
    return read(row as Saved)
  }

  private live(d: Definition, resolve = this.runtime.agent) {
    const agents = d.agents.map(saved => {
      const { agent, folderId } = resolve(saved.id)
      if (folderId !== d.folderId || agent.folder !== saved.folder || agent.revision !== saved.revision ||
          agent.provider !== saved.provider || agent.model !== saved.model) throw new Error('Workflow agent changed.')
      return agent
    })
    const bus = eventBus(this.db)
    for (const [i, sub] of d.subscriptions.entries()) {
      const edge = bus.subscription(d.folderId, sub)
      if (edge?.source !== agents[i]!.id || edge.target !== agents[i + 1]!.id || edge.topic !== 'agent.output.ready')
        throw new Error('Workflow trigger changed. Review the agent connections.')
    }
    return agents
  }

  private view(d: Definition, pending?: WorkflowRun[], resolve = this.runtime.agent, count = 10): Workflow {
    let ready = true
    let agents = d.agents
    try { agents = this.live(d, resolve) } catch { ready = false }
    const history = pending ? { runs: pending } : this.history(d, count)
    return { id: d.id, projectId: d.projectId, name: d.name, folder: agents[0]!.folder, agents, ready, ...history }
  }

  private history(d: Definition, count: number) {
    const open = stmt(this.db, `SELECT snapshot, ${WORKFLOW_HELD} AS held FROM workflow_reviews w
      WHERE workflow_id=? AND decision IS NULL`).all(d.id) as (Snapshot & {held: number})[]
    const decisions = this.decisions(d.id, count)
    const saved = open.map(row => {
      const run = snapshot(row)
      if (row.held) run.state = 'waiting'
      return run
    })
    saved.push(...decisions.runs)
    const ids = new Set(saved.map(r => r.id))
    // Only a verified snapshot taken at settlement can request a decision.
    const recent = workflowRuns(this.db, d, false, this.runtime.preparing).filter(r => !ids.has(r.id))
    const runs = [...saved, ...recent].sort((a, b) => b.at - a.at)
    // The project drawer only needs the latest run and pending decisions.
    if (count === 1) return { runs: runs.filter((r, i) => !i || (r.state === 'review' && !r.decision)) }
    return { runs, moreDecisions: decisions.moreDecisions }
  }

  private decisions(id: string, count: number, before?: string) {
    const cursor = before ? `AND (json_extract(snapshot,'$.at'),root) <
      (SELECT json_extract(snapshot,'$.at'),root FROM workflow_reviews WHERE workflow_id=? AND root=?)` : ''
    const rows = stmt(this.db, `SELECT snapshot FROM workflow_reviews WHERE workflow_id=?
      AND decision IS NOT NULL ${cursor} ORDER BY json_extract(snapshot,'$.at') DESC, root DESC LIMIT ?`)
      .all(id, ...(before ? [id, before] : []), count + 1) as Snapshot[]
    return { runs: rows.slice(0, count).map(snapshot), moreDecisions: rows.length > count }
  }

  earlier(id: string, before: string) {
    return this.decisions(required(id), 10, required(before))
  }

  list(teamIds?: string[], pickerOnly = false) {
    if (teamIds && (!Array.isArray(teamIds) || teamIds.some(id => typeof id !== 'string'))) throw new Error('Invalid team.')
    const team = teamIds && new Set(teamIds)
    const definitions = pickerOnly ? [] : (stmt(this.db, 'SELECT definition FROM managed_workflows ORDER BY name').all() as Saved[])
      .map(read).filter(d => !team || d.agents.some(agent => team.has(agent.id)))
    const approved = new Map<string, ReturnType<Runtime['agent']>>()
    const ids = team ? new Set(definitions.flatMap(d => d.agents.map(a => a.id)))
      : stmt(this.db, 'SELECT agent_id FROM managed_runs').all().map(row => String(row.agent_id))
    for (const id of ids) {
      try { approved.set(id, this.runtime.agent(id)) } catch { /* Unapproved or unavailable. */ }
    }
    const resolve = (id: string) => {
      const current = approved.get(id)
      if (!current) throw new Error('Approval unavailable.')
      return current
    }
    const workflows = definitions.map(d => this.view(d, undefined, resolve))
    const projects = (team ? stmt(this.db, 'SELECT id, name FROM native_projects WHERE id IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(definitions.map(d => d.projectId))) : stmt(this.db, 'SELECT id, name FROM native_projects ORDER BY name').all()
    ) as { id: string; name: string }[]
    return { agents: Array.from(approved.values(), a => a.agent), workflows, projects }
  }

  project(id: string) {
    return (stmt(this.db, 'SELECT definition FROM managed_workflows WHERE project_id=? ORDER BY name')
      .all(required(id)) as Saved[]).map(row => this.view(read(row), undefined, this.runtime.agent, 1))
  }

  pending(runId: string) {
    const rows = stmt(this.db, `SELECT workflow_id, snapshot FROM workflow_reviews w
      WHERE run_id=? AND decision IS NULL AND NOT ${WORKFLOW_HELD} ORDER BY rowid DESC`).all(required(runId)) as (Snapshot & {workflow_id: string})[]
    const groups = new Map<string, WorkflowRun[]>()
    for (const row of rows) {
      const items = groups.get(row.workflow_id) ?? []
      items.push(snapshot(row))
      groups.set(row.workflow_id, items)
    }
    return Array.from(groups, ([id, runs]) => this.view(this.get(id), runs))
  }

  save(input: WorkflowDraft) {
    const db = this.db
    const name = required(input.name, 100)
    const projectId = input.projectId === undefined ? undefined : required(input.projectId)
    if (projectId && !stmt(db, 'SELECT 1 FROM native_projects WHERE id=?').get(projectId))
      throw new Error('Project no longer available.')
    if (!Array.isArray(input.agents) || input.agents.length < 2 || input.agents.length > 8 ||
        new Set(input.agents.map(a => required(a.id))).size !== input.agents.length)
      throw new Error('Choose two to eight distinct agents.')
    const chosen = input.agents.map(ref => {
      const current = this.runtime.agent(ref.id)
      if (ref.token !== current.agent.token || ref.revision !== current.agent.revision)
        throw new Error('Run settings changed. Refresh and review again.')
      return current
    })
    const agents = chosen.map(c => c.agent)
    const folderId = chosen[0]!.folderId
    if (chosen.some(c => c.folderId !== folderId || c.agent.folder !== agents[0]!.folder))
      throw new Error('Choose agents in the same project folder.')
    if (stmt(db, 'SELECT 1 FROM managed_workflows WHERE name=?').get(name)) throw new Error('Choose a unique workflow name.')
    const bus = eventBus(db)
    const d: Definition = { id: randomUUID(), name, projectId, agents, folderId, createdAt: this.now(), subscriptions: [], owned: [] }
    transaction(db, () => {
      for (const [i, receiver] of agents.slice(1).entries()) {
        const source = agents[i]!
        const edge = () => bus.subscriptions(receiver.id).find(s =>
          s.topic === 'agent.output.ready' && s.target === receiver.id && s.source === source.id)
        const existing = edge()
        this.runtime.connect(source, receiver)
        const saved = existing ?? edge()
        if (!saved || saved.scope !== folderId) throw new Error('Could not verify the connection.')
        d.subscriptions.push(saved.id)
        if (!existing || stmt(db, `SELECT 1 FROM managed_workflows, json_each(definition, '$.owned') o
          WHERE o.value=? LIMIT 1`).get(saved.id)) d.owned.push(saved.id)
      }
      stmt(db, 'INSERT INTO managed_workflows(id,name,project_id,reviewer,definition) VALUES(?,?,?,?,?)')
        .run(d.id, name, projectId ?? null, agents.at(-1)!.id, JSON.stringify(d))
      afterCommit(db, () => this.runtime.changed(agents.map(a => a.id), []))
    })
  }

  run(id: string) {
    const d = this.get(id)
    const first = this.live(d)[0]!
    return this.runtime.run(first, () => { this.live(this.get(id)) })
  }

  remove(id: string) {
    const db = this.db
    const d = this.get(id)
    transaction(db, () => {
      const affected = stmt(db, 'SELECT DISTINCT run_id FROM workflow_reviews WHERE workflow_id=? AND decision IS NULL').all(id)
      stmt(db, 'DELETE FROM managed_workflows WHERE id=?').run(id)
      for (const sub of d.owned) {
        if (!stmt(db, `SELECT 1 FROM managed_workflows, json_each(definition,'$.subscriptions') edge
          WHERE edge.value=? LIMIT 1`).get(sub)) this.runtime.disconnect(sub)
      }
      afterCommit(db, () => this.runtime.changed(d.agents.map(a => a.id), affected.map(r => String(r.run_id))))
    })
  }

  reviewers(agentId: string) {
    return (stmt(this.db, 'SELECT definition FROM managed_workflows WHERE reviewer=?').all(agentId) as Saved[]).map(read)
  }

  complete(paths: Definition[], attempt: string, runId: string, answer: string) {
    for (const d of paths) {
      const run = completedWorkflow(this.db, d, attempt, runId)
      if (!run || !answer) continue
      run.brief = maskCredentials(answer).slice(0, 4000)
      // The existing settlement notification includes the reviewer session.
      stmt(this.db, `INSERT INTO workflow_reviews(workflow_id,root,run_id,snapshot) VALUES(?,?,?,?)
        ON CONFLICT(workflow_id,root) DO NOTHING`).run(d.id, run.id, runId, JSON.stringify(run))
    }
  }

  decide(id: string, root: string, decision: WorkflowDecision, note: string, outcome?: string, previous?: WorkflowDecision) {
    if (!['Pursue','Defer','Decline'].includes(decision) || typeof note !== 'string' || note.length > 2000 ||
        (outcome !== undefined && (typeof outcome !== 'string' || outcome.length > 2000))) throw new Error('Invalid decision.')
    const row = stmt(this.db, `SELECT snapshot,run_id FROM workflow_reviews w WHERE workflow_id=? AND root=? AND (decision IS NOT NULL OR NOT ${WORKFLOW_HELD})`)
      .get(required(id), required(root)) as (Snapshot & {run_id: string}) | undefined
    if (!row) throw new Error('This decision is no longer available.')
    const run = snapshot(row)
    if (previous !== run.decision) throw new Error('Decision changed. Refresh the workflow.')
    const trial = run.decision === 'Pursue' && decision === 'Pursue' && !!outcome?.trim() && !run.outcome
    const revisit = run.decision === 'Defer' && decision !== 'Defer'
    if (run.decision && !trial && !revisit)
      throw new Error('Already decided. Refresh the workflow.')
    if (outcome && !trial) throw new Error('Record a trial decision first.')
    const next = { ...run, decision, note: outcome ? run.note : note.trim(), outcome: outcome?.trim() }
    stmt(this.db, 'UPDATE workflow_reviews SET decision=?,snapshot=? WHERE workflow_id=? AND root=?')
      .run(decision, JSON.stringify(next), id, root)
    this.runtime.changed([], [row.run_id])
  }
}
