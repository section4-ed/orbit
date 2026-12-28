import type { DatabaseSync } from 'node:sqlite'
import type { Delivery } from '../../../packages/events'
import { consume, eventBus, listen, route } from '../automation/dispatch'
import { consumeTurn, prepareTurn } from '../foryou/queue'
import { consumeCalendar } from '../automation/calendar'
import { drainNight, initializeNight, nextNightDeadline } from '../automation/night'
import { drainReports, initializeReports, nextReportDeadline, wakeReportReceiver } from '../automation/reportGroups'
import { owner } from '../automation/subscriptions'

const INTAKE_FAILURE = 'Local intake failed.'
export const OUTPUT_READY = 'agent.output.ready'

/** One deadline for the earliest pending handoff. No work while empty or before providers are ready. */
export class EventDelivery {
  readonly bus
  private timer?: ReturnType<typeof setTimeout>
  private active = false
  private deadline = Infinity
  private draining = false

  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number,
    private readonly quitting: () => boolean,
    private readonly deliver: (delivery: Delivery) => Promise<boolean>,
    private readonly notify: (delivery: Delivery) => void,
    private readonly changed: (target: string) => void,
    private readonly readHistory: Parameters<typeof prepareTurn>[2],
    private readonly prepareCalendar: () => Promise<void> | undefined,
    private readonly missed?: (sub: string) => void,
  ) {
    this.bus = eventBus(db, now)
    if (missed) {
      initializeReports(db)
      initializeNight(db)
    }
  }

  private unsubscribe?: () => void

  start() {
    this.unsubscribe = listen(this.db, () => this.wake())
    this.bus.prune()
    for (const topic of ['session.turn.completed', 'calendar.snapshot.ready'])
      this.bus.recoverUnclaimed('internal:' + topic, INTAKE_FAILURE)
    this.active = true
    this.deadlinesChanged()
  }

  stop() {
    this.unsubscribe?.()
    this.active = false
    clearTimeout(this.timer)
  }

  // An ordinary delivery wake only needs the indexed bus lookup. Recompute the two
  // recurring cursors on approval, cancellation, startup and when a deadline fires.
  deadlinesChanged() {
    if (this.missed) this.deadline = Math.min(nextReportDeadline(this.db) ?? Infinity, nextNightDeadline(this.db) ?? Infinity)
    this.wake()
  }

  receiverSettled(runId: string) {
    if (Number.isFinite(this.deadline) && wakeReportReceiver(this.db, runId, this.now())) this.wake()
  }

  wake() {
    if (!this.active || this.draining || this.quitting()) return
    clearTimeout(this.timer)
    const due = Math.min(this.bus.nextDue() ?? Infinity, this.deadline)
    if (!Number.isFinite(due)) return
    this.timer = setTimeout(() => void this.drain(), Math.max(0, Math.min(due - this.now(), 2 ** 31 - 1)))
    this.timer.unref()
  }

  private async drain() {
    if (!this.active || this.quitting()) return
    this.draining = true
    try {
      if (this.missed && this.deadline <= this.now()) {
        try {
          drainReports(this.db, this.now(), this.missed)
          drainNight(this.db, this.now(), this.missed)
          this.deadlinesChanged()
        } catch (error) {
          console.warn('[orbit] could not settle automation deadlines', error)
          this.deadline = this.now() + 60_000
        }
      }
      for (const delivery of this.bus.pending(16)) {
        if (!this.active || this.quitting()) break
        try {
          if (this.bus.expireRecovered(delivery)) continue
          const consumer = route(delivery)
          if (consumer === 'tasks' || consumer === 'plan') {
            try {
              if (consumer === 'tasks') await prepareTurn(this.db, delivery.resultRef, this.readHistory)
              else await this.prepareCalendar()
              if (!this.active || this.quitting()) return
              consume(this.db, delivery, consumer, consumer === 'tasks' ? consumeTurn : consumeCalendar)
            } catch {
              if (!this.active || this.quitting()) return
              this.bus.defer(delivery, INTAKE_FAILURE, 1000 * 2 ** Math.min(delivery.retries, 3))
            }
            continue
          }
          if (consumer === 'notification.create') this.notify(delivery)
          else if (await this.deliver(delivery)) continue
        } catch {
          // Once claimed, the managed attempt owns even an uncertain send. fail() only touches pending rows.
          if (!this.active) return
          this.bus.fail(delivery, 'Check the agents, their project and the source result.')
        }
        if (this.active) this.changed(owner(delivery.target))
      }
      if (this.active) this.bus.prune()
    } finally {
      this.draining = false
      this.wake()
    }
  }
}
