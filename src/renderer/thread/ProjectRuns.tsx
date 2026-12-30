import { Button, Text } from '@orbit/design-system'
import { ArrowUpRight, RefreshCw } from 'lucide-react'
import { useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import { HIDDEN_KEY } from '../../shared/agents'
import { PUBLIC_EVENTS } from '../../shared/automation'
import type { ProjectActivityPage, ProjectRequests } from '../../shared/linkedWork'
import type { ManagedAttempt } from '../../shared/managedRuns'
import { parseOrbitUrl } from '../../shared/orbitLinks'
import { describePending } from '../../shared/pendingPrompt'
import type { Revision } from '../../shared/portableAgents'
import type { SessionRef } from '../../shared/thread'
import { visible } from '../../shared/visibleText'
import { OUTCOME } from '../agents/ManagedRunHistory'
import { managedDate } from '../agents/ManagedScheduleFields'
import { SessionNames, sessionLinkLabel } from '../sessionNames'
import type { PanelProject } from './useSessionProjects'
import styles from './ProjectRuns.module.css'

type Attempt = ManagedAttempt & { runId: string; sessionLink: string; reports?: string[] }
type Agent = Revision & { name: string; attempts: Attempt[] }
type Evidence = { agents: Agent[]; next: number | null; incomplete: boolean; project: string }
type Bridge = PanelProject['bridge']
type ReadResult<T> = { data: T } | { failed: true }

async function readEvidence(bridge: Bridge, member: string, projectId: string, offset: number, live: () => boolean): Promise<Evidence> {
  const { links, portable } = bridge
  if (!links?.projectActivity || !portable) throw new Error('Managed attempt history unavailable')
  const page = await links.projectActivity(member, projectId, offset)
  const agents: Agent[] = []
  const project = 'orbit://project/' + projectId
  let incomplete = false
  if (!live()) return { agents, project, next: null, incomplete }
  const byAgent = new Map<string, Set<string>>()
  for (const { agent, session } of page.owners) {
    if (!byAgent.has(agent)) byAgent.set(agent, new Set())
    byAgent.get(agent)!.add(session)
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
        const { sessionLink } = attempt
        if (!attempt.runId || !sessionLink || !parseOrbitUrl(sessionLink) || !addresses.has(sessionLink) || attempt.notDispatched) continue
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
  attachReports(agents, page.deliveries)
  return { agents, project, incomplete, next: page.next }
}

// A shared conversation can contain many runs. Attribute a report only to the exact receiving attempt.
function attachReports(agents: Agent[], deliveries: ProjectActivityPage['deliveries']) {
  const index = new Map(agents.map(agent => [agent.id, agent]))
  for (const { source, receiver, report, attempt } of deliveries) {
    const sender = index.get(source)
    const output = sender?.attempts.find(a => a.id === report && a.outcome === 'completed')
    const recipient = index.get(receiver)?.attempts.find(a => a.id === attempt && a.trigger === 'event')
    if (sender && output && recipient) {
      const labels = recipient.reports ??= []
      labels.push(sender.name + ' · ' + new Date(output.at).toLocaleString())
    }
  }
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

function requestsOf(session: ProjectRequests) {
  const requests = new Map<string, { label: string; prompts: string[] }>()
  const add = (id: string, label: string, prompts: string[]) => {
    if (!requests.has(id)) requests.set(id, { label, prompts })
  }
  for (const request of session.pending) {
    if (request.state !== 'open' || request.runId !== session.runId) continue
    const view = describePending(request)
    if (view.kind === 'approval') add('pending:' + request.id, 'Approval', [view.title, view.reason ?? ''])
    else add('pending:' + request.id, 'Question', view.questions.map(q =>
      visible(q.text) + (q.options.length ? ' · ' + q.options.map(o => visible(o.label)).join(' / ') : '')))
  }
  for (const blocker of session.blockers ?? [])
    add('blocker:' + blocker.id, 'Blocker', [visible(blocker.blocker), visible(blocker.action)])
  for (const approval of session.approvals)
    add('approval:' + approval.id, 'Approval', [visible(approval.tool), visible(approval.reason ?? '')])
  const ask = session.ask
  if (ask) add('ask:' + ask.id, 'Follow-up', [visible(ask.text), ask.actions.map(visible).join(' / ')])
  return requests
}

function SessionRequests({ bridge, attempt, project }: { bridge: Bridge; attempt: Attempt; project: string }) {
  const { runId, sessionLink } = attempt
  const [result, setResult] = useState<ReadResult<{
    requests: ReturnType<typeof requestsOf>; needsYou: boolean; recent: ProjectRequests['recent']
  }>>()
  useEffect(() => {
    let live = true
    let busy = false
    let frame = 0
    let pending: 'all' | 'blockers' | undefined
    let ask: ProjectRequests['ask']
    // An approval broadcasts both thread and board changes. Combine them and allow only one trailing read.
    function refresh(blockersOnly = false) {
      pending = blockersOnly && pending !== 'all' ? 'blockers' : 'all'
      if (!busy) {
        busy = true
        frame = requestAnimationFrame(read)
      }
    }
    async function read() {
      if (!live) return
      const partial = pending === 'blockers'
      pending = undefined
      try {
        const session = await bridge.links?.projectRequests?.(project, sessionLink, runId, partial)
        if (!session || session.runId !== runId || session.sessionLink !== sessionLink)
          throw new Error('Session link changed')
        if (!partial) ask = session.ask
        if (live && !pending) setResult({ data: {
          requests: requestsOf({ ...session, ask }), needsYou: session.needsYou, recent: session.recent,
        } })
      } catch {
        ask = undefined
        if (live) setResult({ failed: true })
      }
      busy = false
      if (live && pending) refresh(pending === 'blockers')
    }
    refresh()
    const stop = bridge.onChange(event => {
      if (event.kind === 'sessions' && (!event.runIds || event.runIds.includes(runId))) refresh(event.blockersOnly)
      if (event.kind === 'thread' && event.key === 'run:' + runId) refresh()
    })
    return () => {
      live = false
      cancelAnimationFrame(frame)
      stop()
    }
  }, [bridge, runId, sessionLink, project])
  if (!result) return <Note status>Checking session requests…</Note>
  if ('failed' in result) return <Note status>Session requests could not be verified.</Note>
  return <ul className={styles.requests} aria-label="Needs You in this session">
    {!result.data.requests.size && <li><Note>{result.data.needsYou
      ? 'This session needs you. The exact request could not be verified.' : 'No open requests found.'}</Note></li>}
    {[...result.data.requests].map(([key, { label, prompts }]) => <li key={key}>
      <Text as="span" variant="body-emphasis-sm">{label}</Text>
      {prompts.filter(Boolean).map((prompt, i) => <Note key={i}>{prompt}</Note>)}
    </li>)}
    {result.data.recent.map(record => <li key={record.id}>
      <Text as="span" variant="body-emphasis-sm">{visible(record.blocker)}</Text>
      <Note>{record.outcome === 'answered' ? 'Reply sent' : record.outcome === 'resolved'
        ? 'Asked to verify and resume' : 'Dismissed'} · {new Date(record.at).toLocaleString()}</Note>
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
    <Note>Saved dependencies reflect current settings. Each trigger shown on an attempt comes from a recorded delivery claim.</Note>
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
            {attempt.reports?.map((report, index) => <Note key={index}>Triggered by a report from {report}</Note>)}
            {attempt.trigger === 'event' && !attempt.reports && <Note>No matching report trigger on this page.</Note>}
            <div className={styles.actions}>
              <Button size="xs" hierarchy="ghost" endIcon={<ArrowUpRight />}
                aria-label={'Open session for ' + agent.name + ' · ' + OUTCOME[attempt.outcome] + ' · ' + date}
                onClick={() => onSession({ type: 'run', id: attempt.runId })}>Open session</Button>
              <Button size="xs" hierarchy="ghost" aria-expanded={request === attempt}
                onClick={() => setRequest(request === attempt ? undefined : attempt)}>Needs You</Button>
            </div>
            {request === attempt && <SessionRequests key={attempt.id} bridge={bridge} attempt={attempt} project={evidence.project} />}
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
  const [offsets, setOffsets] = useState([0])
  const offset = offsets.at(-1)!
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
      <Text as="h3" variant="body-emphasis-sm">Run history</Text>
      <Button size="xs" hierarchy="ghost" iconOnly startIcon={<RefreshCw />} aria-label="Refresh managed workflow activity"
        onClick={() => { setStale(false); setRefresh(last => last + 1) }} />
    </header>
    <Note>Report triggers link sessions on this page. They don’t confirm the agent read the report.</Note>
    {stale ? <Note status>Project sessions changed. Refresh to see current activity.</Note>
      : <EvidencePage key={offset + ':' + refresh} bridge={bridge} member={member} projectId={projectId}
        offset={offset} navigate={next => setOffsets(last => next === null ? last.slice(0, -1) : [...last, next])} onSession={onSession} />}
  </section>
}

function EvidencePage({ bridge, member, projectId, offset, navigate, onSession }: {
  bridge: Bridge; member: string; projectId: string; offset: number; navigate(next: number | null): void
  onSession(ref: SessionRef): void
}) {
  const load = useCallback((live: () => boolean) => readEvidence(bridge, member, projectId, offset, live), [bridge, member, projectId, offset])
  const result = useRead(load)
  if (!result) return <Note status>Loading managed attempts…</Note>
  const evidence = 'data' in result ? result.data : undefined
  const next = evidence?.next ?? null
  return <>
    {evidence ? <RunList evidence={evidence} bridge={bridge} onSession={onSession} />
      : <Note status>Managed attempt evidence could not be loaded.</Note>}
    {(offset > 0 || next !== null) && <div className={styles.actions}>
      {offset > 0 && <Button size="xs" hierarchy="ghost" onClick={() => navigate(null)}>Previous sessions</Button>}
      {next !== null && <Button size="xs" hierarchy="ghost" onClick={() => navigate(next)}>More sessions</Button>}
    </div>}
  </>
}

export function ProjectRuns({ project, onSession }: { project: PanelProject; onSession(ref: SessionRef): void }) {
  const { active, tab, selected, bridge } = project
  if (!active || tab !== 'Context' || !selected?.native) return null
  if (!bridge.links?.projectActivity || !bridge.portable) return <section className={styles.runs} aria-label="Managed workflow activity">
    <Text as="h3" variant="body-emphasis-sm">Managed workflow activity</Text>
    <Note>Managed attempt evidence is unavailable in this window.</Note>
  </section>
  return <RunPage key={selected.id + ':' + selected.url} bridge={bridge} member={selected.url} projectId={selected.id} onSession={onSession} />
}
