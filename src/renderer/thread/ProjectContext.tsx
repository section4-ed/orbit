import { Button, Text } from '@orbit/design-system'
import { memo, useEffect, useState, type ReactNode } from 'react'
import { rowUrl } from '../../shared/board'
import { compilePlan } from '../../shared/agentPlan'
import type { LinkedWork, NativeProject, WorkNeighbor } from '../../shared/linkedWork'
import { hasManagedSchedule, scheduleLabel } from '../../shared/managedRuns'
import { desktopTarget, orbitUrl } from '../../shared/orbitLinks'
import { rowTitle, type SessionFamily } from '../../shared/outside'
import { PROVIDER_NAME } from '../../shared/providerNames'
import type { OrbitBridge } from '../../shared/types'
import { LINKS_CHANGED, type LinkUpdate } from '../links/changeLink'
import { requestOpenLink } from '../links/LinkActions'
import { sameData } from '../state/shareRows'
import type { PanelProject } from './useSessionProjects'
import { ProjectFiles } from './ProjectFiles'
import styles from './ProjectContext.module.css'

const owners = { site: 'Sites', task: 'Tasks', project: 'Projects', agent: 'Agents', reminder: 'Reminders', shift: 'Shifts' } as const
type Owner = typeof owners[keyof typeof owners]

type Source = LinkedWork & {
  owner: Owner
  title: string
  instructions?: string
  updatedAt?: string
  schedule?: string
}
type Reference = { link: LinkedWork; owner: Owner; key?: string; source?: Source }
const provenance = { manual: 'Added by a person', agent: 'Added by a session' } as const

function references(neighbors: WorkNeighbor[]): Reference[] {
  return neighbors.flatMap(link => {
    if (!('source' in link)) return []
    const target = desktopTarget(link.url)
    if (!target || orbitUrl(target) !== link.url || !Object.hasOwn(owners, target.kind)) return []
    return [{ link, owner: owners[target.kind as keyof typeof owners] }]
  })
}

// A saved edge alone is insufficient. Resolve its exact endpoint through its owner.
async function resolve(bridge: OrbitBridge, ref: Reference): Promise<Source | undefined> {
  const api = bridge.links!
  const { link, owner } = ref
  const source = { ...link, owner }
  if (owner === 'Projects') {
    const project = await api.project?.(link.url)
    return project?.url === link.url ? { ...source, title: project.name } : undefined
  }
  const key = ref.key ?? await api.key(link.url)
  if (!key) return
  ref.key = key
  if (owner === 'Sites') {
    const site = await api.site?.(key)
    return site?.key === key ? { ...source, title: site.title } : undefined
  }
  if (owner === 'Tasks') {
    const title = await api.task(key)
    return title ? { ...source, title } : undefined
  }
  if (owner === 'Reminders') {
    const reminder = (await api.reminders([key])).find(row => row.id === key)
    return reminder && { ...source, title: reminder.message, schedule: new Date(reminder.dueAt).toLocaleString() }
  }
  if (owner === 'Shifts') {
    const shift = await bridge.shifts.run(key)
    return shift?.id === key ? { ...source, title: shift.name } : undefined
  }
  const snapshot = await bridge.portable?.list([key], 'status')
  const draft = snapshot?.drafts.find(row => row.id === key)
  if (!draft) return
  const timing = snapshot?.localSchedules?.[key]
  const definition = draft.definition
  const instructions = definition.schemaVersion === 1 ? definition.instructions : compilePlan(definition)
  return { ...source, title: definition.name, instructions, updatedAt: draft.updatedAt,
    schedule: timing === null ? 'Schedule paused'
      : timing && hasManagedSchedule(timing) ? scheduleLabel(timing) : undefined }
}

function useSources(bridge: OrbitBridge, address: string, projectId: string, member: string) {
  const [sources, setSources] = useState<Source[] | null>()
  useEffect(() => {
    const api = bridge.links
    if (!api?.list) return
    let live = true
    let listing = 0
    let accessLost = false
    const rows = new Map<string, Reference>()
    const publish = () => {
      const next = [...rows.values()].flatMap(row => row.source ? [row.source] : [])
      setSources(old => old?.length === next.length && old.every((row, i) => row === next[i]) ? old : next)
    }
    const check = async (affected: Reference[]) => {
      // A newer read or a removed edge invalidates this result, including during account changes.
      const checked = await Promise.all(affected.map(async row => {
        const pending = { ...row }
        rows.set(row.link.url, pending)
        const source = await resolve(bridge, pending).catch(() => undefined)
        return { pending, source: sameData(row.source, source) ? row.source : source }
      }))
      if (!live) return
      let applied = false
      for (const { pending, source } of checked) {
        if (rows.get(pending.link.url) !== pending) continue
        pending.source = source
        applied = true
      }
      if (applied) publish()
    }
    const refresh = (affected?: Set<string>) => {
      if (document.hidden || accessLost) return
      const version = ++listing
      if (affected) {
        for (const url of affected) rows.delete(url)
        publish()
      }
      void (api.projectSources ?? api.list)(address).then(neighbors => {
        if (!live || document.hidden || listing !== version) return
        const next = references(neighbors)
        const kept = new Set(next.map(row => row.link.url))
        for (const url of rows.keys()) if (!kept.has(url)) rows.delete(url)
        const changed = next.filter(row => rows.get(row.link.url)?.link.source !== row.link.source)
        if (changed.length) void check(changed)
        else publish()
      }, () => {
        if (!live || listing !== version) return
        rows.clear()
        setSources(null)
      })
    }
    const linkChanged = (event: Event) => {
      const detail = (event as CustomEvent<LinkUpdate>).detail
      if (Array.isArray(detail) && detail.includes(address)) {
        const affected = new Set(detail.filter(url => url !== address && !url.startsWith('orbit://session/')))
        if (affected.size) refresh(affected)
      } else if (!Array.isArray(detail) && detail?.from === address) {
        refresh(new Set([detail.added.url]))
      }
    }
    const off = bridge.onChange(event => {
      if (document.hidden) return
      if (event.kind === 'sessionProjects' && event.projectIds.includes(projectId)) {
        const membership = event.members?.find(change => change.url === member)
        if (membership?.role === 'removed') {
          accessLost = true
          ++listing
          rows.clear()
          setSources(null)
          return
        }
        if (accessLost && membership?.role === 'member') {
          accessLost = false
          refresh()
        }
      }
      if (event.kind !== 'sites' && event.kind !== 'todos' && event.kind !== 'reminders' && event.kind !== 'portable') return
      const agentId = event.kind === 'portable' ? event.archivedId ?? event.savedId ?? event.configuredId : undefined
      const affected = [...rows.values()].filter(row => {
        switch (event.kind) {
          case 'sites': return row.owner === 'Sites'
          case 'todos': return row.owner === 'Tasks'
          case 'reminders': return row.owner === 'Reminders' && (!row.key || event.ids.includes(row.key))
          case 'portable': return row.owner === 'Agents' && (!agentId || !row.key || agentId === row.key)
          default: return false
        }
      })
      if (!affected.length) return
      if ((event.kind === 'sites' && event.accountChanged) || (event.kind === 'portable' && event.archivedId)) {
        for (const row of affected) row.source = undefined
        publish()
      }
      void check(affected)
    })
    queueMicrotask(() => { if (live && !listing) refresh() })
    window.addEventListener(LINKS_CHANGED, linkChanged)
    return () => {
      live = false
      off()
      window.removeEventListener(LINKS_CHANGED, linkChanged)
    }
  }, [address, bridge, member, projectId])
  return sources
}

