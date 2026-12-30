import { Button, Text } from '@orbit/design-system'
import { ArrowUpRight, RefreshCw } from 'lucide-react'
import { useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import { HIDDEN_KEY } from '../../shared/agents'
import { PUBLIC_EVENTS } from '../../shared/automation'
import type { WorkNeighbor } from '../../shared/linkedWork'
import type { ManagedAttempt } from '../../shared/managedRuns'
import { orbitUrl, parseOrbitTarget, parseOrbitUrl } from '../../shared/orbitLinks'
import { describePending } from '../../shared/pendingPrompt'
import type { Revision } from '../../shared/portableAgents'
import type { SessionRef, SessionThread } from '../../shared/thread'
import { visible } from '../../shared/visibleText'
import { OUTCOME } from '../agents/ManagedRunHistory'
import { managedDate } from '../agents/ManagedScheduleFields'
import { SessionNames, sessionLinkLabel } from '../sessionNames'
import type { PanelProject } from './useSessionProjects'
import styles from './ProjectRuns.module.css'

type Attempt = ManagedAttempt & { runId: string; sessionLink: string }
type Agent = Revision & { name: string; attempts: Attempt[] }
type Evidence = { agents: Agent[]; more: boolean; incomplete: boolean }
type Bridge = PanelProject['bridge']
type ReadResult<T> = { data: T } | { failed: true }
const PAGE_SIZE = 20

function sessionAddress(url: string): string | null {
  const link = parseOrbitUrl(url)
  return link && orbitUrl({ kind: 'session', ...link })
}

function managedLinks(neighbors: WorkNeighbor[]) {
  return neighbors.filter(link => 'label' in link && link.label === 'Managed by' &&
    parseOrbitTarget(link.url)?.kind === 'agent')
}

async function readEvidence(bridge: Bridge, member: string, projectId: string, offset: number, live: () => boolean): Promise<Evidence> {
  const { links, portable } = bridge
  if (!links?.projects || !portable) throw new Error('Managed attempt history unavailable')
  const page = await links.projects(member, projectId, offset)
  const agents: Agent[] = []
  let incomplete = false
  if (!live()) return { agents, more: false, incomplete }
  const sessions = [...new Set([...(offset === 0 ? [member] : []), ...page.urls].map(sessionAddress))]
    .filter((url): url is string => url !== null)
  const relations = await Promise.allSettled(sessions.map(async session => ({ session, neighbors: await links.list(session) })))
  if (!live()) return { agents, more: false, incomplete }
  const agentUrls = new Map<string, Set<string>>()
  for (const result of relations) {
    if (result.status === 'rejected') {
      incomplete = true
      continue
    }
    for (const { url } of managedLinks(result.value.neighbors)) {
      let confirmed = agentUrls.get(url)
      if (!confirmed) {
        confirmed = new Set()
        agentUrls.set(url, confirmed)
      }
      confirmed.add(result.value.session)
    }
  }
  const keys = await Promise.allSettled([...agentUrls].map(async ([url, confirmed]) => ({
    id: await links.key(url), confirmed,
  })))
  if (!live()) return { agents, more: false, incomplete }
  const byAgent = new Map<string, Set<string>>()
  for (const key of keys) {
    if (key.status !== 'fulfilled' || !key.value.id) {
      incomplete = true
      continue
    }
    const { id, confirmed } = key.value
    const combined = byAgent.get(id)
    if (combined) for (const url of confirmed) combined.add(url)
    else byAgent.set(id, confirmed)
  }
  if (byAgent.size) {
    const { drafts, portfolio } = await portable.list([...byAgent.keys()], 'status')
    const byId = new Map(drafts.map(draft => [draft.id, draft]))
    for (const [id, addresses] of byAgent) {
      const draft = byId.get(id)
      const history = portfolio?.[id]?.history
      if (!draft || !history) {
        incomplete = true
        continue
      }
      const attempts = new Map<string, Attempt | null>()
      for (const attempt of history) {
        const sessionLink = attempt.sessionLink && sessionAddress(attempt.sessionLink)
        if (!attempt.runId || !sessionLink || !addresses.has(sessionLink) || attempt.notDispatched) continue
        const previous = attempts.get(attempt.id)
        if (previous === null) continue
        if (previous && (previous.outcome !== attempt.outcome || previous.runId !== attempt.runId ||
          previous.sessionLink !== sessionLink || previous.at !== attempt.at || previous.trigger !== attempt.trigger)) {
          incomplete = true
          attempts.set(attempt.id, null)
        } else if (!previous) {
          attempts.set(attempt.id, { ...attempt, sessionLink, runId: attempt.runId })
        }
      }
      agents.push({ id, revision: draft.revision, name: draft.definition.name,
        attempts: [...attempts.values()].filter((attempt): attempt is Attempt => attempt !== null)
          .sort((a, b) => b.at - a.at) })
    }
  }
  return { agents, incomplete, more: page.more && page.urls.length > 0 }
}

function useRead<T>(read: (live: () => boolean) => Promise<T>) {
  const [result, setResult] = useState<{ read: typeof read; value: ReadResult<T> }>()
  useEffect(() => {
    let live = true
    queueMicrotask(() => {
      if (live) void read(() => live).then(
        data => { if (live) setResult({ read, value: { data } }) },
        () => { if (live) setResult({ read, value: { failed: true } }) },
      )
    })
    return () => { live = false }
  }, [read])
  return result?.read === read ? result.value : undefined
}

function Note({ children, status }: { children: ReactNode; status?: boolean }) {
  return <Text variant="body-sm" tone="secondary" role={status ? 'status' : undefined}>{children}</Text>
}

function requestsOf(session: SessionThread) {
  const requests = new Map<string, { label: string; prompts: string[] }>()
  const add = (id: string, label: string, prompts: string[]) => {
    if (!requests.has(id)) requests.set(id, { label, prompts })
  }
  for (const request of session.pending) {
    if (request.state !== 'open' || request.runId !== session.ref.id) continue
    const view = describePending(request)
    if (view.kind === 'approval') add('pending:' + request.id, 'Approval', [view.title, view.reason ?? ''])
    else add('pending:' + request.id, 'Question', view.questions.map(q =>
      visible(q.text) + (q.options.length ? ' · ' + q.options.map(o => visible(o.label)).join(' / ') : '')))
  }
  for (const blocker of session.blockers ?? [])
    add('blocker:' + blocker.id, 'Blocker', [visible(blocker.blocker), visible(blocker.action)])
  for (const approval of session.approvals)
    add('approval:' + approval.id, 'Approval', [visible(approval.tool), visible(approval.reason ?? '')])
  const ask = session.thread?.ask
  if (ask) add('ask:' + ask.id, 'Follow-up', [visible(ask.text), ask.actions.map(visible).join(' / ')])
  return requests
}

function SessionRequests({ bridge, attempt }: { bridge: Bridge; attempt: Attempt }) {
  const { runId, sessionLink } = attempt
  const read = useCallback(async () => {
    const session = await bridge.sessions.thread({ type: 'run', id: runId }, { preview: true })
    if (session.ref.type !== 'run' || session.ref.id !== runId || session.sessionLink !== sessionLink)
      throw new Error('Session link changed')
    return { requests: requestsOf(session), needsYou: session.statusKind === 'needs_you' }
  }, [bridge, runId, sessionLink])
  const result = useRead(read)
  if (!result) return <Note status>Checking session requests…</Note>
  if ('failed' in result) return <Note status>Session requests could not be verified.</Note>
  return <ul className={styles.requests} aria-label="Needs You in this session">
    {!result.data.requests.size && <li><Note>{result.data.needsYou
      ? 'This session needs you. The exact request could not be verified.' : 'No open requests found.'}</Note></li>}
    {[...result.data.requests].map(([key, { label, prompts }]) => <li key={key}>
      <Text as="span" variant="body-emphasis-sm">{label}</Text>
      {prompts.filter(Boolean).map((prompt, i) => <Note key={i}>{prompt}</Note>)}
    </li>)}
    <li><Note>Open requests are shown for the session. Recorded answers and customer trial outcomes are unavailable here.</Note></li>
  </ul>
}

function Dependencies({ agent, agents, bridge }: { agent: Agent; agents: Agent[]; bridge: Bridge }) {
  const read = bridge.portable?.managed?.eventTriggers
  const { id, revision } = agent
  const load = useCallback(async () => read?.({ id, revision }), [read, id, revision])
  const result = useRead(load)
  if (!result) return <Note status>Checking saved dependencies…</Note>
  if ('failed' in result || !result.data) return <Note status>Saved dependencies could not be verified.</Note>
  const names = new Map(agents.map(linked => [linked.id, linked.name]))
  const ids = new Set(result.data.sources.filter(source => source.enabled).map(source => source.id))
  const additional = result.data.additional?.filter(intent => intent.action === 'agent.run') ?? []
  for (const { reports, source, topic } of additional) {
    if (reports) for (const report of reports.sources) ids.add(report)
    else if (PUBLIC_EVENTS[topic].sourceKind === 'agent') ids.add(source)
  }
  const linked = [...ids].flatMap(source => names.get(source) ?? [])
  return <>
    <Note>{linked.length ? linked.join(' · ') : 'No linked agent dependencies found.'}</Note>
    {(linked.length < ids.size || additional.some(intent => PUBLIC_EVENTS[intent.topic].sourceKind !== 'agent')) &&
      <Note>Other saved triggers have sources outside the verified links on this page.</Note>}
    <Note>Saved dependencies reflect current settings. The triggering delivery for an individual attempt is unavailable.</Note>
  </>
}

function RunList({ evidence, bridge, onSession }: { evidence: Evidence; bridge: Bridge; onSession(ref: SessionRef): void }) {
  const [request, setRequest] = useState<Attempt>()
  const [dependency, setDependency] = useState<string>()
  const { agents, incomplete } = evidence
  const nameOf = useContext(SessionNames)
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  return <>
    {incomplete && <Note status>Some links or attempt records could not be verified.</Note>}
    {agents.length === 0 && <Note>No managed agents found in the confirmed session links on this page.</Note>}
    {agents.map(agent => <section className={styles.agent} key={agent.id} aria-label={agent.name}>
      <Text as="h4" variant="body-emphasis-sm">{agent.name}</Text>
      {agent.attempts.length === 0 && <Note>No retained attempts have a confirmed project session link.</Note>}
      {agent.attempts.length > 0 && <ul className={styles.attempts}>
        {agent.attempts.map((attempt, i) => {
          const link = parseOrbitUrl(attempt.sessionLink)!
          const sessionName = sessionLinkLabel(link, nameOf(link))
          const date = managedDate(attempt.at, timeZone)
          return <li key={attempt.id}>
            <Text variant="body-sm" as="div">{i === 0 && 'Latest recorded · '}{OUTCOME[attempt.outcome]}</Text>
            <Text variant="body-xs" as="div" tone="secondary">
              {attempt.trigger === 'event' ? 'Agent trigger' : attempt.trigger === 'manual' ? 'Manual' : 'Scheduled'}
              {' · '}<time dateTime={new Date(attempt.at).toISOString()}>{date}</time>
            </Text>
            <Text variant="body-xs" as="div" tone="secondary">{sessionName}</Text>
            <div className={styles.actions}>
              <Button size="xs" hierarchy="ghost" endIcon={<ArrowUpRight />}
                aria-label={'Open session for ' + agent.name + ' · ' + OUTCOME[attempt.outcome] + ' · ' + date}
                onClick={() => onSession({ type: 'run', id: attempt.runId })}>Open session</Button>
              <Button size="xs" hierarchy="ghost" aria-expanded={request === attempt}
                onClick={() => setRequest(request === attempt ? undefined : attempt)}>Needs You</Button>
            </div>
            {request === attempt && <SessionRequests key={attempt.id} bridge={bridge} attempt={attempt} />}
          </li>
        })}
      </ul>}
      {bridge.portable?.managed?.eventTriggers && <>
        <Button size="xs" hierarchy="ghost" aria-expanded={dependency === agent.id}
          onClick={() => setDependency(dependency === agent.id ? undefined : agent.id)}>Saved dependencies</Button>
        {dependency === agent.id && <Dependencies key={agent.id} agent={agent} agents={agents} bridge={bridge} />}
      </>}
    </section>)}
  </>
}

function RunPage({ bridge, member, projectId, onSession }: {
  bridge: Bridge; member: string; projectId: string; onSession(ref: SessionRef): void
}) {
  const [offset, setOffset] = useState(0)
  const [refresh, setRefresh] = useState(0)
  // Hide invalid evidence immediately. Reading all the links again waits for an explicit refresh.
  const [stale, setStale] = useState(false)
  useEffect(() => bridge.onChange(event => {
    if ((event.kind === 'sessionProjects' && event.members && event.projectIds.includes(projectId)) ||
        (event.kind === 'sessionLinksMoved' && event.neighbors.includes('orbit://project/' + projectId)) ||
        (event.kind === 'settings' && event.key === HIDDEN_KEY)) setStale(true)
  }), [bridge, projectId])
  return <section className={styles.runs} aria-label="Managed workflow activity">
    <header className={styles.header}>
      <Text as="h3" variant="body-emphasis-sm">Managed workflow activity</Text>
      <Button size="xs" hierarchy="ghost" iconOnly startIcon={<RefreshCw />} aria-label="Refresh managed workflow activity"
        onClick={() => { setStale(false); setRefresh(last => last + 1) }} />
    </header>
    <Note>Attempt history records delivery and parent-turn completion. Workflow stage, verified deliverables and human outcomes require separate evidence.</Note>
    {stale ? <Note status>Project sessions changed. Refresh to see current activity.</Note>
      : <EvidencePage key={offset + ':' + refresh} bridge={bridge} member={member} projectId={projectId}
        offset={offset} setOffset={setOffset} onSession={onSession} />}
  </section>
}

function EvidencePage({ bridge, member, projectId, offset, setOffset, onSession }: {
  bridge: Bridge; member: string; projectId: string; offset: number; setOffset(offset: number): void;
  onSession(ref: SessionRef): void
}) {
  const load = useCallback((live: () => boolean) => readEvidence(bridge, member, projectId, offset, live), [bridge, member, projectId, offset])
  const result = useRead(load)
  if (!result) return <Note status>Loading managed attempts…</Note>
  const evidence = 'data' in result ? result.data : undefined
  return <>
    {evidence ? <RunList evidence={evidence} bridge={bridge} onSession={onSession} />
      : <Note status>Managed attempt evidence could not be loaded.</Note>}
    {(offset > 0 || evidence?.more) && <div className={styles.actions}>
      {offset > 0 && <Button size="xs" hierarchy="ghost" onClick={() => setOffset(offset - PAGE_SIZE)}>Previous sessions</Button>}
      {evidence?.more && <Button size="xs" hierarchy="ghost" onClick={() => setOffset(offset + PAGE_SIZE)}>More sessions</Button>}
    </div>}
  </>
}

export function ProjectRuns({ project, onSession }: { project: PanelProject; onSession(ref: SessionRef): void }) {
  const { active, tab, selected, bridge } = project
  if (!active || tab !== 'Context' || !selected?.native) return null
  if (!bridge.links?.projects || !bridge.portable) return <section className={styles.runs} aria-label="Managed workflow activity">
    <Text as="h3" variant="body-emphasis-sm">Managed workflow activity</Text>
    <Note>Managed attempt evidence is unavailable in this window.</Note>
  </section>
  return <RunPage key={selected.id + ':' + selected.url} bridge={bridge} member={selected.url} projectId={selected.id} onSession={onSession} />
}
