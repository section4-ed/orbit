import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { setImmediate as yieldToApp } from 'node:timers/promises'
import { hasSections } from '../../shared/agentPlan'
import { parsePortableDefinition, type AgentDraft, type AgentPlan, type PlanReview, type Revision } from '../../shared/portableAgents'
import type { HousekeeperJobs } from '../housekeeper-jobs'
import type { Housekeeper } from '../housekeeping'
import type { ManagedRuns } from '../managedRuns'
import type { PortableAgents } from '../portableAgents'
import { hasTable, stmt, transaction } from '../store/db'
import { isMissing } from '../fsErrors'
import { getSetting } from '../store/settings'
import { CALENDAR_KEY, isCalendarPlan } from './calendar'
import { organizeInstructions } from './organizeInstructions'

export interface Organizer {
  provider(): Housekeeper | null
  jobs: Pick<HousekeeperJobs, 'limited'>
}

type Candidate = AgentDraft & { definition: AgentPlan }
function eligible(draft: AgentDraft, calendar: string | null): draft is Candidate {
  const plan = draft.definition
  return draft.id !== calendar && !draft.imported && plan.schemaVersion !== 1 && !hasSections(plan) && !isCalendarPlan(plan)
}

// Include the content as a local replacement can reuse a revision number.
const sourceKey = ({ revision, definition }: Candidate) =>
  createHash('sha256').update(JSON.stringify([revision, definition.name, definition.instructions])).digest('hex')

const unavailable = 'Enable housekeeping and choose an installed default provider that supports automation.'
const invalid = 'Check provider access and the plan length. Orbit could not safely organize the original text.'
const unreadable = 'Check the local agent file and its permissions.'

/** Capture the installed library once, independently of the previous format-only upgrade. */
async function inventory(db: DatabaseSync, agents: PortableAgents, stopped: () => boolean, ids = agents.planUpgradeCandidates()) {
  if (!ids) throw new Error('Missing agent folder.')
  const calendar = getSetting(db, CALENDAR_KEY)
  const candidates: { id: string; source: string | null }[] = []
  for (const [index, id] of ids.entries()) {
    if (index && index % 16 === 0) await yieldToApp()
    if (stopped()) return
    try {
      const draft = agents.get(id)
      if (eligible(draft, calendar)) candidates.push({ id, source: sourceKey(draft) })
    } catch {
      candidates.push({ id, source: null })
    }
  }
  transaction(db, () => {
    db.exec(`CREATE TABLE managed_instruction_upgrade (
      id TEXT PRIMARY KEY, source TEXT, state TEXT NOT NULL DEFAULT 'pending',
      issue TEXT, proposal TEXT, attempts INTEGER NOT NULL DEFAULT 0
    )`)
    for (const { id, source } of candidates)
      stmt(db, 'INSERT INTO managed_instruction_upgrade(id, source) VALUES (?, ?)').run(id, source)
  })
}

