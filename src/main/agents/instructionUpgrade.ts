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
import { OrganizationError, organizeInstructions } from './organizeInstructions'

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
const providerFailure = 'The default provider could not complete the rewrite.'
const malformed = 'The provider returned invalid plan sections.'
function reason(error: unknown) {
  if (error instanceof OrganizationError) return error.message
  if (error instanceof Error && error.message.startsWith('housekeeping organize_plan: malformed model output'))
    return malformed
  if (error instanceof Error && error.message.startsWith('housekeeping organize_plan: timed out'))
    return 'The provider timed out while rewriting this plan.'
  return providerFailure
}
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
      issue TEXT, proposal TEXT, attempts INTEGER NOT NULL DEFAULT 0, compact INTEGER NOT NULL DEFAULT 0
    )`)
    for (const { id, source } of candidates)
      stmt(db, 'INSERT INTO managed_instruction_upgrade(id, source) VALUES (?, ?)').run(id, source)
  })
}

export async function organizeExistingPlans(db: DatabaseSync, agents: PortableAgents, stopped: () => boolean, organizer: Organizer, ids?: string[], retry?: Revision) {
  if (retry) {
    const draft = agents.current(retry)
    const row = stmt(db, "SELECT source FROM managed_instruction_upgrade WHERE id = ? AND state = 'failed'").get(retry.id)
    if (!row || !eligible(draft, getSetting(db, CALENDAR_KEY)) || sourceKey(draft) !== row.source)
      throw new Error('This plan changed. Reopen the agent.')
    if (!organizer.provider()) throw new Error(unavailable)
  }
  if (!hasTable(db, 'managed_instruction_upgrade')) {
    try {
      await inventory(db, agents, stopped, ids)
    } catch {
      return { report: 'Orbit could not check the agent folder for instructions. Check permissions and reopen Orbit.', failed: true, changed: false }
    }
  }
  if (stopped()) return
  // The previous organizer stopped after two verbatim attempts. Upgrade its
  // checkpoint atomically, including interrupted batches. Never rescan the
  // library or replace proposals already saved, dismissed or awaiting review.
  if (!stmt(db, "SELECT 1 FROM pragma_table_info('managed_instruction_upgrade') WHERE name = 'compact'").get()) {
    transaction(db, () => {
      db.exec(`ALTER TABLE managed_instruction_upgrade ADD COLUMN compact INTEGER NOT NULL DEFAULT 0;
        UPDATE managed_instruction_upgrade SET state = 'pending', attempts = 0, issue = NULL
        WHERE state IN ('failed', 'pending') AND proposal IS NULL`)
    })
  }
  // While disabled, defer the queue without reopening files or taking job slots.
  const pendingWork = !retry && stmt(db, "SELECT 1 FROM managed_instruction_upgrade WHERE state = 'pending' AND proposal IS NULL LIMIT 1").get()
  const blocked = pendingWork && !organizer.provider()
  const deferred = blocked ? stmt(db, `UPDATE managed_instruction_upgrade SET issue = ?
    WHERE state = 'pending' AND proposal IS NULL AND issue IS NOT ?`).run(unavailable, unavailable) : undefined
  const rows = stmt(db, `SELECT id, source, issue, proposal, compact FROM managed_instruction_upgrade
    WHERE (state = 'pending' AND ? IS NULL AND (? = 0 OR proposal IS NOT NULL))
       OR (state = 'failed' AND id = ?) ORDER BY id`).all(retry?.id ?? null, blocked ? 1 : 0, retry?.id ?? null) as {
    id: string; source: string | null; issue: string | null; proposal: string | null; compact: number
  }[]
  let changed = false
  let issuesChanged = !!deferred?.changes
  for (const [index, { id, source, issue: previous, proposal, compact }] of rows.entries()) {
    if (index && index % 16 === 0) await yieldToApp()
    if (stopped()) return
    let issue = unreadable
    let sent = false
    let validated = false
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
        issue = providerFailure
        return organizeInstructions(provider, draft.definition, () => {
          if (stopped() || organizer.provider() !== provider || !current()) throw new Error('Plan or provider changed.')
          sent = true
        }, !!compact)
      })
      if (stopped()) return
      if (!current()) {
        skip()
        continue
      }
      if (plan?.schemaVersion !== 3 || plan.name !== draft.definition.name || !hasSections(plan)) throw new Error('No plan available.')
      validated = true
      sent = false
      issue = 'Check disk space and write access to save the structured instructions.'
      // Never change the revision or approval of a configured agent behind the user's back.
      const review = stmt(db, 'SELECT 1 FROM managed_runs WHERE agent_id = ?').get(id)
      // Retry local persistence without sending a validated result again.
      const serialized = proposal ?? JSON.stringify(plan)
      if (!proposal) stmt(db, 'UPDATE managed_instruction_upgrade SET proposal = ? WHERE id = ?').run(serialized, id)
      if (!review) agents.save(plan, draft)
      stmt(db, 'UPDATE managed_instruction_upgrade SET state = ?, issue = NULL, proposal = ? WHERE id = ?')
        .run(review ? 'review' : 'saved', review ? serialized : null, id)
      changed = true
      if (previous) issuesChanged = true
    } catch (error) {
      if (stopped()) return
      if (isMissing(error) && agents.isArchived(id)) {
        skip()
        continue
      }
      if (issue === providerFailure) issue = reason(error)
      if (retry && !sent && !validated) throw new Error(issue)
      if (previous !== issue) issuesChanged = true
      // A permanently invalid result must not generate a bill on every subsequent launch.
      const count = Number(sent)
      const simpler = compact || Number(sent && (error instanceof OrganizationError || issue === malformed))
      const row = stmt(db, `UPDATE managed_instruction_upgrade SET issue = ?, attempts = attempts + ?,
        compact = ?, state = CASE WHEN proposal IS NULL AND attempts + ? >= 2 THEN 'failed' ELSE 'pending' END
        WHERE id = ? RETURNING state`).get(issue, count, simpler, count, id)
      if (row?.state !== (retry ? 'failed' : 'pending')) changed = true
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
    failed ? `Could not organize ${failed} after two attempts. For unchanged plans, choose Retry organization in Manage agent.` : '',
    ...stmt(db, 'SELECT DISTINCT issue FROM managed_instruction_upgrade WHERE issue IS NOT NULL ORDER BY issue').all().map(row => String(row.issue)),
  ].filter(Boolean).join('\n\n')
  return { report, failed: pending + failed > 0, complete: !pending, changed: changed || issuesChanged, issuesChanged }
}

// Only load the comparison and current approval token on demand.
export function planUpgradeStatus(db: DatabaseSync, drafts: AgentDraft[]) {
  if (!hasTable(db, 'managed_instruction_upgrade')) return {}
  const rows = stmt(db, "SELECT id, source, state, issue FROM managed_instruction_upgrade WHERE state IN ('review', 'failed')").all()
  if (!rows.length) return {}
  const calendar = getSetting(db, CALENDAR_KEY)
  const sources = new Map(rows.map(row => [row.id, row]))
  const planReviews: Record<string, true> = {}
  const planRetryIssues: Record<string, string> = {}
  for (const draft of drafts) {
    const row = sources.get(draft.id)
    if (!row || !eligible(draft, calendar) || sourceKey(draft) !== row.source) continue
    if (row.state === 'review') planReviews[draft.id] = true
    else planRetryIssues[draft.id] = String(row.issue ?? providerFailure)
  }
  return {
    ...(Object.keys(planReviews).length && { planReviews }),
    ...(Object.keys(planRetryIssues).length && { planRetryIssues }),
  }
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

// Only undo a file that matches BOTH the exact approved proposal and the
// original source checkpoint. Never overwrite a later edit or enable a binding.
export function recoverPlanHandoffs(db: DatabaseSync, agents: Pick<PortableAgents, 'get' | 'rollbackRevision'>) {
  if (!hasTable(db, 'managed_instruction_upgrade')) return
  const interrupted = stmt(db, "SELECT id, source, proposal FROM managed_instruction_upgrade WHERE state = 'applying'").all()
  for (const { id, source, proposal } of interrupted) {
    try {
      const draft = agents.get(String(id))
      const original = (prior: AgentDraft) => eligible(prior, getSetting(db, CALENDAR_KEY)) && sourceKey(prior) === source
      if (!original(draft)) {
        // Recovery can be deferred for a missing archive. An intervening
        // approval or edit supersedes the interrupted switch.
        const binding = stmt(db, "SELECT json_extract(binding, '$.revision') AS revision FROM managed_runs WHERE agent_id = ?").get(id)
        if (!binding || Number(binding.revision) >= draft.revision || draft.revision < 2 || JSON.stringify(draft.definition) !== proposal) {
          stmt(db, 'DELETE FROM managed_instruction_upgrade WHERE id = ?').run(id)
          continue
        }
        agents.rollbackRevision(draft, original)
      }
      stmt(db, "UPDATE managed_instruction_upgrade SET state = 'review' WHERE id = ?").run(id)
    } catch {
      // Leave the marker for the next launch if the folder is unavailable.
      console.warn('[orbit] Could not restore an interrupted plan review.')
    }
  }
}

export function answerPlan(db: DatabaseSync, agents: Pick<PortableAgents, 'get' | 'rollbackRevision'>, runs: Pick<ManagedRuns, 'revise'>,
  ref: Revision, review: unknown, accept: unknown) {
  const expected = reviewPlan(db, agents, ref)
  if (typeof accept !== 'boolean' || JSON.stringify(review) !== JSON.stringify(expected))
    throw new Error('The plan or run settings changed. Reopen this agent to review it again.')
  if (!accept) {
    stmt(db, 'DELETE FROM managed_instruction_upgrade WHERE id = ?').run(ref.id)
    return
  }
  // Commit the intent separately. A crash after the filesystem write rolls
  // SQLite back to this marker even though process-local undo hooks are gone.
  stmt(db, "UPDATE managed_instruction_upgrade SET state = 'applying' WHERE id = ?").run(ref.id)
  try {
    transaction(db, () => {
      runs.revise(ref, expected.plan)
      stmt(db, 'DELETE FROM managed_instruction_upgrade WHERE id = ?').run(ref.id)
    })
  } catch (error) {
    recoverPlanHandoffs(db, agents)
    throw error
  }
}
