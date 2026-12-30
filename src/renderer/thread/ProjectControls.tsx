import { Button, Stack, Text } from '@orbit/design-system'
import { useId, useLayoutEffect, useRef, useState } from 'react'
import { errorMessage } from '../../shared/errors'
import { parseOrbitUrl } from '../../shared/orbitLinks'
import { isObserved } from '../../shared/outside'
import { PROVIDER_NAME } from '../../shared/providerNames'
import type { OutsideApproval } from '../../shared/outsideApproval'
import { sessionKey, shellsOf, type SessionRef, type SessionThread } from '../../shared/thread'
import type { OrbitBridge, OutsideRow, PendingRequest } from '../../shared/types'
import { ComposerShell, LOCAL } from '../composer/ComposerShell'
import { draftFor, type Drafts } from '../composer/drafts'
import { threadPrompts } from '../composer/promptHistory'
import { useAction } from '../state/useAction'
import { OutsideApprovalCard } from './OutsideApprovalCard'
import { PendingCard } from './PendingCard'
import styles from './ProjectControls.module.css'

type Props = { bridge: OrbitBridge; data: SessionThread; row: OutsideRow; refresh(): void }
type Eligible = (snapshot: SessionThread) => boolean

// Preview text uses the existing draft and send coordination without editing the full conversation's saved draft.
const drafts = new WeakMap<OrbitBridge, Drafts>()
const commands = { target: null, orbit: [] }
const unavailable = 'This session is read-only in the preview.'
const changed = 'The session or request changed. Review the latest preview and try again.'

function previewDraft(bridge: OrbitBridge, key: string) {
  let owned = drafts.get(bridge)
  if (!owned) drafts.set(bridge, owned = new Map())
  return draftFor(owned, key)
}

function destination(data: SessionThread, row: OutsideRow) {
  if (data.ref.type !== row.kind || data.ref.id !== row.id || data.provider !== row.provider) return null
  if (row.kind === 'run' ? data.run?.id !== row.id || data.run?.provider !== row.provider : data.run !== null) return null
  return JSON.stringify([sessionKey(data.ref), data.provider, row.cardKey, data.run?.nativeRef ?? null, data.sessionLink])
}

function readOnly(data: SessionThread) {
  return data.planUpgrade || !!data.blockedFolders?.length ||
    (observed(data) && data.provider !== 'claude' && data.provider !== 'codex')
}

const observed = (data: SessionThread) => !data.run || isObserved(data.run)

function replyBlock(data: SessionThread): string | null {
  if (readOnly(data)) return unavailable
  if (data.reply.mode === 'blocked') return data.reply.message || unavailable
  if (data.run?.stopping) return 'Wait for this session to stop before replying.'
  if (data.delivery || data.held.some(reply => reply.error) ||
      (data.reply.mode === 'continue' && data.reply.unconfirmedLiveReply)) {
    return 'Review the earlier reply in the conversation before sending another.'
  }
  if (data.approvals.length || data.pending.some(request => request.state === 'open')) {
    return 'Answer the pending request before replying.'
  }
  if (data.run && data.statusKind === 'needs_you' && !data.run.waitsOnYou && !data.blockers?.length) {
    return 'Review the pending request in the conversation.'
  }
  return null
}

function stopTarget(data: SessionThread) {
  const run = data.run
  const turnId = data.previewStopTurn
  if (!run?.nativeRef || !turnId || readOnly(data) || !data.stoppable || data.reply.mode === 'blocked' ||
    isObserved(run) || run.stopping || data.codexTerminal === 'external') return null
  return { runId: run.id, nativeRef: run.nativeRef, turnId }
}

function canAnswerPending(data: SessionThread, request: PendingRequest) {
  return !readOnly(data) && data.reply.mode !== 'blocked' && !!data.run && !isObserved(data.run) &&
    !data.run.stopping && data.run.id === request.runId && request.state === 'open'
}

function pendingMatches(data: SessionThread, request: PendingRequest) {
  return canAnswerPending(data, request) && data.pending.some(current =>
    current.state === 'open' && current.id === request.id && current.runId === request.runId &&
    current.providerRequestId === request.providerRequestId && current.kind === request.kind &&
    JSON.stringify(current.prompt) === JSON.stringify(request.prompt))
}

function canAnswerOutside(data: SessionThread, request: OutsideApproval) {
  const target = data.sessionLink && parseOrbitUrl(data.sessionLink)
  return !readOnly(data) && !data.run?.stopping &&
    (data.reply.mode !== 'blocked' || data.codexTerminal === 'waiting') && request.provider === data.provider &&
    (request.provider === 'claude' || request.provider === 'codex') &&
    request.sessionId === (data.run?.nativeRef ?? (target && target.ref)) &&
    Date.parse(request.expiresAt) > Date.now()
}

function outsideMatches(data: SessionThread, request: OutsideApproval) {
  return canAnswerOutside(data, request) && data.approvals.some(current =>
    current.id === request.id && JSON.stringify(current) === JSON.stringify(request))
}

export function ProjectControls(props: Props) {
  const identity = destination(props.data, props.row)
  if (!identity) return <Text variant="body-sm" tone="secondary">{changed}</Text>
  return <SessionControls key={identity} {...props} identity={identity} />
}

