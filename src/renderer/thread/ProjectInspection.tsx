import { Button, Text } from '@orbit/design-system'
import { ArrowLeft, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { rowUrl } from '../../shared/board'
import { rowTitle } from '../../shared/outside'
import { PROVIDER_NAME } from '../../shared/providerNames'
import { sessionKey, type SessionRef, type SessionThread } from '../../shared/thread'
import type { OrbitBridge, OutsideRow } from '../../shared/types'
import { useAction } from '../state/useAction'
import { PAGE_SIZE } from './historyPages'
import { ProjectControls } from './ProjectControls'
import { Item } from './ThreadView'
import { threadReader } from './useThreadSnapshot'
import type { PanelProject } from './useSessionProjects'
import styles from './ProjectInspection.module.css'
import transcript from './ThreadView.module.css'

type Props = {
  project: PanelProject
  row: OutsideRow
  back(): void
  open(ref: SessionRef): void
}

// Read an incremental snapshot without opening the conversation, acquiring its
// single-owner file watch, acknowledging output, or requesting folder access.
function usePreview(bridge: OrbitBridge, row: OutsideRow, projectId: string) {
  const [data, setData] = useState<SessionThread | null>()
  const [moved, setMoved] = useState(false)
  const request = useRef<() => void>()
  const refresh = useCallback(() => request.current?.(), [])
  const { kind: type, id, provider } = row
  const url = rowUrl(row)
  useEffect(() => {
    const ref = { type, id }
    const key = sessionKey(ref)
    const read = threadReader(bridge.sessions, ref)
    let live = true
    let reading = false
    let pending = false
    const retire = () => {
      live = false
      setMoved(true)
    }
    const load = async () => {
      pending = true
      if (reading || !live) return
      reading = true
      await Promise.resolve()
      while (live && pending) {
        pending = false
        try {
          const result = await read({ preview: true })
          if (!live) break
          if (sessionKey(result.ref) !== key || result.provider !== provider ||
            (url && result.sessionLink && url !== result.sessionLink)) return retire()
          setData(result)
        } catch {
          if (live) setData(null)
        }
      }
      reading = false
    }
    request.current = load
    const off = bridge.onChange(event => {
      if (!live) return
      if (event.kind === 'thread' && event.key === key) {
        if (event.movedTo && sessionKey(event.movedTo) !== key) return retire()
        void load()
      }
      if (event.kind === 'sessionLinksMoved' && event.previous === url) retire()
      if (event.kind === 'sessionProjects' && event.projectIds.includes(projectId) &&
          event.members?.some(m => m.role === 'removed' && m.url === url)) retire()
      if (type === 'run' && event.kind === 'sessions' && (!event.runIds || event.runIds.includes(id))) void load()
      if (type === 'outside' && event.kind === 'outside' && !event.listOnly &&
        (!event.outsideIds || event.outsideIds.includes(id))) void load()
    })
    void load()
    return () => {
      live = false
      request.current = undefined
      off()
      void bridge.sessions.unwatch?.(ref, 'preview').catch(() => {})
    }
  }, [bridge, type, id, provider, url, projectId])
  return { data, moved, refresh }
}

export function ProjectInspection({ project, row, back, open }: Props) {
  const { board } = project
  const backButton = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => { backButton.current?.focus({ preventScroll: true }) }, [])
  return <section className={styles.inspection} aria-label="Session inspection"
    onKeyDown={event => {
      if (event.key === 'Escape' && !event.defaultPrevented && event.target === backButton.current) back()
    }}>
    <div className={styles.actions}>
      <Button ref={backButton} hierarchy="ghost" size="xs" startIcon={<ArrowLeft />} onClick={back}>Back</Button>
      <Text variant="body-xs" tone="secondary">{project.tab} · {PROVIDER_NAME[row.provider]}</Text>
    </div>
    {board && <Preview key={row.cardKey} board={board} project={project} row={row} open={open} />}
  </section>
}

function Preview({ board, project, row, open }: Omit<Props, 'back'> & { board: NonNullable<PanelProject['board']> }) {
  const current = useSyncExternalStore(board.subscribe, () => board.byCard.get(row.cardKey))
  if (!current || current.id !== row.id || current.kind !== row.kind || current.provider !== row.provider) return <Unavailable />
  return <Snapshot project={project} row={current} open={open} />
}

function Unavailable() {
  return <Text variant="body-sm" role="status">This session changed or is no longer available. Go back to the list.</Text>
}

function Snapshot({ project, row, open }: Omit<Props, 'back'>) {
  const { bridge } = project
  const { data, moved, refresh } = usePreview(bridge, row, project.selected!.id)
  const links = useAction()
  const { run } = links
  const openLink = useCallback((href: string, folder: string | null) => {
    void run(() => bridge.openLink(href, folder))
  }, [bridge, run])
  const [limit, setLimit] = useState(PAGE_SIZE)
  const transcriptRef = useRef<HTMLDivElement>(null)
  const initialized = useRef(false)
  const items = data?.thread?.items
  useLayoutEffect(() => {
    const list = transcriptRef.current
    if (!list || !items?.length || initialized.current) return
    list.scrollTop = list.scrollHeight
    initialized.current = true
  }, [items])
  if (moved) return <Unavailable />
  return <>
    <Text variant="body-emphasis-md" className={styles.title}>{rowTitle(row)}</Text>
    <div className={styles.actions}>
      <Button size="xs" hierarchy="secondary" onClick={() => open({ type: row.kind, id: row.id })}>Open in conversation</Button>
      <Button size="xs" hierarchy="ghost" iconOnly aria-label="Refresh preview" startIcon={<RefreshCw />} onClick={refresh} />
    </div>
    {data === undefined && <Text variant="body-sm" role="status">Loading session…</Text>}
    {data === null && <Text variant="body-sm" role="alert">Couldn’t load this session. Try refreshing the preview.</Text>}
    {data && <>
      <Text variant="body-xs" tone={data.status.tone}>{data.status.text}</Text>
      <div ref={transcriptRef} className={styles.messages} tabIndex={0} data-conversation-preview="">
        {links.error && <Text variant="body-sm" role="alert">{links.error}</Text>}
        {!items?.length && <Text variant="body-sm" tone="secondary">{items ? 'No messages yet.' : 'Transcript unavailable.'}</Text>}
        {items && items.length > limit && <Button hierarchy="ghost" size="xs"
          onClick={() => setLimit(n => n + PAGE_SIZE)}>Earlier messages</Button>}
        <ol className={transcript.items} aria-label="Session preview">
          {items?.slice(-limit).map(item => <Item key={item.id} item={item} provider={data.provider}
            folder={data.workFolder ?? data.folder} onOpenLink={openLink} />)}
        </ol>
      </div>
      <div className={styles.controls}>
        {project.target && rowUrl(row) === project.target.url
          ? <Text variant="body-sm" tone="secondary">Use the controls in the open conversation.</Text>
          : <ProjectControls bridge={bridge} row={row} data={data} refresh={refresh} />}
      </div>
    </>}
  </>
}
