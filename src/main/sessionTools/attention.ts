import type { DatabaseSync } from 'node:sqlite'
import { sessionRefKey } from '../../shared/board'
import { parseOrbitUrl, runLink, sessionLink } from '../../shared/orbitLinks'
import { ATTENTION_LIMITS } from '../../shared/sessionToolNames'
import { getRun, newestRunOf } from '../store/runs'
import { addBlocker } from '../store/sessionBlockers'
import { stmt } from '../store/sqlite'

function field(name: keyof typeof ATTENTION_LIMITS, value: unknown): string {
  const limit = ATTENTION_LIMITS[name]
  if (typeof value !== 'string' || !value.trim() || value.trim().length > limit || /[\x00-\x1f\x7f]/.test(value))
    throw new Error(`${name} must be a single line of up to ${limit} characters.`)
  return value.trim()
}

// Resolve the current run by identity. Read scope, handoff permission and a shared folder do not confer write access.
export function requestAttention(db: DatabaseSync, runId: string, args: Record<string, unknown>, changed: (id: string) => void) {
  const { session, blocker, action, ticket, ...rest } = args
  if (Object.keys(rest).length) throw new Error('Expected only session, blocker, action and ticket.')
  const caller = getRun(db, runId)
  if (!caller?.nativeRef) throw new Error('A started Orbit session is required.')
  let target = runId
  if (session !== undefined && session !== runLink(caller)) {
    const ref = typeof session === 'string' && parseOrbitUrl(session)
    const child = ref && session === sessionLink(ref.provider, ref.ref) && newestRunOf(db, ref.provider, ref.ref)
    if (!child || !stmt(db, 'SELECT 1 FROM runs WHERE id = ? AND parent_ref = ?')
      .get(child.id, sessionRefKey(caller.provider, caller.nativeRef)))
      throw new Error('Use the exact Orbit link of a direct side session or omit session for this session.')
    target = child.id
  }
  const added = addBlocker(db, target, {
    blocker: field('blocker', blocker), action: field('action', action), ticket: ticket === undefined ? '' : field('ticket', ticket),
  }, runId)
  if (added) changed(target)
  return added ? 'Flagged in Needs you. Continue independent work.' : 'Already flagged in Needs you.'
}