export async function organizeExistingPlans(db: DatabaseSync, agents: PortableAgents, stopped: () => boolean, organizer: Organizer, ids?: string[]) {
  if (!hasTable(db, 'managed_instruction_upgrade')) {
    try {
      await inventory(db, agents, stopped, ids)
    } catch {
      return { report: 'Orbit could not check the agent folder for instructions. Check permissions and reopen Orbit.', failed: true, changed: false }
    }
  }
  if (stopped()) return
  // While disabled, defer the queue without reopening files or taking job slots.
  const pendingWork = stmt(db, "SELECT 1 FROM managed_instruction_upgrade WHERE state = 'pending' AND proposal IS NULL LIMIT 1").get()
  const blocked = pendingWork && !organizer.provider()
  const deferred = blocked ? stmt(db, `UPDATE managed_instruction_upgrade SET issue = ?
    WHERE state = 'pending' AND proposal IS NULL AND issue IS NOT ?`).run(unavailable, unavailable) : undefined
  const rows = stmt(db, `SELECT id, source, issue, proposal FROM managed_instruction_upgrade
    WHERE state = 'pending' AND (? = 0 OR proposal IS NOT NULL) ORDER BY id`).all(blocked ? 1 : 0) as {
    id: string; source: string | null; issue: string | null; proposal: string | null
  }[]
  let changed = false
  let issuesChanged = !!deferred?.changes
  for (const [index, { id, source, issue: previous, proposal }] of rows.entries()) {
    if (index && index % 16 === 0) await yieldToApp()
    if (stopped()) return
    let issue = unreadable
    let sent = false
    const skip = () => {
      if (previous) issuesChanged = true
      stmt(db, 'DELETE FROM managed_instruction_upgrade WHERE id = ?').run(id)
    }
    try {
      const draft = agents.get(id)
      if (!eligible(draft, getSetting(db, CALENDAR_KEY)) || (source && sourceKey(draft) !== source)) {
        skip()
        continue
      }
      const key = source ?? sourceKey(draft)
      if (!source) stmt(db, 'UPDATE managed_instruction_upgrade SET source = ? WHERE id = ?').run(key, id)
      const current = () => {
        const now = agents.get(id)
        return eligible(now, getSetting(db, CALENDAR_KEY)) && sourceKey(now) === key
      }
      const plan = proposal ? parsePortableDefinition(JSON.parse(proposal)) : await organizer.jobs.limited(async () => {
        if (stopped() || !current()) return
        const provider = organizer.provider()
        if (!provider) {
          issue = unavailable
          return
        }
        issue = invalid
        return organizeInstructions(provider, draft.definition, () => {
          if (stopped() || organizer.provider() !== provider || !current()) throw new Error('Plan or provider changed.')
          sent = true
        })
      })
      if (stopped()) return
      if (!current()) {
        skip()
        continue
      }
      if (plan?.schemaVersion !== 3 || plan.name !== draft.definition.name || !hasSections(plan)) throw new Error('No plan available.')
      sent = false
      issue = 'Check disk space and write access to save the structured instructions.'
      // Never change the revision or approval of a configured agent behind the user's back.
      const review = stmt(db, 'SELECT 1 FROM managed_runs WHERE agent_id = ?').get(id)
      if (!review) {
        // A filesystem failure must retry the local write without another provider call.
        if (!proposal) stmt(db, 'UPDATE managed_instruction_upgrade SET proposal = ? WHERE id = ?').run(JSON.stringify(plan), id)
        agents.save(plan, draft)
      }
      stmt(db, 'UPDATE managed_instruction_upgrade SET state = ?, issue = NULL, proposal = ? WHERE id = ?')
        .run(review ? 'review' : 'saved', review ? JSON.stringify(plan) : null, id)
      changed = true
      if (previous) issuesChanged = true
    } catch (error) {
      if (stopped()) return
      if (isMissing(error) && agents.isArchived(id)) {
        skip()
        continue
      }
      if (previous !== issue) issuesChanged = true
      // A permanently invalid result must not generate a bill on every subsequent launch.
      const count = Number(sent)
      stmt(db, `UPDATE managed_instruction_upgrade SET issue = ?, attempts = attempts + ?,
        state = CASE WHEN attempts + ? >= 2 THEN 'failed' ELSE 'pending' END WHERE id = ?`).run(issue, count, count, id)
    }
  }
  if (stopped()) return
  const { saved, review, pending, failed } = stmt(db, `SELECT count(*) FILTER (WHERE state = 'saved') AS saved,
    count(*) FILTER (WHERE state = 'review') AS review, count(*) FILTER (WHERE state = 'pending') AS pending,
    count(*) FILTER (WHERE state = 'failed') AS failed
    FROM managed_instruction_upgrade`).get() as { saved: number; review: number; pending: number; failed: number }
  const report = [
    saved ? `Organized instructions for ${saved} local ${saved === 1 ? 'draft' : 'drafts'}. The original is in History.` : '',
    review ? `Structured plans ready for review in Agents: ${review}. Open Manage agent to compare them. Existing schedules still use the original instructions.` : '',
    pending ? `Instructions left unchanged: ${pending}. Orbit will retry on the next launch.` : '',
    failed ? `Could not safely organize ${failed} after two attempts. Review the original instructions in Agents.` : '',
    ...stmt(db, 'SELECT DISTINCT issue FROM managed_instruction_upgrade WHERE issue IS NOT NULL ORDER BY issue').all().map(row => String(row.issue)),
  ].filter(Boolean).join('\n\n')
  return { report, failed: pending + failed > 0, complete: !pending, changed, issuesChanged }
}

// The portfolio needs only a badge. Load the comparison and current approval token on demand.
export function planReviews(db: DatabaseSync, drafts: AgentDraft[]) {
  if (!hasTable(db, 'managed_instruction_upgrade')) return
  const rows = stmt(db, "SELECT id, source FROM managed_instruction_upgrade WHERE state = 'review'").all()
  if (!rows.length) return
  const calendar = getSetting(db, CALENDAR_KEY)
  const sources = new Map(rows.map(row => [row.id, row.source]))
  const reviews: Record<string, true> = {}
  for (const draft of drafts) {
    if (sources.has(draft.id) && eligible(draft, calendar) && sourceKey(draft) === sources.get(draft.id)) reviews[draft.id] = true
  }
  return reviews
}

export function reviewPlan(db: DatabaseSync, agents: Pick<PortableAgents, 'get'>, ref: Revision): PlanReview {
  const draft = agents.get(ref.id)
  const row = stmt(db, `SELECT u.source, u.proposal, json_extract(m.binding, '$.token') AS token
    FROM managed_instruction_upgrade u JOIN managed_runs m ON m.agent_id = u.id
    WHERE u.id = ? AND u.state = 'review' AND json_valid(m.binding)`).get(ref.id)
  if (row && typeof row.token === 'string' && draft.revision === ref.revision && eligible(draft, getSetting(db, CALENDAR_KEY)) && sourceKey(draft) === row.source) {
    const plan = parsePortableDefinition(JSON.parse(String(row.proposal)))
    if (plan.schemaVersion === 3 && plan.name === draft.definition.name) return { plan, token: row.token }
  }
  throw new Error('This proposal is no longer available. Reopen the agent.')
}

export function answerPlan(db: DatabaseSync, agents: Pick<PortableAgents, 'get'>, runs: Pick<ManagedRuns, 'revise'>,
  ref: Revision, review: unknown, accept: unknown) {
  const expected = reviewPlan(db, agents, ref)
  if (typeof accept !== 'boolean' || JSON.stringify(review) !== JSON.stringify(expected))
    throw new Error('The plan or run settings changed. Reopen this agent to review it again.')
  if (accept) runs.revise(ref, expected.plan)
  stmt(db, 'DELETE FROM managed_instruction_upgrade WHERE id = ?').run(ref.id)
}
