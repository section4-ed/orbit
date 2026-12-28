import { readAssumptions } from '../../shared/agentWeekly'

type Source = 'plan' | 'groups' | 'assumptions'

// Only an authorized Work read needs the initial renderer value. Later local edits
// update that value directly, including a clear while the first read is in flight.
export function mobileSnapshots(read: (source: Source) => Promise<string | null | undefined | { plan: string | null; hours: string | null }>) {
  const cache = new Map<Source, string | null>()
  const loading = new Map<Source, Promise<void>>()
  let groups: unknown
  let hours: unknown
  let hoursKnown = false
  function update(source: Source | 'hours', text: string | null) {
    if (source === 'hours') {
      hoursKnown = true
      try { hours = text ? JSON.parse(text) : undefined }
      catch { hours = undefined }
      return
    }
    if (cache.get(source) === text) return
    cache.set(source, text)
    if (source === 'groups') {
      try { groups = text ? JSON.parse(text) : undefined }
      catch { groups = undefined }
    }
  }
  function ensure(source: Source) {
    if (cache.has(source) && (source !== 'plan' || hoursKnown)) return
    const pending = loading.get(source)
    if (pending) return pending
    const next = read(source).then(text => {
      if (text && typeof text === 'object') {
        if (!cache.has(source)) update(source, text.plan)
        if (!hoursKnown) update('hours', text.hours)
      } else if (text !== undefined) {
        if (source === 'plan') hoursKnown = true
        if (!cache.has(source)) update(source, text)
      }
    }).catch(() => { /* A closed window can be retried on the next explicit read. */ })
      .finally(() => loading.delete(source))
    loading.set(source, next)
    return next
  }
  return {
    update,
    plan: async () => { await ensure('plan'); return cache.get('plan') ?? null },
    hours: () => hours,
    ensureGroups: async () => { await ensure('groups') },
    agentGroups: () => groups,
    assumptions: async () => { await ensure('assumptions'); return readAssumptions(cache.get('assumptions') ?? null) },
  }
}
