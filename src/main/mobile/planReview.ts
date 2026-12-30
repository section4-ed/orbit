import { createHash } from 'node:crypto'
import { toUSVString } from 'node:util'
import { asStructured, compilePlan, planLabels } from '../../shared/agentPlan'
import { PUBLIC_EVENTS } from '../../shared/automation'
import { hasManagedSchedule, scheduleLabel } from '../../shared/managedRuns'
import type { Run } from '../../shared/types'
import { hasHidden } from '../../shared/visibleText'
import { managedRequests, startProposals, type Pending } from '../managedRequests'
import { hasOpenPendingForRun } from '../store/runs'
import type { MobileDeps } from './run'

// A board label never fetches plan text or confers permission to save it.
export function proposalLabel(deps: MobileDeps, id: string) {
  return deps.planReviews?.() && managedRequests(deps.db).get(id)?.view?.action === 'revise'
    ? 'Plan revision' : 'Review on Mac'
}

function describe(request: Pending) {
  const { draft, proposed, config, enable, timeZone, disconnected } = request.view
  if (!proposed) return
  const before = asStructured(draft.definition)
  const after = asStructured(proposed.definition)
  const changed = (Object.keys(planLabels) as (keyof typeof planLabels)[]).filter(key =>
    key === 'instructions' ? before.instructions !== after.instructions :
      JSON.stringify(before.plan[key]) !== JSON.stringify(after.plan[key]))
  const settings = config ? [
    [config.provider, config.model, config.effort ?? 'Default effort'].join(' · '),
    hasManagedSchedule(config) ? [scheduleLabel(config), timeZone, enable ? 'Stays active' : 'Stays paused'].join(' · ') : 'Manual runs only',
    ...(config.slackCheck ? ['Slack check · ' + config.slackCheck.channelId, config.slackCheck.match] : []),
  ] : ['Unconfigured draft']
  const plan = {
    name: before.name, revision: proposed.revision, folder: request.project.folder,
    settings: settings.join('\n'), changes: changed.map(key => planLabels[key]).join(', '),
    previous: compilePlan(draft.definition), proposed: compilePlan(proposed.definition),
    removed: (disconnected ?? []).map(link => PUBLIC_EVENTS[link.topic].evidence + ' · ' + link.sourceName +
      ' → ' + (link.action === 'agent.run' ? link.targetName : 'Orbit bell')),
  }
  // Never send a partial review. Keep room for thread metadata in the 64 KB window.
  const json = JSON.stringify(plan)
  if (Buffer.byteLength(json) > 48_000 || Object.values(plan).flat().some(value =>
    typeof value === 'string' && (toUSVString(value) !== value || hasHidden(value)))) return
  return plan
}

// The host owns immutable proposal snapshots. Only the open thread compiles them.
const plans = new WeakMap<Pending, ReturnType<typeof describe>>()

export type PlanPrompt = { kind: 'plan'; generation: string; plan?: NonNullable<ReturnType<typeof describe>> }

export function mobilePlanReview(deps: MobileDeps, run: Run, start: number | undefined, known?: string) {
  if (!deps.planReviews?.() || !deps.answerManaged || !start) return
  const pending = managedRequests(deps.db).get(run.id)
  if (!pending || pending.view?.action !== 'revise' || pending.expiresAt <= Date.now() ||
      startProposals(deps.db, run.id).length || hasOpenPendingForRun(deps.db, run.id) ||
      (run.nativeRef && deps.approvals?.forSession(run.provider, run.nativeRef).length)) return
  if (!plans.has(pending)) plans.set(pending, describe(pending))
  const plan = plans.get(pending)
  if (!plan) return
  const id = pending.view.id
  const generation = createHash('sha256').update(JSON.stringify([
    'plan', id, run.id, run.nativeRef, run.folder, start, deps.controlRevision?.(),
  ])).digest('hex')
  const wire: PlanPrompt = { kind: 'plan', generation, ...(known === generation ? {} : { plan }) }
  return { id, wire }
}