const SourceRow = memo(function SourceRow({ source }: { source: Source }) {
  const updated = source.updatedAt && new Date(source.updatedAt)
  return (
    <li className={styles.row}>
      <Button size="xs" hierarchy="ghost" onClick={() => requestOpenLink(source.url)}>{source.title}</Button>
      <Text variant="body-xs" tone="secondary">
        Available in Orbit
        {updated && Number.isFinite(updated.getTime()) && <> · Updated <time dateTime={source.updatedAt}>{updated.toLocaleString()}</time></>}
      </Text>
      {source.schedule && <Text variant="body-sm">{source.schedule}</Text>}
      {source.instructions && <details>
        <summary>Saved instructions</summary>
        <Text className={styles.instructions} variant="body-sm">{source.instructions}</Text>
      </details>}
    </li>
  )
})

function SharedSources({ bridge, native, member }: {
  bridge: OrbitBridge; native: NativeProject; member: string
}) {
  const sources = useSources(bridge, native.url, native.id, member)
  return (
    <section aria-label="Shared project sources" className={styles.section}>
      <Text as="h3" variant="body-emphasis-sm">Shared project sources</Text>
      {native.linearUrl && sources !== null && <Text variant="body-sm">Tracker project linked · Account access unverified</Text>}
      {bridge.links?.list && sources === undefined && <Text role="status" variant="body-sm" tone="secondary">Loading linked sources…</Text>}
      {(!bridge.links?.list || sources === null) && <Text variant="body-sm" tone="secondary">Linked sources unavailable.</Text>}
      {sources?.length === 0 && <Text variant="body-sm" tone="secondary">No accessible sources linked to this project.</Text>}
      {sources && Object.entries(provenance).map(([kind, label]) => {
        const group = sources.filter(source => source.source === kind)
        return group.length > 0 && <section key={kind} aria-label={label} className={styles.section}>
          <Text as="h4" variant="body-xs" tone="secondary">{label}</Text>
          {Object.values(owners).map(owner => {
            const owned = group.filter(source => source.owner === owner)
            return owned.length > 0 && <section key={owner} aria-label={owner}>
              <Text as="h5" variant="body-xs" tone="secondary">{owner}</Text>
              <ul className={styles.rows}>{owned.map(source => <SourceRow key={source.url} source={source} />)}</ul>
            </section>
          })}
        </section>
      })}
      {sources && !sources.some(source => source.schedule) && <Text variant="body-sm" tone="secondary">No linked schedules available.</Text>}
      <Text variant="body-xs" tone="secondary">Project file access and delivery to sessions are unverified.</Text>
    </section>
  )
}

export function ProjectContext({ project, top, outputs }: {
  project: PanelProject; top: Pick<SessionFamily, 'row' | 'ownPlacement'>; outputs: ReactNode
}) {
  const { row } = top
  const selected = project.selected
  const native = selected?.native
  const parentOwnsFiles = !!native && !!project.board && selected?.url === rowUrl(row)
  return (
    <div className={styles.context}>
      {!parentOwnsFiles && <section aria-label="Parent session" className={styles.section}>
        <Text as="h3" variant="body-emphasis-sm">Parent session</Text>
        <Text variant="body-sm">{rowTitle(row)} · {PROVIDER_NAME[row.provider]}</Text>
        {row.folder && <Text variant="body-xs" tone="secondary">{row.folder}</Text>}
      </section>}
      <ProjectFiles project={project} parent={parentOwnsFiles} />
      <section aria-label="Session family outputs" className={styles.section}>
        {outputs ?? <Text variant="body-sm" tone="secondary">No sites or artifacts to show for this session family.</Text>}
      </section>
      {native && project.active && project.tab === 'Context' && <SharedSources
        key={native.url + '|' + selected.url} bridge={project.bridge} native={native} member={selected.url} />}
    </div>
  )
}
