import type { DatabaseSync } from 'node:sqlite'
import { sessionRefKey } from '../../shared/board'
import { orbitUrl } from '../../shared/orbitLinks'
import { isCliProvider } from '../../shared/types'
import { editProject, nativeProject, projectForSession } from '../store/nativeProjects'
import { getRun, parentOf } from '../store/runs'
import { isDelegatedWorker } from './delegation'
import { currentComposerRequest } from './directedChild'
import { requestedProjectEdit } from './nativeProjectArgs'

const LOCAL_SCOPE = 'Orbit saves this change on this Mac. A Linear link grants no tracker access or permissions.'

export function nativeProjectRequest(
  db: DatabaseSync,
  live: (runId: string) => boolean,
  confirm: (detail: string, signal?: AbortSignal) => Promise<boolean>,
) {
  const pending = new Set<string>()
  function caller(runId: string) {
    const run = getRun(db, runId)
    if (!run?.nativeRef || !isCliProvider(run.provider) || !live(runId)) return
    const url = orbitUrl({ kind: 'session', provider: run.provider, ref: run.nativeRef })
    if (!url || parentOf(db, sessionRefKey(run.provider, run.nativeRef)) || isDelegatedWorker(db, runId)) return
    const turn = currentComposerRequest(db, run)
    if (turn) return { url, requestSeq: turn.seq, turnSeq: turn.turnSeq }
  }
  return async (runId: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> => {
    signal?.throwIfAborted()
    const edit = requestedProjectEdit(args)
    const source = caller(runId)
    if (!source) throw new Error('Ask in a live top-level session from the Mac composer.')
    if (pending.has(source.url)) throw new Error('An Orbit project request is already open for this session.')

    const binding = edit.action === 'bind' ? projectForSession(db, source.url, edit.projectUrl) : null
    if (edit.action === 'bind' && !binding) throw new Error('This session must belong to the Orbit project before linking it to Linear.')
    const joined = edit.action === 'join' ? nativeProject(db, edit.projectUrl) : null
    if (edit.action === 'join' && !joined) throw new Error('Orbit project not found on this Mac.')
    const change = edit.action === 'create'
      ? `Create the Orbit project ${JSON.stringify(edit.name)} and include this session.`
      : edit.action === 'join'
        ? `Include this session in the Orbit project ${JSON.stringify(joined?.name)}.\nOrbit project: ${edit.projectUrl}`
        : `Set the local Linear link for ${JSON.stringify(binding?.name)}.\nOrbit project: ${edit.projectUrl}`
    const linearUrl = edit.action === 'join' ? undefined : edit.linearUrl
    const detail = [
      change, `Session: ${source.url}`,
      ...(binding?.linearUrl ? [`Current Linear link: ${binding.linearUrl}`] : []),
      ...(linearUrl ? [`Linear project: ${linearUrl}`] : []), '', LOCAL_SCOPE,
    ].join('\n')
    pending.add(source.url)
    try {
      const accepted = await confirm(detail, signal)
      signal?.throwIfAborted()
      if (!accepted) return 'Orbit project change declined. No local change was saved. Stop this request.'
      const current = caller(runId)
      if (current?.url !== source.url || current.requestSeq !== source.requestSeq || current.turnSeq !== source.turnSeq)
        throw new Error('The session or composer turn changed during review. Nothing was saved.')
      if (edit.action === 'bind') {
        const project = projectForSession(db, source.url, edit.projectUrl)
        if (!project || !binding || project.name !== binding.name || project.linearUrl !== binding.linearUrl)
          throw new Error('The Orbit project or this session’s membership changed during review. Nothing was saved.')
      }
      const project = editProject(db, source.url, edit)
      const status = edit.action === 'bind'
        ? `The local Linear link for ${JSON.stringify(project.name)} is set.`
        : `This session belongs to the local Orbit project ${JSON.stringify(project.name)}.`
      return [status, project.url, ...(linearUrl && project.linearUrl ? [`Local Linear link: ${project.linearUrl}`, 'The association grants no tracker access or permissions.'] : [])].join('\n')
    } finally {
      pending.delete(source.url)
    }
  }
}
