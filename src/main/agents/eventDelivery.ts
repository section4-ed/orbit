import type { DatabaseSync } from 'node:sqlite'
import { createEventBus, type Delivery } from '../../../packages/events'
import { afterCommit, transaction } from '../store/sqlite'

export const OUTPUT_READY = 'agent.output.ready'

/** One deadline for the earliest pending handoff. No work while empty or before providers are ready. */
export class EventDelivery {
  readonly bus
  private timer?: ReturnType<typeof setTimeout>
  private active = false
  private draining = false

  constructor(
    db: DatabaseSync,
    private readonly now: () => number,
    private readonly quitting: () => boolean,
    private readonly deliver: (delivery: Delivery) => Promise<boolean>,
    private readonly changed: (target: string) => void,
  ) {
    this.bus = createEventBus({ db, transaction, afterCommit, now, wake: () => this.wake() })
  }

  start() {
    this.active = true
    this.bus.prune()
    this.wake()
  }

  stop() {
    this.active = false
    clearTimeout(this.timer)
  }

  wake() {
    if (!this.active || this.draining || this.quitting()) return
    clearTimeout(this.timer)
    const due = this.bus.nextDue()
    if (due === null) return
    this.timer = setTimeout(() => void this.drain(), Math.max(0, Math.min(due - this.now(), 2 ** 31 - 1)))
    this.timer.unref()
  }

  private async drain() {
    if (!this.active || this.quitting()) return
    this.draining = true
    try {
      for (const delivery of this.bus.pending(16)) {
        if (!this.active || this.quitting()) break
        try {
          if (await this.deliver(delivery)) continue
        } catch {
          // Once claimed, the managed attempt owns even an uncertain send. fail() only touches pending rows.
          if (!this.active) return
          this.bus.fail(delivery, 'Check the agents, their project and the source result.')
        }
        if (this.active) this.changed(delivery.target)
      }
      if (this.active) this.bus.prune()
    } finally {
      this.draining = false
      this.wake()
    }
  }
}
