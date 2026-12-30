import { Button, Input, Text } from '@orbit/design-system'
import { useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { HIDDEN_KEY, isHiddenProvider } from '../../shared/agents'
import { rowUrl, sessionCardKey } from '../../shared/board'
import { errorMessage } from '../../shared/errors'
import { FILE_LIST_MAX, type FileListing } from '../../shared/files'
import { parseOrbitUrl } from '../../shared/orbitLinks'
import { rowTitle } from '../../shared/outside'
import { PROVIDER_NAME } from '../../shared/providerNames'
import { sessionKey, type SessionRef } from '../../shared/thread'
import { isCliProvider, type OutsideRow } from '../../shared/types'
import { FILE_ROWS, indexFile, rankFiles } from '../composer/useSlashMenu'
import { useAgents } from '../state/useAgents'
import type { PanelProject } from './useSessionProjects'
import styles from './ProjectFiles.module.css'

const noSubscription = () => () => {}
type Bridge = PanelProject['bridge']
type Browse = { kind: 'loading' } | { kind: 'failed'; message: string } | { kind: 'listed'; badge?: string; listing: FileListing & { folder: string } }

function ListedFiles({ listing }: { listing: FileListing }) {
  const [filter, setFilter] = useState('')
  const query = filter.trim()
  const filtering = !!query
  const index = useMemo(() => filtering ? listing.files.map(indexFile) : listing.files, [listing.files, filtering])
  const paths = useMemo(() => rankFiles(query, index), [query, index])
  return <>
    {!!listing.roots?.length && <div className={styles.files}>
      <Text as="h4" variant="body-emphasis-sm">Extra folders</Text>
      <ul className={styles.paths} aria-label="Extra folders">
        {listing.roots.map(root => <li key={root}>
          <Text variant="body-xs">{root}</Text>
          {listing.gone?.includes(root) && <Text variant="body-xs" tone="secondary">Folder is missing.</Text>}
          {listing.unreadable?.includes(root) && <Text variant="body-xs" tone="secondary">Folder could not be read.</Text>}
        </li>)}
      </ul>
    </div>}
    {listing.files.length > 0 && <Input type="search" aria-label="Filter files" placeholder="Filter files"
      value={filter} onChange={event => setFilter(event.target.value)} />}
    {paths.length > 0 && <ul className={styles.paths} aria-label="Listed file paths">
      {paths.map(path => <li key={path}><Text variant="body-xs">{path}</Text></li>)}
    </ul>}
    {!paths.length && <Text variant="body-sm" tone="secondary" role="status">
      {query ? 'No matching file paths.' : 'No file paths listed.'}
    </Text>}
    {paths.length === FILE_ROWS && listing.files.length > FILE_ROWS &&
      <Text variant="body-xs" tone="secondary">Showing up to {FILE_ROWS} results. Use the filter to narrow the list.</Text>}
    {listing.truncated && <Text variant="body-xs" tone="secondary">
      File listing limited to {FILE_LIST_MAX.toLocaleString('en-US')} paths.
    </Text>}
  </>
}

function FileBrowser({ bridge, row, session, project, member }: {
  bridge: Bridge; row: OutsideRow; session: SessionRef; project: string; member: string
}) {
  const [browse, setBrowse] = useState<Browse>()
  const request = useRef<object | null>(null)
  const resultsId = useId()
  const start = isCliProvider(row.provider) && row.folder
  const badge = row.worktree?.path
  useLayoutEffect(() => {
    if (browse?.kind !== 'listed' || browse.badge === badge) return
    // A badge may arrive after Browse has already found the same checkout.
    setBrowse(browse.listing.folder === badge ? { ...browse, badge } : undefined)
  }, [badge, browse])
  const cancel = () => {
    if (!request.current) return
    request.current = null
    void bridge.links?.cancelProjectFiles?.().catch(() => {})
  }
  useLayoutEffect(() => cancel, [bridge])

  async function list() {
    const token = request.current = {}
    setBrowse({ kind: 'loading' })
    try {
      if (!bridge.links?.projectFiles) throw new Error('File browsing unavailable.')
      const listing = await bridge.links.projectFiles(project, member, session)
      if (token === request.current) setBrowse({ kind: 'listed', listing, badge })
    } catch (error) {
      if (token === request.current) {
        setBrowse({ kind: 'failed', message: errorMessage(error, 'Folder access could not be verified.') })
      }
    } finally {
      if (token === request.current) request.current = null
    }
  }

  return <>
    <Text variant="body-sm">{rowTitle(row)} · {PROVIDER_NAME[row.provider]}</Text>
    <Text variant="body-xs" tone="secondary">{browse?.kind === 'listed'
      ? <>Working folder · {browse.listing.folder}</>
      : start ? <>Starting folder · {start}</> : 'Working folder unavailable.'}</Text>
    {start && <>
      <Button className={styles.action} size="xs" hierarchy="secondary" aria-expanded={!!browse} aria-controls={resultsId}
        onClick={() => {
          if (!browse) void list()
          else {
            cancel()
            setBrowse(undefined)
          }
        }}>{browse ? 'Hide files' : 'Browse files'}</Button>
      <div id={resultsId} className={styles.results} hidden={!browse}>
        {browse?.kind === 'loading' && <Text variant="body-sm" tone="secondary" role="status">Listing files…</Text>}
        {browse?.kind === 'failed' && <>
          <Text variant="body-sm" tone="system-destructive" role="alert">Couldn’t list session files. {browse.message}</Text>
          <Button className={styles.action} size="xs" hierarchy="ghost" onClick={() => void list()}>Try again</Button>
        </>}
        {browse?.kind === 'listed' && <ListedFiles listing={browse.listing} />}
      </div>
    </>}
  </>
}

function MemberFiles({ bridge, board, member, projectId, current }: Pick<PanelProject, 'bridge' | 'board'> & {
  member: string; projectId: string; current?: string
}) {
  const link = parseOrbitUrl(member)
  const cardKey = link && sessionCardKey(link.provider, link.ref)
  const row = useSyncExternalStore(board?.subscribe ?? noSubscription, () => cardKey ? board?.byCard.get(cardKey) : undefined)
  const session: SessionRef | undefined = row && { type: row.kind, id: row.id }
  const ownerKey = session && sessionKey(session)
  const { hidden, storedHidden } = useAgents()
  const [access, setAccess] = useState({ member: true, revision: 0, movedFrom: '' })
  useLayoutEffect(() => bridge.onChange(event => {
    if (event.kind === 'settings' && event.key === HIDDEN_KEY) {
      setAccess(old => ({ ...old, revision: old.revision + 1 }))
    }
    if (event.kind === 'sessionLinksMoved' && event.previous === member) {
      setAccess(old => ({ ...old, member: false }))
    }
    if (event.kind === 'sessionProjects' && event.projectIds.includes(projectId)) {
      const change = event.members?.find(item => item.url === member)
      if (change) setAccess(old => ({ ...old, member: change.role === 'member', revision: old.revision + 1 }))
    }
    if (event.kind === 'thread' && event.key === ownerKey && event.movedTo && sessionKey(event.movedTo) !== ownerKey) {
      setAccess(old => ({ ...old, movedFrom: event.key }))
    }
  }), [bridge, member, projectId, ownerKey])

  // A project can stay selected while another session is open in the conversation.
  // The saved membership still owns the file list, and navigation retires the prior listing.
  if (!access.member || !session || access.movedFrom === ownerKey || !link || !row ||
      rowUrl(row) !== member || row.provider !== link.provider ||
      isHiddenProvider(hidden, row.provider) || isHiddenProvider(storedHidden, row.provider)) {
    return <Text variant="body-sm" tone="secondary" role="status">Project session files unavailable.</Text>
  }
  return <FileBrowser key={JSON.stringify([ownerKey, current, row.folder, row.extraFolders, access.revision])}
    bridge={bridge} row={row} session={session} member={member} project={'orbit://project/' + projectId} />
}

export function ProjectFiles({ project, parent }: { project: PanelProject; parent?: boolean }) {
  const { active, tab, inspecting, selected, bridge, board, target } = project
  if (!active || tab !== 'Context' || inspecting || !selected?.native) return null
  const title = parent ? 'Parent session' : 'Session files'
  return <section className={styles.files} aria-label={title}>
    <Text as="h3" variant="body-emphasis-sm">{title}</Text>
    <MemberFiles key={JSON.stringify([selected.native.url, selected.id, selected.url])} bridge={bridge} board={board}
      member={selected.url} projectId={selected.id} current={target?.url} />
  </section>
}
