import type { DatabaseSync } from 'node:sqlite'
import { sessionRefKey } from '../../shared/board'
import { orbitUrl } from '../../shared/orbitLinks'
import { isCliProvider } from '../../shared/types'
import { editProject } from '../store/nativeProjects'
import { getRun, newestRunOf, parentOf } from '../store/runs'
import type { RunSupervisor } from '../supervisor'
import { connectorRestriction } from '../tickets/policy'
import { isDelegatedWorker } from './delegation'
import { currentComposerRequest } from './directedChild'
import { requestedProjectEdit } from './nativeProjectArgs'

export function nativeProjectRequest(db: DatabaseSync, supervisor: Pick<RunSupervisor, 'agentLive' | 'connectorSnapshot'>) {
  function caller(runId: string, linear: boolean) {
    const run = getRun(db, runId)
    if (!run?.nativeRef || !isCliProvider(run.provider) || !supervisor.agentLive(runId) ||
        newestRunOf(db, run.provider, run.nativeRef)?.id !== runId ||
        parentOf(db, sessionRefKey(run.provider, run.nativeRef)) || isDelegatedWorker(db, runId)) return
    const { provider, nativeRef } = run
    const url = orbitUrl({ kind: 'session', provider, ref: nativeRef })
    const turn = currentComposerRequest(db, run)
    if (!url || !turn) return
    if (linear && connectorRestriction(db, { provider, nativeRef }, runId, run.folder)?.blocks('linear'))
      throw new Error('Linear access is restricted for this session. No association was saved.')
    return { url, provider, seq: turn.seq, turnSeq: turn.turnSeq }
  }

  return async (runId: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> => {
    signal?.throwIfAborted()
    const edit = requestedProjectEdit(args)
    const linear = edit.action !== 'join' && !!edit.linearUrl
    const source = caller(runId, linear)
    if (!source) throw new Error('Use a live top-level session from the Mac composer.')
    if (linear) {
      // Discovery can establish a disabled connector, never project identity.
      // The calling provider verifies the actual record, including for deferred tools.
      const hints = await supervisor.connectorSnapshot(runId, source.provider, signal)
      signal?.throwIfAborted()
      const current = caller(runId, true)
      if (source.url !== current?.url || source.seq !== current.seq || source.turnSeq !== current.turnSeq)
        throw new Error('Session changed during the connector check. No association was saved.')
      const matches = hints?.filter(h => h.name.trim().toLowerCase() === 'linear') ?? []
      if (matches.length && matches.every(h => h.enabled === false || h.callable === false || h.needsAuth))
        throw new Error('The Linear connector is unavailable for this session. No association was saved.')
    }

    const project = editProject(db, source.url, edit, 'agent')
    const status = edit.action === 'bind'
      ? 'The local Linear link is set.'
      : 'This session belongs to the local Orbit project.'
    return [status, project.url, ...(linear
      ? [`Local Linear link: ${project.linearUrl}`, 'The association grants no tracker access or permissions.'] : [])].join('\n')
  }
}
