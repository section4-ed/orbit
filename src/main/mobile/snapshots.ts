type Source = 'plan' | 'groups'

// Only an authorized Work read needs the initial renderer value. Later local edits
// update that value directly, including a clear while the first read is in flight.
export function mobileSnapshots(read: (source: Source) => Promise<string | null | undefined>) {
  const cache = new Map<Source, string | null>()
  const loading = new Map<Source, Promise<void>>()
  let groups: unknown
  function update(source: Source, text: string | null) {
    if (cache.get(source) === text) return
    cache.set(source, text)
    if (source === 'groups') {
      try { groups = text ? JSON.parse(text) : undefined }
      catch { groups = undefined }
    }
  }
  function ensure(source: Source) {
    if (cache.has(source)) return
    const pending = loading.get(source)
    if (pending) return pending
    const next = read(source).then(text => {
      if (text !== undefined && !cache.has(source)) update(source, text)
    }).catch(() => { /* A closed window can be retried on the next explicit read. */ })
      .finally(() => loading.delete(source))
    loading.set(source, next)
    return next
  }
  return {
    update,
    plan: async () => { await ensure('plan'); return cache.get('plan') ?? null },
    ensureGroups: async () => { await ensure('groups') },
    agentGroups: () => groups,
  }
}
