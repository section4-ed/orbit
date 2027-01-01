import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Delivery, Subscription } from '../../packages/events'
import type { ManagedAttempt, ManagedProject } from '../shared/managedRuns'
import { connections, policyRuns, prepareHandoff, recordStep, routeFor, usedToday, validatePolicy, type Handoff } from './store/workflowPolicy'
import { awaitsDecision, DECISION_RECORDED, decisionLabel, decisionOf, decisionSource, NOT_NOW, WORKFLOW_DECISIONS, type Workflow, type WorkflowPolicy,
  type WorkflowAgent, type WorkflowDecision, type WorkflowDraft, type WorkflowRun } from '../shared/managedWorkflows'
import { maskCredentials } from '../shared/contextualReply'
import { errorMessage } from '../shared/errors'
import { eventBus, publishSource } from './automation/dispatch'
import { afterCommit, stmt, transaction } from './store/sqlite'
import { WORKFLOW_ASKS, WORKFLOW_HELD } from './store/runs'
import { confirmedAnswer } from './store/workflowRuns'

type Definition = {
  id: string
  name: string
  projectId?: string
  folderId: string
  policy?: WorkflowPolicy
  agents: WorkflowAgent[]
}
type Saved = { definition: string }
type Snapshot = { snapshot: string }
type Review = Snapshot & { decision: string | null }
// What a decision source needs of its workflow: its name and its project.
type Source = { id: string; name: string; folderId: string }
const SOURCE = "id, name, json_extract(definition, '$.folderId') AS folderId"
type Member = { agent: WorkflowAgent; folderId: string }
type Runtime = {
  /** The agent as approved now, or why its approval cannot be used. */
  agent(id: string): Member | { unavailable: keyof typeof UNAVAILABLE }
  connect(source: WorkflowAgent, receiver: WorkflowAgent): void
  /** Ends a connection. A follower names the decision connection it was, for a decision the connection still held. */
  disconnect(id: string, follower?: { link: Subscription; name: string }): void
  preparing: ReadonlyMap<string, string>
  run(agent: WorkflowAgent, guard: () => void, workflow: string): Promise<void>
  changed(agentIds: string[], runIds: string[]): void
}

function required(value: string, max = 128) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error('Invalid workflow input.')
  return value.trim()
}

const read = (row: Saved): Definition => JSON.parse(row.definition)
// What a workflow says about an agent it cannot run, after the agent's name.
export const UNAVAILABLE = {
  archived: 'is archived.',
  'not approved': 'is not approved.',
  paused: 'is paused with its project.',
  unavailable: 'is unavailable.',
}
// A workflow saved without rules runs as a plain chain that any start of its first agent begins.
const PLAIN: WorkflowPolicy = { parallel: false, start: 'any' }
const rules = (d: Definition) => d.policy ?? PLAIN
const snapshot = (row: Snapshot): WorkflowRun => JSON.parse(row.snapshot)
// A run set aside holds Not now in place of a decision, which takes it out of the undecided rows Needs You reads.
// The flag is read from there and never saved with the run.
const reviewed = (row: Review): WorkflowRun => row.decision === NOT_NOW ? { ...snapshot(row), notNow: true } : snapshot(row)

// The event bus owns delivery. A workflow records the reviewed path and owns every
// connection on it. A recorded step, not the newest session of each agent, connects two steps.
export class ManagedWorkflows {
  constructor(private db: DatabaseSync, private now: () => number, private runtime: Runtime) {}

  // An archived workflow keeps its steps and decisions. Nothing lists it, starts it or asks for its decision,
  // so every read of a saved workflow comes through here. Only the name check in save() looks at every row.
  private rows<Row>(columns: string, where: string, ...values: (string | number)[]) {
    return stmt(this.db, `SELECT ${columns} FROM managed_workflows WHERE archived_at IS NULL ${where}`).all(...values) as Row[]
  }

  private saved(where: string, ...values: string[]) {
    return this.rows<Saved>('definition', where, ...values).map(read)
  }

  private get(id: string) {
    const [d] = this.saved('AND id=?', required(id))
    if (!d) throw new Error('Workflow no longer available.')
    return d
  }

  private member = (id: string): Member | { unavailable: string } => {
    try {
      const member = this.runtime.agent(id)
      return 'agent' in member ? member : { unavailable: UNAVAILABLE[member.unavailable] }
    } catch (error) {
      return { unavailable: 'is unavailable: ' + errorMessage(error) }
    }
  }

