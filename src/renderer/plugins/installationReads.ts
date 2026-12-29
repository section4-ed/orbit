import { pluginKey, type InstalledPlugin, type PluginSettingsBridge } from '../../shared/plugins/install'
import { sameData } from '../state/shareRows'
import { latestRead } from '../state/useBridgeRead'

/** Invalidate immediately even if visibility defers the next request. Only the
 * winning read can consume the accumulated source keys. */
export function installationReads(
  api: Pick<PluginSettingsBridge, 'list'>,
  accept: (list: InstalledPlugin[], keys?: ReadonlySet<string>) => void,
  failed: (error: unknown) => void,
) {
  let pending: Set<string> | undefined
  const reads = latestRead(
    () => pending ? api.list([...pending]) : api.list(),
    list => {
      const keys = pending
      pending = new Set()
      accept(list, keys)
    },
    error => {
      pending = undefined
      failed(error)
    },
  )
  return {
    reread: reads.reread,
    dispose: reads.dispose,
    invalidate(source?: string) {
      reads.dispose()
      if (source === undefined) pending = undefined
      else pending?.add(source)
    },
  }
}

export function applyInstallations(current: InstalledPlugin[] | null, snapshot: InstalledPlugin[], sources?: ReadonlySet<string>) {
  if (!current) return snapshot
  if (!sources) {
    const existing = new Map(current.map(plugin => [pluginKey(plugin.source), plugin]))
    const next = snapshot.map(plugin => {
      const previous = existing.get(pluginKey(plugin.source))
      return previous && sameData(previous, plugin) ? previous : plugin
    })
    return next.length === current.length && next.every((plugin, index) => plugin === current[index]) ? current : next
  }

  const updates = new Map<string, InstalledPlugin>()
  for (const plugin of snapshot) {
    const key = pluginKey(plugin.source)
    if (sources.has(key)) updates.set(key, plugin)
    if (updates.size === sources.size) break
  }
  let changed = false
  const next: InstalledPlugin[] = []
  for (const plugin of current) {
    const key = pluginKey(plugin.source)
    if (!sources.has(key)) {
      next.push(plugin)
      continue
    }
    const update = updates.get(key)
    updates.delete(key)
    if (update && sameData(plugin, update)) next.push(plugin)
    else {
      changed = true
      if (update) next.push(update)
    }
  }
  // The host orders installations by source key. Keep surviving cards in place when inserting a new one.
  for (const [key, plugin] of updates) {
    const index = next.findIndex(row => pluginKey(row.source) > key)
    next.splice(index < 0 ? next.length : index, 0, plugin)
  }
  return changed || updates.size ? next : current
}
