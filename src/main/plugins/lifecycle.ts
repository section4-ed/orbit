import { isDeepStrictEqual } from 'node:util'
import type { InstalledPlugin, PluginReleaseInfo, PluginTrustStatus } from '../../shared/plugins/install'
import { pluginKey, samePluginSource } from '../../shared/plugins/install'
import { hasOutdatedPluginGrants, matchPluginGrants } from '../../shared/plugins/manifest'
import { pluginApprovalRevision, type PluginInstallation, type PluginStore, type VerifiedBundle } from '../store/plugins'
import { readPluginArchive } from './archive'

export function releaseInfo({ source, repository, publisher, url, manifest, details, privateRelease }: VerifiedBundle): PluginReleaseInfo {
  return { source, repository, publisher, url, manifest, details, privateRelease }
}

export function listInstallations(store: PluginStore, trust: (row: PluginInstallation) => PluginTrustStatus,
  keys?: readonly string[]): InstalledPlugin[] {
  const rows = keys ? keys.flatMap(key => store.get(key) ?? []) : store.list()
  return rows.map(row => ({
    ...releaseInfo(row.active), enabled: row.enabled, rollbackVersion: row.previous?.manifest.version ?? null,
    hasSavedConnectorData: store.hasSavedConnectorData(row.active.source),
    ...(row.active.manifest.grants && { trust: trust(row) }),
    ...(matchPluginGrants(row.active.manifest.grants) && {
      approvalRevision: pluginApprovalRevision(store.db, row.active),
    }),
  }))
}

export async function verifyStored(store: PluginStore, bundle: VerifiedBundle) {
  if (hasOutdatedPluginGrants(bundle.manifest.grants)) throw new Error('Update this plugin to use it again')
  const { manifest, code, preview } = await readPluginArchive(store.read(bundle), bundle.tag)
  if (!isDeepStrictEqual(manifest, bundle.manifest) || manifest.id !== bundle.source.pluginId) {
    throw new Error('Stored plugin manifest changed')
  }
  return { source: bundle.source, name: manifest.name, code, preview, ...(manifest.grants && { projects: true, grants: manifest.grants, connector: manifest.connector }) }
}

export async function recoverInstallations(store: PluginStore): Promise<void> {
  for (const row of store.list()) {
    const previous = row.previous && samePluginSource(row.active.source, row.previous.source) &&
      await verifyStored(store, row.previous).then(() => true, () => false) ? row.previous : null
    if (hasOutdatedPluginGrants(row.active.manifest.grants)) {
      // Keep the source and version for updates and data removal, with no permission to open the old view.
      const dormant: PluginInstallation = {
        ...row, previous, enabled: false, working: false,
        approval: row.approval?.kind === 'revoked' ? row.approval : { kind: 'required', reason: 'grants-changed' },
      }
      if (!isDeepStrictEqual(row, dormant)) store.save(dormant)
    } else if (await verifyStored(store, row.active).then(() => true, () => false)) {
      if (row.previous !== previous) store.save({ ...row, previous })
    } else if (previous) {
      store.save(rollbackRelease(row, previous))
    } else {
      store.remove(pluginKey(row.active.source), true)
    }
  }
  store.collect()
}

export function withRelease(prior: PluginInstallation | undefined, active: VerifiedBundle): PluginInstallation {
  const enabled = prior?.enabled ?? true
  // An update awaiting approval has never run. Keep the last trusted fallback across more updates.
  if (active.manifest.grants && prior?.approval?.kind === 'required' && prior.approval.rollback &&
      prior.previous?.digest === prior.approval.rollback.digest) {
    return { active, previous: prior.previous, approval: prior.approval, enabled, working: enabled }
  }
  return {
    ...releaseApproval(prior, active),
    active, previous: prior?.working ? prior.active : prior?.previous ?? null, enabled, working: enabled,
  }
}

export function rollbackRelease(row: PluginInstallation, active: VerifiedBundle): PluginInstallation {
  const saved = row.approval?.kind === 'required' && row.approval.rollback
  const decision = saved && saved.digest === active.digest ? { approval: saved.approval } : releaseApproval(row, active)
  return { ...row, ...decision, active, previous: null, working: true }
}

function releaseApproval(prior: PluginInstallation | undefined, active: VerifiedBundle): Pick<PluginInstallation, 'approval'> {
  if (prior && prior.approval?.kind !== 'revoked' && (!isDeepStrictEqual(prior.active.manifest.grants, active.manifest.grants) ||
      !isDeepStrictEqual(prior.active.manifest.connector, active.manifest.connector))) {
    return { approval: { kind: 'required', reason: 'grants-changed' } }
  }
  return prior?.approval ? { approval: prior.approval } : {}
}