function SessionControls({ bridge, data, row, identity, refresh }: Props & { identity: string }) {
  const recipient = useId()
  const [draft] = useState(() => previewDraft(bridge, identity))
  const replyAction = useAction()
  const current = useRef<Props | null>(null)
  useLayoutEffect(() => {
    current.current = { bridge, data, row, refresh }
    return () => { current.current = null }
  }, [bridge, data, row, refresh])

  const actionInFlight = useRef(false)
  const [busy, setBusy] = useState(false)
  const [confirmStop, setConfirmStop] = useState<ReturnType<typeof stopTarget>>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [replyStored, setReplyStored] = useState(false)

  const ref: SessionRef = { type: row.kind, id: row.id }
  const read = () => bridge.sessions.thread(ref, { preview: true })
  function check(snapshot: SessionThread, eligible: Eligible) {
    const latest = current.current
    if (!latest || latest.bridge !== bridge || destination(latest.data, latest.row) !== identity ||
        destination(snapshot, latest.row) !== identity || !eligible(latest.data) || !eligible(snapshot)) {
      throw new Error(changed)
    }
  }

  async function actOnSession<T>(
    eligible: Eligible,
    send: (snapshot: SessionThread) => Promise<T>,
    options?: { beforeRead?(): Promise<void>; reportError?: boolean },
  ): Promise<T> {
    if (actionInFlight.current) throw new Error('Wait for the current action to finish.')
    actionInFlight.current = true
    setBusy(true)
    setProblem(null)
    try {
      check(data, eligible)
      if (options?.beforeRead) {
        await options.beforeRead()
        check(data, eligible)
      }
      const snapshot = await read()
      check(snapshot, eligible)
      return await send(snapshot)
    } catch (cause) {
      if (options?.reportError !== false && current.current?.bridge === bridge) setProblem(errorMessage(cause))
      throw cause
    } finally {
      actionInFlight.current = false
      if (current.current?.bridge === bridge) {
        setBusy(false)
        current.current.refresh()
      }
    }
  }

  const blocked = replyStored ? 'Orbit kept the reply. Review its delivery in the conversation.'
    : row.managedReview ? 'Review the pending request in the conversation.' : replyBlock(data)
  const sendReply = (text: string) => {
    const eligible = (snapshot: SessionThread) => !current.current?.row.managedReview && !replyBlock(snapshot) &&
      snapshot.reply.mode === data.reply.mode && snapshot.reply.message === data.reply.message &&
      snapshot.claudeTerminal === data.claudeTerminal && snapshot.codexTerminal === data.codexTerminal &&
      observed(snapshot) === observed(data)
    return actOnSession(eligible, async snapshot => {
      const result = await bridge.sessions.reply(ref, text, [], undefined, snapshot.codexTerminal === 'external',
        snapshot.run?.nativeRef ?? undefined, undefined, 'preview')
      if (result.savedForRetry && current.current) setReplyStored(true)
      return LOCAL
    }, {
      reportError: false,
      async beforeRead() {
        if (data.run && !isObserved(data.run) && (await bridge.runs.proposals(data.run.id)).length) {
          throw new Error('Review the proposed start in the conversation before sending this reply.')
        }
      },
    })
  }

  const stopFor = stopTarget(data)
  const stop = () => {
    if (!confirmStop) return
    const { runId, nativeRef, turnId } = confirmStop
    setConfirmStop(null)
    void actOnSession(
      snapshot => {
        const target = stopTarget(snapshot)
        return target?.runId === runId && target.nativeRef === nativeRef && target.turnId === turnId
      },
      () => bridge.runs.interrupt(runId, { nativeRef, turnId }),
    ).catch(() => {})
  }

  const pending = data.pending.filter(request => canAnswerPending(data, request))
  const approvals = data.approvals.filter(request => canAnswerOutside(data, request))
  return (
    <Stack as="section" aria-label="Preview session controls" gap="gap-md">
      <Text id={recipient} variant="body-emphasis-sm">
        {data.title} · {PROVIDER_NAME[data.provider]}
      </Text>
      <fieldset disabled={busy} className={styles.actions} aria-labelledby={recipient}>
        <Stack gap="gap-md">
          {pending.map(request => (
            <PendingCard key={request.id} pending={request} folder={data.workFolder ?? data.folder}
              onceOnly={data.provider === 'copilot'}
              onAnswer={answer => actOnSession(snapshot => pendingMatches(snapshot, request),
                () => bridge.pending.answer(request.id, answer))} />
          ))}
          {approvals.map(request => (
            <OutsideApprovalCard key={request.id} approval={request}
              loadFull={async () => {
                const snapshot = await read()
                check(snapshot, fresh => outsideMatches(fresh, request))
                return bridge.approvals.full(request.id)
              }}
              onAnswer={(answer, sawFull) => actOnSession(snapshot => outsideMatches(snapshot, request),
                () => bridge.approvals.answer(request.id, answer, sawFull))} />
          ))}
          {stopFor && (confirmStop === null ? (
            <Button size="sm" hierarchy="secondary" aria-describedby={recipient}
              onClick={() => setConfirmStop(stopFor)}>Stop session</Button>
          ) : (
            <Stack direction="row" gap="gap-sm" align="center" wrap>
              <Text variant="body-sm">Stop work in {data.title}?</Text>
              <Button size="sm" hierarchy="primary" onClick={stop}>Confirm stop</Button>
              <Button size="sm" hierarchy="secondary" onClick={() => setConfirmStop(null)}>Cancel</Button>
            </Stack>
          ))}
          <ComposerShell action={replyAction} draft={draft} pickers={null} commands={commands}
            attach={false} label={`Reply to ${data.title}`} placeholder="Write a reply"
            prompts={() => threadPrompts(data.thread?.items ?? [],
              [...data.queued.map(reply => shellsOf(reply.id, reply.text).text), ...data.held.map(reply => reply.text)])}
            confirmSend={data.reply.mode === 'hold' ? 'Hold reply' : 'Send reply'}
            blocked={blocked} note={data.reply.message} onSend={sendReply} />
        </Stack>
      </fieldset>
      {problem && <Text variant="body-sm" tone="system-destructive" role="alert">{problem}</Text>}
    </Stack>
  )
}
