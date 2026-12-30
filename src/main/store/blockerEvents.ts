import type { DatabaseSync } from 'node:sqlite'
import { publishSession } from '../automation/dispatch'

/** Call in the blocker mutation's transaction after a transition, with the stored blocker ID. */
export function publishBlocker(db: DatabaseSync, runId: string, blockerId: string,
  outcome: 'raised' | 'answered' | 'resolved' | 'dismissed'): void {
  publishSession(db, `session.blocker.${outcome}`, runId, blockerId)
}
