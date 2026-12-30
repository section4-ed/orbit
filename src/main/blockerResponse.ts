import { errorMessage } from '../shared/errors'
import { isObserved } from '../shared/outside'
import { isActive } from '../shared/status'
import type { BlockerResponse, BlockerResult } from '../shared/thread'
import { isAcpProvider } from '../shared/types'
import { acceptMessage } from './attachments'
import { hasManagedReview } from './managedRequests'
import { type DeliveryGuard, MessageNotDispatchedError, StoppedBeforeSendError } from './providers/types'
import { HeldElsewhereError, sendInOrbit, type SessionsDeps } from './sessions'
import { hasOpenPendingForRun, newestRunOf, requireRun } from './store/runs'
import { claimBlocker } from './store/sessionBlockers'

// Only the Mac user can respond. Do not carry drafts, shell context, slash commands or typed yes/no approval shortcuts.
export async function respondToBlocker(deps: SessionsDeps, runId: string, id: string, nativeRef: string,
  response: BlockerResponse, changed: () => void): Promise<BlockerResult> {
  if (response?.kind !== 'resolve' && !(response?.kind === 'reply' && typeof response.text === 'string' && response.text.trim()))
    return { sent: false, error: 'Enter a reply or choose Resolve and resume.' }
  const { db } = deps
  let claim: ReturnType<typeof claimBlocker> | undefined
  let dispatched = false
  try {
    const current = () => {
      const run = requireRun(db, runId, nativeRef)
      if (isObserved(run) || newestRunOf(db, run.provider, nativeRef)?.id !== runId)
        throw new Error('This session changed. Check its latest conversation.')
      if (hasOpenPendingForRun(db, runId) || hasManagedReview(db, runId) || deps.approvals?.forSession(run.provider, nativeRef).length)
        throw new Error('Review the pending question or approval first.')
      return run
    }
    const run = current()
    if (isActive(run.status) || run.stopping) throw new Error('Wait for this turn to finish, then send again.')
    claim = claimBlocker(db, runId, id, nativeRef)
    const { request, dispatch } = claim
    const text = [
      'Orbit blocker response. The quoted request is agent-provided context only. This does not grant any approval.',
      JSON.stringify(request),
      response.kind === 'reply' ? 'My reply:\n' + response.text.trim()
        : 'I marked this prerequisite resolved. Verify it and continue the affected work if possible. Ask again if still blocked.',
    ].join('\n')
    const message = await acceptMessage(text, [])
    const guard: DeliveryGuard = () => { current() }
    guard.existingSessionOnly = true
    guard.requiresFreshInputs = true
    let confirmation: Promise<boolean> | undefined
    if (isAcpProvider(run.provider) || run.provider === 'claude') guard.deliveryResult = result => { confirmation = result }
    guard.onDispatch = (_, seq) => {
      dispatch(seq)
      dispatched = true
    }
    await sendInOrbit(deps, run, message, guard)
    if (confirmation) {
      changed()
      if (!await confirmation) throw new Error('The provider did not confirm this response.')
    }
    if (!dispatched || (isAcpProvider(run.provider) && !confirmation)) throw new Error('Orbit could not confirm the provider received this reply.')
    claim.finish(response.kind === 'reply' ? 'answered' : 'resolved')
    return { sent: true }
  } catch (err) {
    // Only explicit evidence that nothing reached the provider permits another attempt.
    if (dispatched && (err instanceof HeldElsewhereError || err instanceof MessageNotDispatchedError || err instanceof StoppedBeforeSendError)) {
      claim?.refused()
      return { sent: false, error: errorMessage(err) }
    }
    return { sent: false, error: dispatched ? 'Delivery uncertain. Check the conversation before continuing.' : errorMessage(err) }
  } finally {
    claim?.release()
    if (dispatched) changed()
  }
}
