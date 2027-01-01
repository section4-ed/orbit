import { isDeepStrictEqual } from 'node:util'
import type { Revision } from '../../shared/portableAgents'
import { isAutomationProvider, type ChangeEvent } from '../../shared/types'
import type { HousekeeperJobs, HousekeeperSource } from '../housekeeper-jobs'
import { ManagedRuns } from '../managedRuns'
import { onComposerRequests } from '../managedRequests'
import { slackScreen } from '../managedSlack'
import { PortableAgents } from '../portableAgents'
import { ManagedAgentConversation } from '../sessionTools/managedAgents'
import type { SessionsDeps } from '../sessions'
import { onRollback, transaction } from '../store/sqlite'
import { recoverPlanHandoffs } from './instructionUpgrade'
import { upgradeManagedPlans } from './planUpgrade'

interface ManagedOptions {
  orbitHome(): string
  jobs: Pick<HousekeeperJobs, 'housekeeper' | 'limited'>
  planOrganizer?: HousekeeperSource['planOrganizer']
  providersDetected(): boolean
  quitting(): boolean
  broadcast(event: ChangeEvent): void
  requestsChanged(runId: string): void
  onResume(wake: () => void): () => void
}

/** Owns the scheduler and its wake listener for the lifetime of the launch. */
export function createManagedRuntime(sessions: SessionsDeps, options: ManagedOptions) {
  const { broadcast, quitting } = options
  const portable = new PortableAgents(options.orbitHome)
  const runs = new ManagedRuns(
    portable,
    { ...sessions, providerShown: (provider) =>
      isAutomationProvider(provider) && options.providersDetected() && sessions.providerShown?.(provider) === true },
    broadcast,
    quitting,
    Date.now,
    slackScreen(options.jobs),
  )
  let removeWake: (() => void) | undefined
  let disposed = false
  const composerChanged = (runId: string) => {
    if (disposed) return
    broadcast({ kind: 'managed-request', runId })
    broadcast({ kind: 'sessions', runIds: [runId] })
    options.requestsChanged(runId)
  }
  const conversation = new ManagedAgentConversation(sessions.db, portable, runs, sessions.home, composerChanged)
  onComposerRequests(sessions.db, composerChanged)

  const upgrade = (retry?: Revision) => upgradeManagedPlans({
    db: sessions.db, agents: portable, stopped: () => disposed || quitting(),
    providerShown: sessions.providerShown, changed: broadcast, retry,
    organizer: options.planOrganizer && { provider: options.planOrganizer, jobs: options.jobs },
  })

  return {
    retryPlan(ref: Revision) {
      if (!ref?.id || !Number.isInteger(ref.revision)) throw new Error('Choose an agent revision.')
      return upgrade(ref)
    },
    portable,
    runs,
    conversation,
    saveImpact(previous: Revision) {
      portable.current(previous)
      return { disconnected: runs.revisionImpact(previous.id), workflows: runs.revisionWorkflows(previous.id) }
    },
    saveAgent(raw: unknown, previous?: Revision, imported = false, sourceRunId?: string, templateKey?: string, reviewedImpact: unknown = []) {
      const draft = previous === undefined ? portable.save(raw, undefined, imported, sourceRunId, templateKey)
        : transaction(sessions.db, () => {
          const impact = runs.revisionImpact(previous.id)
          if (!isDeepStrictEqual(impact, reviewedImpact))
            throw new Error('Connections changed. Choose Save draft to review them again.')
          const { prior, saved } = portable.saveWithPrior(raw, previous, imported, sourceRunId, templateKey)
          onRollback(sessions.db, () => portable.rollbackRevision(saved))
          runs.draftSaved(prior!, saved)
          return saved
        })
      broadcast({ kind: 'portable', savedId: draft.id })
      return draft
    },
    start() {
      if (removeWake || disposed || quitting()) return
      recoverPlanHandoffs(sessions.db, portable)
      runs.start()
      removeWake = options.onResume(() => { runs.wakeEvents(); void runs.tick() })
      broadcast({ kind: 'managed' })
      void upgrade().catch(() => (sessions.log ?? console.warn)('[orbit] could not finish the local managed plan upgrade'))
    },
    dispose() {
      if (disposed) return
      disposed = true
      removeWake?.()
      runs.dispose()
    },
  }
}

export type ManagedRuntime = ReturnType<typeof createManagedRuntime>
