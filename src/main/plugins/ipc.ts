import type { PluginUpdates } from './updates'
import { isPluginKey } from '../../shared/plugins/install'
import { captureTrustedRenderer, trustedHandle } from '../trustedIpc'
import type { PluginInstaller } from './install'

function installationKey(value: unknown): string {
  if (!isPluginKey(value)) {
    throw new Error('Invalid plugin source')
  }
  return value
}

export function registerPluginIpc(installer: PluginInstaller, updates: PluginUpdates): void {
  trustedHandle('orbit:plugins:catalog', (_event, check, privateKey) => check === true
    ? updates.check(true, privateKey === undefined ? undefined : installationKey(privateKey)) : updates.catalog())
  trustedHandle('orbit:plugins:preview', (_event, id, version) => installer.preview(installationKey(id), version))
  trustedHandle('orbit:plugins:list', (_event, keys: unknown) => {
    if (keys === undefined) return installer.list()
    if (!Array.isArray(keys)) throw new Error('Invalid plugin sources')
    return installer.list([...new Set(keys.map(installationKey))])
  })
  trustedHandle('orbit:plugins:inspect', (event, url: unknown, id: unknown, useCli: unknown) =>
    installer.inspect(event.sender, url, id === undefined ? undefined : installationKey(id), captureTrustedRenderer(event), useCli === true),
  )
  trustedHandle('orbit:plugins:reviewInstalled', (event, id: unknown) =>
    installer.reviewInstalled(event.sender, installationKey(id), captureTrustedRenderer(event)))
  trustedHandle('orbit:plugins:cancel', (event) => installer.cancel(event.sender))
  trustedHandle('orbit:plugins:confirm', (event, token: unknown, mode: unknown) => {
    if (typeof token !== 'string' || token.length !== 36) throw new Error('Invalid release confirmation')
    if (mode !== undefined && mode !== 'local' && mode !== 'signed') throw new Error('Invalid plugin approval method')
    return installer.confirm(event.sender, token, captureTrustedRenderer(event), mode)
  })
  trustedHandle('orbit:plugins:revokeTrust', (event, id: unknown) => installer.revokeTrust(installationKey(id), captureTrustedRenderer(event)))
  trustedHandle('orbit:plugins:retryTrust', (event, id: unknown) => installer.retryTrust(installationKey(id), captureTrustedRenderer(event)))
  trustedHandle('orbit:plugins:enabled', (event, id: unknown, enabled: unknown) => {
    if (typeof enabled !== 'boolean') throw new Error('Invalid plugin enabled state')
    return installer.setEnabled(installationKey(id), enabled, captureTrustedRenderer(event))
  })
  trustedHandle('orbit:plugins:rollback', (event, id: unknown) => installer.rollback(installationKey(id), captureTrustedRenderer(event)))
  trustedHandle('orbit:plugins:remove', (event, id: unknown, retain: unknown) => {
    if (retain !== undefined && typeof retain !== 'boolean') throw new Error('Invalid plugin data removal choice')
    return installer.remove(installationKey(id), captureTrustedRenderer(event), retain)
  })
}