  // A workflow follows the approved revision of each of its agents and keeps its own connections.
  // The reason names the first agent or connection that stops a run. A view shows every agent as it is now.
  // A run resolves no agent past that first reason.
  private current(d: Definition, resolve = this.member, every = true): { agents: WorkflowAgent[]; reason?: string } {
    let reason: string | undefined
    const agents = d.agents.map((saved, position) => {
      if (reason && !every) return saved
      const member = resolve(saved.id)
      if ('unavailable' in member) {
        reason ??= saved.name + ' ' + member.unavailable
        return saved
      }
      const { agent, folderId } = member
      if (folderId !== d.folderId) reason ??= agent.name + ' moved to another project.'
      else if (position && agent.screened) reason ??= agent.name + ' has screening on.'
      return agent
    })
    if (reason) return { agents, reason }
    const bus = eventBus(this.db)
    // The connections a workflow owns are the ones its runs follow. Their index returns them in path order.
    const own = stmt(this.db, 'SELECT sub, source, target FROM workflow_edges WHERE workflow_id=? ORDER BY target, source')
      .all(d.id) as { sub: string; source: number; target: number }[]
    const path = connections(agents.length, rules(d).parallel)
    const missing = path.find(({ source, target }, i) => {
      const saved = own[i]
      const edge = saved?.source === source && saved.target === target ? bus.subscription(d.folderId, saved.sub) : undefined
      return edge?.source !== agents[source]!.id || edge.target !== agents[target]!.id || edge.topic !== 'agent.output.ready'
    })
    if (missing) reason = `The connection from ${agents[missing.source]!.name} to ${agents[missing.target]!.name} is missing.`
    else if (own.length !== path.length) reason = 'The workflow has a connection outside its path.'
    return { agents, reason }
  }

  private live(d: Definition) {
    const { agents, reason } = this.current(d, this.member, false)
    if (reason) throw new Error(reason)
    return agents
  }

  private view(d: Definition, pending?: WorkflowRun[], resolve = this.member, count = 10): Workflow {
    const { agents, reason } = this.current(d, resolve)
    const history = pending ? { runs: pending } : this.history(d, count)
    return { id: d.id, projectId: d.projectId, name: d.name, folder: agents[0]!.folder, agents, ready: !reason,
      ...(reason && { reason }), ...history,
      ...(d.policy && { policy: d.policy, usedToday: usedToday(this.db, d.id, this.now()) }) }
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
    const recent = policyRuns(this.db, d.id, d.agents, this.runtime.preparing, undefined, this.now()).filter(r => !ids.has(r.id))
    const runs = [...saved, ...recent].sort((a, b) => b.at - a.at)
    // The project drawer only needs the latest run and pending decisions.
    if (count === 1) return { runs: runs.filter((r, i) => !i || awaitsDecision(r)) }
    return { runs, moreDecisions: decisions.moreDecisions }
  }

  private decisions(id: string, count: number, before?: string) {
    const cursor = before ? `AND (json_extract(snapshot,'$.at'),root) <
      (SELECT json_extract(snapshot,'$.at'),root FROM workflow_reviews WHERE workflow_id=? AND root=?)` : ''
    const rows = stmt(this.db, `SELECT decision, snapshot FROM workflow_reviews WHERE workflow_id=?
      AND decision IS NOT NULL ${cursor} ORDER BY json_extract(snapshot,'$.at') DESC, root DESC LIMIT ?`)
      .all(id, ...(before ? [id, before] : []), count + 1) as Review[]
    return { runs: rows.slice(0, count).map(reviewed), moreDecisions: rows.length > count }
  }

  earlier(id: string, before: string) {
    return this.decisions(required(id), 10, required(before))
  }

