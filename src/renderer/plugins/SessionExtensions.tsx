import { Button, HStack } from '@orbit/design-system'
import { hasPluginAction } from '../../shared/plugins/manifest'
import { pluginKey, type InstalledPlugin, type PluginAccess } from '../../shared/plugins/install'
import type { HomeDestination, HomeReference } from '../../shared/plugins/projects'
import type { OutsideRow } from '../../shared/types'
import type { MenuItem } from '../MenuList'
import { matchesPluginAccess, type References } from './homeReferences'

export type SessionExtensions = NonNullable<ReturnType<typeof createSessionExtensions>>

/** Share the action list and index published labels once for the board. Bind actions only for an open menu. */
export function createSessionExtensions(
  plugins: InstalledPlugin[] | null,
  references: References[],
  onOpen: (plugin: InstalledPlugin, row: OutsideRow) => void,
  openReference: (reference: HomeReference) => void,
) {
  if (!plugins?.length) return
  const actions = plugins.filter(plugin => hasPluginAction(plugin.manifest)).map(plugin => ({
    plugin, key: pluginKey(plugin.source), label: plugin.manifest.contributes['home.sessionActions'][0].label,
  }))
  const byCard = new Map<string, (HomeDestination & PluginAccess)[]>()
  for (const publication of references) {
    if (!plugins.some(plugin => matchesPluginAccess(plugin, publication))) continue
    const { source, approvalRevision } = publication
    for (const item of publication.labels) {
      const labels = byCard.get(item.cardKey) ?? []
      labels.push({ ...item, source, approvalRevision })
      byCard.set(item.cardKey, labels)
    }
  }

  return {
    menuKey: JSON.stringify(actions.map(({ key, label, plugin }) => [key, label, plugin.manifest.version, plugin.approvalRevision])),
    items(row: OutsideRow, disabled: boolean): MenuItem[] {
      return actions.map(({ plugin, key, label }) => ({
        key, label, tooltip: plugin.manifest.name, disabled, onSelect: () => onOpen(plugin, row),
      }))
    },
    labels(row: OutsideRow) {
      const labels = byCard.get(row.cardKey)?.filter(item => !row.tickets?.some(ticket => ticket.id === item.reference?.key))
      if (!labels?.length) return null
      return <HStack gap="gap-xs" wrap>
        {labels.map(({ source, approvalRevision, cardKey, text, reference }, i) =>
          reference ? <Button key={reference.token} hierarchy="ghost" size="xs" title={reference.url}
            onClick={() => openReference({ source, approvalRevision, cardKey, token: reference.token })}>
            {text}{reference.status && ' · ' + reference.status}
          </Button> : <span key={source + i}>{text}</span>
        )}
      </HStack>
    },
  }
}
