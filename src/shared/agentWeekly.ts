import type { AgentDraft, DraftList } from './portableAgents'
import { STANDING_RUNS_MAX, type StandingAgent } from './standing'

type Snapshot = NonNullable<DraftList['portfolio']>[string]
export type Assumptions = { metrics?: Record<string, string>; rate: number; minutes: Record<string, number>; useful: Record<string, number> }
export const assumptionsKey = 'orbit.agents.assumptions.v1'
export const defaults = (): Assumptions => ({ rate: 60, minutes: {}, useful: {} })

export type Entry = { id: string; name: string; draft?: AgentDraft; snapshot?: Snapshot; external?: StandingAgent }
export type Summary = ReturnType<typeof summarize>

/** Count confirmed results only. Even ten entries could mean the eleventh was evicted. */
export function summarize(entry: Entry, start: number, now: number, values: Assumptions) {
  const { snapshot, external, id } = entry
  const attempts = (snapshot?.history ?? []).filter(a => a.at >= start && a.at <= now)
  // A provider can report a new trigger before that run reaches its history listing.
  const recent = new Map(external?.runs.map(run => [run.id, run]))
  if (external?.lastRun && !recent.has(external.lastRun.id)) recent.set(external.lastRun.id, external.lastRun)
  const thisWeek = [...recent.values()].filter(r => Date.parse(r.at) >= start && Date.parse(r.at) <= now)
  const count = external ? thisWeek.length : attempts.length
  // Keep checks in the bounded accounting history, but only label executions as runs.
  const runs = external ? thisWeek.filter(r => r.result !== 'skipped').length
    : attempts.filter(a => !a.notDispatched && a.runId && a.outcome !== 'quiet' && a.outcome !== 'filtered').length
  const partial = count >= STANDING_RUNS_MAX
  const useful = attempts.filter(a => a.outcome === 'completed' && values.useful[a.id] === a.at).length
  const minutes = values.minutes[id] ?? 0
  const total = (field: 'activeMs' | 'costUsd') =>
    !partial && attempts.length && attempts.every(a => a[field] != null) ? attempts.reduce((sum, a) => sum + a[field]!, 0) : null
  const cost = total('costUsd')
  const runtime = total('activeMs')
  const saved = !partial && attempts.length && minutes > 0 ? useful * minutes * 60000 : null
  const net = cost !== null && saved !== null ? saved * values.rate / 3600000 - cost : null
  const roi = returnOnCost(net, cost)
  const reason = partial ? 'Partial history' : external ? 'Provider history only' : !count ? 'No attempts this week'
    : !minutes ? 'Set minutes saved' : cost === null ? 'Cost unavailable' : null
  return { ...entry, attempts, count, runs, partial, useful, minutes, cost, runtime, saved, net, roi, reason }
}

export function returnOnCost(net: number | null, cost: number | null) {
  return net !== null && cost !== null && cost > 0 ? net / cost : null
}

export function readAssumptions(text: string | null): Assumptions {
  try {
    const data = JSON.parse(text ?? 'null')
    if (data && Number.isFinite(data.rate) && data.rate >= 0 && data.minutes && data.useful) return data
  } catch { /* Ignore damaged settings. */ }
  return defaults()
}

export function scorecard(rows: Pick<Summary, 'net' | 'cost' | 'saved' | 'useful'>[]) {
  const included = rows.filter(row => row.net !== null)
  const sum = (by: 'saved' | 'cost' | 'net') => included.length ? included.reduce((n, row) => n + row[by]!, 0) : null
  const net = sum('net')
  const cost = sum('cost')
  return { net, cost, roi: returnOnCost(net, cost), saved: sum('saved'), count: included.length,
    useful: included.reduce((sum, row) => sum + row.useful, 0) }
}