  list(teamIds?: string[], pickerOnly = false) {
    if (teamIds && (!Array.isArray(teamIds) || teamIds.some(id => typeof id !== 'string'))) throw new Error('Invalid team.')
    const team = teamIds && new Set(teamIds)
    const definitions = pickerOnly ? [] : this.saved('ORDER BY name').filter(d => !team || d.agents.some(agent => team.has(agent.id)))
    const members = new Map<string, ReturnType<ManagedWorkflows['member']>>()
    const ids = team ? new Set(definitions.flatMap(d => d.agents.map(a => a.id)))
      : stmt(this.db, 'SELECT agent_id FROM managed_runs').all().map(row => String(row.agent_id))
    for (const id of ids) members.set(id, this.member(id))
    const approved = Array.from(members.values()).flatMap(member => 'agent' in member ? [member] : [])
    // An archived agent has no run settings left to list. Read why it is unavailable once.
    const resolve = (id: string) => {
      if (!members.has(id)) members.set(id, this.member(id))
      return members.get(id)!
    }
    const workflows = definitions.map(d => this.view(d, undefined, resolve))
    const projects = (team ? stmt(this.db, 'SELECT id, name FROM native_projects WHERE id IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(definitions.map(d => d.projectId))) : stmt(this.db, 'SELECT id, name FROM native_projects ORDER BY name').all()
    ) as { id: string; name: string }[]
    return { agents: approved.map(a => a.agent), workflows, projects }
  }

  project(id: string) {
    return this.saved('AND project_id=? ORDER BY name', required(id)).map(d => this.view(d, undefined, this.member, 1))
  }

  pending(runId: string) {
    const rows = stmt(this.db, `SELECT workflow_id, snapshot FROM workflow_reviews w
      WHERE run_id=? AND ${WORKFLOW_ASKS} ORDER BY rowid DESC`).all(required(runId)) as (Snapshot & {workflow_id: string})[]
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
      if ('unavailable' in current) throw new Error('Choose an approved agent in the same project.')
      if (ref.token !== current.agent.token || ref.revision !== current.agent.revision)
        throw new Error('Run settings changed. Refresh and review again.')
      return current
    })
    const agents = chosen.map(c => c.agent)
    const folderId = chosen[0]!.folderId
    if (chosen.some(c => c.folderId !== folderId || c.agent.folder !== agents[0]!.folder))
      throw new Error('Choose agents in the same project folder.')
    // An archived workflow gave its name up. See remove().
    if (stmt(db, 'SELECT 1 FROM managed_workflows WHERE name=?').get(name)) throw new Error('Choose a unique workflow name.')
    const bus = eventBus(db)
    const policy = validatePolicy(input.policy, agents.length)
    const edges = connections(agents.length, policy?.parallel)
    const d: Definition = { id: randomUUID(), name, projectId, agents, policy, folderId }
    const subs: string[] = []
    transaction(db, () => {
      for (const link of edges) {
        const receiver = agents[link.target]!
        const source = agents[link.source]!
        // In this project only: an earlier workflow keeps its connection of the same pair in the project they left.
        const edge = () => bus.subscriptions(receiver.id).find(s => s.scope === folderId &&
          s.topic === 'agent.output.ready' && s.target === receiver.id && s.source === source.id)
        if (edge()) throw new Error('Workflows require dedicated connections. Review existing agent triggers.')
        this.runtime.connect(source, receiver)
        const saved = edge()
        if (!saved) throw new Error('Could not verify the connection.')
        subs.push(saved.id)
      }
      stmt(db, 'INSERT INTO managed_workflows(id,name,project_id,reviewer,definition) VALUES(?,?,?,?,?)')
        .run(d.id, name, projectId ?? null, agents.at(-1)!.id, JSON.stringify(d))
      edges.forEach(({ source, target }, i) => {
        stmt(db, 'INSERT INTO workflow_edges(sub,workflow_id,source,target) VALUES(?,?,?,?)')
          .run(subs[i]!, d.id, source, target)
      })
      afterCommit(db, () => this.runtime.changed(agents.map(a => a.id), []))
    })
  }

  run(id: string) {
    const d = this.get(id)
    const first = this.live(d)[0]!
    if (rules(d).start === 'scheduled') throw new Error('This workflow starts only on scheduled runs.')
    return this.runtime.run(first, () => { this.live(this.get(id)) }, d.id)
  }

  // Restrict the dispatch snapshot, not just the UI. All edges of a fan-out
  // share one admission and one budget reservation in the attempt transaction.
  audience(links: Subscription[], attempt: string, at: number, trigger: ManagedAttempt['trigger'],
    requested?: string, handoff?: Handoff) {
    const allowed = new Map<string, boolean>()
    return links.filter(link => {
      const edge = routeFor(this.db, link.id)
      if (!edge) return true
      if (edge.source !== 0) return edge.id === handoff?.id && edge.source === handoff.position
      if (allowed.has(edge.id)) return allowed.get(edge.id)
      const d = this.get(edge.id)
      const policy = rules(d)
      let admit = policy.start === 'any' || (policy.start === 'workflow' ? requested === d.id : trigger === 'scheduled')
      if (admit && policy.dailyLimit && usedToday(this.db, d.id, at) >= policy.dailyLimit) {
        if (requested === d.id) throw new Error('Workflow daily limit reached.')
        admit = false
      }
      if (admit) {
        try { this.live(d) } catch (error) {
          if (requested === d.id) throw error
          admit = false
        }
      }
      if (admit) recordStep(this.db, { id: d.id, root: attempt, position: 0 }, attempt, at, trigger)
      allowed.set(d.id, admit)
      return admit
    })
  }

  prepare(delivery: Delivery) {
    const route = routeFor(this.db, delivery.sub)
    if (!route) return null
    return prepareHandoff(this.db, route, delivery, this.now())
  }

  verify(id: string) {
    this.live(this.get(id))
  }

  /** The connections of an agent that a workflow owns, each with the name its workflow shows. */
  owned(agentId: string) {
    const rows = stmt(this.db, `SELECT e.sub, json_extract(m.definition, '$.name') AS name FROM local_event_subscriptions s
      JOIN workflow_edges e ON e.sub = s.id JOIN managed_workflows m ON m.id = e.workflow_id
      WHERE s.source = ?1 OR s.target = ?1`).all(agentId) as { sub: string; name: string }[]
    return new Map(rows.map(row => [row.sub, row.name]))
  }

  // Removal archives. The steps and decisions stay under the workflow's id and its connections go.
  // The name column is unique, so the archived row hands its name over for reuse and keeps it in its definition.
  remove(id: string) {
    const db = this.db
    const d = this.get(id)
    const bus = eventBus(db)
    transaction(db, () => {
      const affected = stmt(db, 'SELECT DISTINCT run_id FROM workflow_reviews WHERE workflow_id=? AND decision IS NULL').all(id)
      const own = stmt(db, 'SELECT sub FROM workflow_edges WHERE workflow_id=?').all(id)
      // An agent connected to one of this workflow's decisions has nothing left to follow.
      const followers = WORKFLOW_DECISIONS.flatMap(choice => bus.subscriptions(decisionSource(id, choice))
        .map(link => ({ link, name: decisionLabel(d.name, choice) })))
      stmt(db, 'UPDATE managed_workflows SET archived_at=?, name=id WHERE id=?').run(this.now(), id)
      stmt(db, 'DELETE FROM workflow_edges WHERE workflow_id=?').run(id)
      for (const { sub } of own) this.runtime.disconnect(String(sub))
      for (const follower of followers) this.runtime.disconnect(follower.link.id, follower)
      const agents = new Set([...d.agents.map(a => a.id), ...followers.map(({ link }) => link.target)])
      afterCommit(db, () => this.runtime.changed([...agents], affected.map(r => String(r.run_id))))
    })
  }

  reviewers(agentId: string) {
    return this.saved('AND reviewer=?', agentId)
  }

  private verifiedRun(d: Definition, attempt: string, runId: string, answeredAfter?: number) {
    const [run] = policyRuns(this.db, d.id, d.agents, this.runtime.preparing, attempt, this.now())
    if (!run || run.steps.length !== d.agents.length || run.steps.some(step => step.outcome !== 'completed' || !step.runId))
      return
    try { this.live(d) } catch { return }
    const last = stmt(this.db, `SELECT run_id AS runId, after_seq AS afterSeq FROM managed_attempts
      WHERE id=? AND run_id=? AND trigger='event' AND message_seq IS NULL AND after_seq IS NOT NULL`)
      .get(attempt, runId) as { runId: string; afterSeq: number } | undefined
    if (!last || !confirmedAnswer(this.db, { runId, afterSeq: answeredAfter ?? last.afterSeq })) return
    run.state = 'review'
    delete run.answerIn
    return run
  }

  /** `answeredAfter` is where the later turn began that finished a step which first ended without a review. */
  complete(paths: Definition[], attempt: string, runId: string, answer: string, answeredAfter?: number) {
    for (const d of paths) {
      const run = this.verifiedRun(d, attempt, runId, answeredAfter)
      if (!run || !answer) continue
      run.brief = maskCredentials(answer).slice(0, 4000)
      // The existing settlement notification includes the reviewer session.
      stmt(this.db, `INSERT INTO workflow_reviews(workflow_id,root,run_id,snapshot) VALUES(?,?,?,?)
        ON CONFLICT(workflow_id,root) DO NOTHING`).run(d.id, run.id, runId, JSON.stringify(run))
    }
  }

  // A removed workflow keeps its decisions and takes no new one. The run comes back as it is saved.
  private review(id: string, root: string) {
    const { folderId } = this.get(id)
    const row = stmt(this.db, `SELECT decision,snapshot,run_id FROM workflow_reviews w WHERE workflow_id=? AND root=? AND (decision IS NOT NULL OR NOT ${WORKFLOW_HELD})`)
      .get(required(id), required(root)) as (Review & {run_id: string}) | undefined
    if (!row) throw new Error('This decision is no longer available.')
    return { run: snapshot(row), aside: row.decision === NOT_NOW, session: row.run_id, folderId }
  }

  private write(id: string, root: string, decision: string, run: WorkflowRun) {
    stmt(this.db, 'UPDATE workflow_reviews SET decision=?,snapshot=? WHERE workflow_id=? AND root=?')
      .run(decision, JSON.stringify(run), id, root)
  }

  // A decision is final. Its event is written with it under one identity for the run and choice, so recording the
  // same choice again starts no agent twice.
  decide(id: string, root: string, decision: WorkflowDecision, note: string) {
    if (!WORKFLOW_DECISIONS.includes(decision) || typeof note !== 'string' || note.length > 2000) throw new Error('Invalid decision.')
    const { run, session, folderId } = this.review(id, root)
    if (run.decision) throw new Error('Already decided. Refresh the workflow.')
    const entry = { at: this.now(), choice: decision, note: note.trim() }
    const db = this.db
    transaction(db, () => {
      this.write(id, root, decision, { ...run, decision, note: entry.note, decisions: [...run.decisions ?? [], entry] })
      publishSource(db, DECISION_RECORDED, decisionSource(id, decision), root, () => folderId,
        JSON.stringify({ workflow: id, run: root, choice: decision }))
      afterCommit(db, () => this.runtime.changed([], [session]))
    })
  }

  /** What happened after an approval, saved once. It is not a decision and publishes nothing. */
  addResult(id: string, root: string, result: string) {
    if (typeof result !== 'string' || !result.trim() || result.length > 2000) throw new Error('Invalid result.')
    const { run, session } = this.review(id, root)
    if (run.decision !== 'Approve') throw new Error('Approve the run before adding a result.')
    if (run.result) throw new Error('Result already added. Refresh the workflow.')
    this.write(id, root, run.decision, { ...run, result: result.trim(), resultAt: this.now() })
    this.runtime.changed([], [session])
  }

  /** Sets a run aside: out of Needs You and still open to a decision. Nothing is recorded as decided or published. */
  notNow(id: string, root: string) {
    const { run, aside, session } = this.review(id, root)
    if (run.decision) throw new Error('Already decided. Refresh the workflow.')
    if (aside) return
    this.write(id, root, NOT_NOW, run)
    this.runtime.changed([], [session])
  }

  /**
   * One page of the workflows of a project, newest first, each with the two decisions it offers as sources.
   * The project is the folder's identity, as readiness reads it: a renamed folder keeps its workflows.
   */
  decisionSources(project: ManagedProject, before: number, limit: number) {
    return this.rows<Source & { cursor: number }>('rowid AS cursor, ' + SOURCE,
      "AND json_extract(definition, '$.folderId') = ? AND rowid < ? ORDER BY rowid DESC LIMIT ?", project.folderId, before, limit)
      .map(row => ({ cursor: row.cursor, entries: WORKFLOW_DECISIONS.map(choice =>
        ({ source: decisionSource(row.id, choice), name: decisionLabel(row.name, choice) })) }))
  }

  /** The name of one decision source, for a receiver in the workflow's own project. The caller checks the receiver's folder. */
  decisionLabel(source: string, project: { folderId?: string }) {
    const named = decisionOf(source)
    if (!named) throw new Error('Choose a source in this project.')
    const [workflow] = this.rows<Source>(SOURCE, 'AND id=?', named.workflow)
    if (!workflow) throw new Error('Workflow no longer available.')
    if (workflow.folderId !== project.folderId) throw new Error('Choose a source in this project.')
    return decisionLabel(workflow.name, named.choice)
  }

  /** What a connected agent is told about a recorded decision: the choice, its note and the reviewer's brief. */
  recorded(resultRef: string) {
    const { workflow, run, choice } = JSON.parse(resultRef) as { workflow: string; run: string; choice: WorkflowDecision }
    const [row] = this.rows<{ name: string; snapshot: string | null }>(`name, (SELECT snapshot FROM workflow_reviews r
      WHERE r.workflow_id = managed_workflows.id AND r.root = ? AND r.decision = ?) AS snapshot`, 'AND id=?', run, choice, workflow)
    if (!row?.snapshot) throw new Error('This decision is no longer available.')
    const { note, brief } = snapshot({ snapshot: row.snapshot })
    return ['Workflow: ' + row.name, 'Decision: ' + choice, ...(note ? ['Note: ' + note] : []),
      ...(brief ? ['', 'Reviewer’s brief:', brief] : [])].join('\n')
  }
}
