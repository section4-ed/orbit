import type { Placement } from '../../shared/outside'
import type { StatusKind } from '../../shared/types'

/** A side session's status as a panel row shows it, from where its card would place it. */
export function sideLook({ column, unseen, done }: Pick<Placement, 'column' | 'unseen' | 'done'>): StatusKind {
  if (column === 'needs_you' || column === 'working') return column
  if (done) return 'done'
  return unseen ? 'ready_to_review' : 'ready'
}
