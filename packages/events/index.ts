import type { DatabaseSync } from 'node:sqlite'

export interface Subscription {
  id: string
  scope: string
  source: string
  topic: string
  target: string
}

export type Event = Pick<Subscription, 'id' | 'scope' | 'source' | 'topic'> & { resultRef: string }

export interface Delivery extends Omit<Event, 'id'> {
  event: string
  sub: string
  target: string
  state: 'pending' | 'claimed' | 'failed'
  attempt: string | null
  reason: string | null
  due: number
  retries: number
  finishedAt: number | null
  /** The deadline of a held delivery, fixed by its first hold. While it is pending, `due` is its next check. */
  heldUntil: number | null
  rowId: number
}

interface Options {
  db: DatabaseSync
  transaction: <T>(db: DatabaseSync, fn: () => T) => T
  afterCommit: (db: DatabaseSync, fn: () => void) => void
  wake: () => void
  now?: () => number
  retentionMs?: number
}

export const DEFAULT_RETENTION = 7 * 24 * 60 * 60 * 1000
const BATCH = 100
const MAX_RETRIES = 3

const schema = `
  CREATE TABLE IF NOT EXISTS local_event_subscriptions (
    id TEXT PRIMARY KEY NOT NULL,
    scope TEXT NOT NULL,
    source TEXT NOT NULL,
    topic TEXT NOT NULL,
    target TEXT NOT NULL,
    UNIQUE (scope, source, topic, target)
  );
  CREATE INDEX IF NOT EXISTS local_event_source ON local_event_subscriptions (source);
  CREATE INDEX IF NOT EXISTS local_event_target ON local_event_subscriptions (target);
  CREATE TABLE IF NOT EXISTS local_events (
    id TEXT PRIMARY KEY NOT NULL,
    scope TEXT NOT NULL,
    source TEXT NOT NULL,
    topic TEXT NOT NULL,
    resultRef TEXT NOT NULL,
    orphanedAt INTEGER
  );
  CREATE TABLE IF NOT EXISTS local_event_deliveries (
    rowId INTEGER PRIMARY KEY AUTOINCREMENT,
    event TEXT NOT NULL REFERENCES local_events(id),
    sub TEXT NOT NULL,
    target TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'claimed', 'failed')),
    attempt TEXT,
    reason TEXT,
    due INTEGER NOT NULL,
    retries INTEGER NOT NULL DEFAULT 0,
    finishedAt INTEGER,
    heldUntil INTEGER,
    UNIQUE (event, sub)
  );
  CREATE INDEX IF NOT EXISTS local_event_due ON local_event_deliveries (due, rowId) WHERE state = 'pending';
  CREATE INDEX IF NOT EXISTS local_event_pending_sub ON local_event_deliveries (sub) WHERE state = 'pending';
  DROP INDEX IF EXISTS local_event_claim;
  CREATE INDEX IF NOT EXISTS local_event_history ON local_event_deliveries (target, rowId DESC);
  CREATE INDEX IF NOT EXISTS local_event_by_subscription ON local_event_deliveries (sub, rowId DESC);
  CREATE INDEX IF NOT EXISTS local_event_recovery ON local_event_deliveries (sub, reason, retries, rowId)
    WHERE state = 'failed' AND attempt IS NULL;
  CREATE INDEX IF NOT EXISTS local_event_finished ON local_event_deliveries (finishedAt, rowId) WHERE finishedAt IS NOT NULL;
  CREATE INDEX IF NOT EXISTS local_event_orphans ON local_events (orphanedAt, id) WHERE orphanedAt IS NOT NULL;
  CREATE TRIGGER IF NOT EXISTS local_event_delivery_pruned
    AFTER DELETE ON local_event_deliveries
    WHEN NOT EXISTS (SELECT 1 FROM local_event_deliveries WHERE event = OLD.event)
    BEGIN
      UPDATE local_events SET orphanedAt = OLD.finishedAt WHERE id = OLD.event;
    END;
`

/** The columns of a Delivery, for a query that reads local_event_deliveries as d and local_events as e. */
export const DELIVERY_COLUMNS = `d.rowId, d.event, d.sub, e.scope, e.source, e.topic, d.target, e.resultRef,
  d.state, d.attempt, d.reason, d.due, d.retries, d.finishedAt, d.heldUntil`

const selectDeliveries = `SELECT ${DELIVERY_COLUMNS} FROM local_event_deliveries d JOIN local_events e ON e.id = d.event`

// The row ID survives subscription changes and is never reused after pruning. The retry count
// distinguishes successive reads of the same row, including when a delay leaves its due time unchanged.
const currentDelivery = `rowId = ? AND event = ? AND sub = ? AND retries = ? AND state = 'pending'`

// A held delivery keeps its deadline in heldUntil. Its due time is the next check.
const HELD = `state = 'pending' AND heldUntil IS NOT NULL`

function nonnegativeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${label} must be a nonnegative integer`)
  return value
}

export function createEventBus({
  db, transaction, afterCommit, wake, now = Date.now, retentionMs = DEFAULT_RETENTION,
}: Options) {
  nonnegativeInteger(retentionMs, 'retentionMs')
  transaction(db, () => {
    db.exec(schema)
    // A table created before holds existed gains the column. Its rows were never held.
    if (!db.prepare(`SELECT 1 FROM pragma_table_info('local_event_deliveries') WHERE name = 'heldUntil'`).get())
      db.exec('ALTER TABLE local_event_deliveries ADD COLUMN heldUntil INTEGER')
  })

  // UNION visits each reachable node once, including where different topics or paths meet.
  const reachesSource = db.prepare(`
    WITH RECURSIVE reachable(node) AS (
      SELECT ?
      UNION
      SELECT s.target FROM reachable r JOIN local_event_subscriptions s ON s.scope = ? AND s.source = r.node
    )
    SELECT 1 FROM reachable WHERE node = ? LIMIT 1`)
  const insertSubscription = db.prepare(`INSERT INTO local_event_subscriptions (id, scope, source, topic, target) VALUES (?, ?, ?, ?, ?)`)
  const deleteSubscription = db.prepare(`DELETE FROM local_event_subscriptions WHERE id = ?`)
  const invalidate = db.prepare(`
    UPDATE local_event_deliveries SET state = 'failed', reason = 'unsubscribed', finishedAt = ?
    WHERE sub = ? AND state = 'pending'`)
  const listSubscriptions = db.prepare(`SELECT id, scope, source, topic, target FROM local_event_subscriptions ORDER BY id`)

  const links = db.prepare(`SELECT id, scope, source, topic, target FROM local_event_subscriptions
    WHERE source = ? OR target = ? ORDER BY id`)
  const sourceTopic = db.prepare('SELECT 1 FROM local_event_subscriptions WHERE source = ? AND topic = ? LIMIT 1')
  const scoped = db.prepare('SELECT id, scope, source, topic, target FROM local_event_subscriptions WHERE scope = ? ORDER BY source, topic, target LIMIT 101')
  const byId = db.prepare('SELECT id, scope, source, topic, target FROM local_event_subscriptions WHERE scope = ? AND id = ?')
  const bySubscription = db.prepare(`${selectDeliveries} WHERE d.sub = ? AND e.scope = ? ORDER BY d.rowId DESC LIMIT 20`)
  const exists = db.prepare('SELECT 1 FROM local_event_subscriptions WHERE id = ?')
  const incoming = db.prepare('SELECT count(*) AS n FROM local_event_subscriptions WHERE target = ?')
  const insertEvent = db.prepare(`
    INSERT INTO local_events (id, scope, source, topic, resultRef) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`)
  const sameEvent = db.prepare(`SELECT 1 FROM local_events WHERE id = ? AND scope = ? AND source = ? AND topic = ? AND resultRef = ?`)
  const fanout = db.prepare(`
    INSERT INTO local_event_deliveries (event, sub, target, due)
    SELECT ?, id, target, ? FROM local_event_subscriptions WHERE scope = ? AND source = ? AND topic = ?
      AND (? IS NULL OR (id, target) IN
        (SELECT json_extract(value, '$.id'), json_extract(value, '$.target') FROM json_each(?)))`)
  const markOrphan = db.prepare(`UPDATE local_events SET orphanedAt = ? WHERE id = ?`)
  const readPending = db.prepare(`${selectDeliveries} WHERE d.state = 'pending' AND d.due <= ? ORDER BY d.due, d.rowId LIMIT ?`)
  const readNextDue = db.prepare(`SELECT due FROM local_event_deliveries WHERE state = 'pending' ORDER BY due, rowId LIMIT 1`)
  const readHistory = db.prepare(`${selectDeliveries} WHERE d.target = ? ORDER BY d.rowId DESC LIMIT ?`)

  const markClaimed = db.prepare(`
    UPDATE local_event_deliveries SET state = 'claimed', attempt = ?, reason = NULL, finishedAt = ?
    WHERE ${currentDelivery} AND due <= ? AND target = ?
      AND EXISTS (SELECT 1 FROM local_events e WHERE e.id = ? AND e.topic = ? AND e.scope = ? AND e.source = ? AND e.resultRef = ?)`)
  const reschedule = db.prepare(`UPDATE local_event_deliveries SET reason = ?, due = ?, retries = retries + 1 WHERE ${currentDelivery}`)
  const markHeld = db.prepare(`UPDATE local_event_deliveries SET reason = ?, due = ?, heldUntil = ? WHERE ${currentDelivery}`)
  const releaseHeld = `UPDATE local_event_deliveries SET due = ? WHERE ${HELD} AND due > ?`
  const releaseAll = db.prepare(releaseHeld)
  const releaseTarget = db.prepare(`${releaseHeld} AND sub IN (SELECT id FROM local_event_subscriptions WHERE target = ?)`)
  const readHeldBefore = db.prepare(`SELECT 1 FROM local_event_deliveries WHERE ${HELD} AND rowId < ? AND reason = ?
    AND sub IN (SELECT id FROM local_event_subscriptions WHERE target = ?) LIMIT 1`)
  const markFailed = db.prepare(`UPDATE local_event_deliveries SET state = 'failed', reason = ?, finishedAt = ? WHERE ${currentDelivery}`)
  const recover = db.prepare(`UPDATE local_event_deliveries SET state = 'pending', reason = NULL, finishedAt = NULL,
      retries = retries + 1 WHERE rowId IN (
        SELECT rowId FROM local_event_deliveries WHERE sub = ? AND reason = ? AND retries >= ?
          AND state = 'failed' AND attempt IS NULL AND finishedAt > ?
          AND EXISTS (SELECT 1 FROM local_event_subscriptions WHERE id = sub)
        ORDER BY retries, rowId LIMIT ?
      )`)
  const pruneDeliveries = db.prepare(`
    DELETE FROM local_event_deliveries WHERE rowId IN (
      SELECT rowId FROM local_event_deliveries WHERE finishedAt <= ? ORDER BY finishedAt, rowId LIMIT ?
    )`)
  const pruneOrphans = db.prepare(`
    DELETE FROM local_events WHERE id IN (
      SELECT id FROM local_events WHERE orphanedAt <= ? ORDER BY orphanedAt, id LIMIT ?
    )`)

  /** False when the row changed or settled since it was read. */
  function fail(delivery: Delivery, reason: string): boolean {
    // A startup recovery must not extend retention on every launch. Keep the last original deadline.
    return Boolean(markFailed.run(reason, delivery.retries > MAX_RETRIES ? delivery.due : now(),
      delivery.rowId, delivery.event, delivery.sub, delivery.retries).changes)
  }

  // A crash can leave a recovered row pending past its original deadline. Check before any
  // private read, then again at claim in case the read itself crossed the deadline.
  function expireRecovered(delivery: Delivery): boolean {
    if (delivery.retries <= MAX_RETRIES || delivery.due > now() - retentionMs) return false
    fail(delivery, 'Recovery window expired.')
    return true
  }

  return {
    expireRecovered,

    subscribe({ id, scope, source, topic, target }: Subscription): void {
      transaction(db, () => {
        if (reachesSource.get(target, scope, source)) throw new Error('Subscription would create a cycle')
        insertSubscription.run(id, scope, source, topic, target)
      })
    },

    /** Removes a connection and cancels what it still holds. Returns how many pending deliveries that was. */
    unsubscribe(id: string): number {
      return transaction(db, () => deleteSubscription.run(id).changes ? Number(invalidate.run(now(), id).changes) : 0)
    },

    hasSource(source: string, topic: string) {
      return !!sourceTopic.get(source, topic)
    },

    forScope(scope: string) {
      return scoped.all(scope) as unknown as Subscription[]
    },

    subscription(scope: string, id: string) {
      return byId.get(scope, id) as unknown as Subscription | undefined
    },

    subscriptionHistory(scope: string, id: string) {
      return bySubscription.all(id, scope) as unknown as Delivery[]
    },

    subscribed(id: string): boolean {
      return !!exists.get(id)
    },

    incoming(target: string): number {
      return Number(incoming.get(target)?.n)
    },

    subscriptions(endpoint?: string): Subscription[] {
      return (endpoint === undefined ? listSubscriptions.all() : links.all(endpoint, endpoint)) as unknown as Subscription[]
    },

    publish({ id, scope, source, topic, resultRef }: Event, audience?: readonly Pick<Subscription, 'id' | 'target'>[]): number {
      return transaction(db, () => {
        if (!insertEvent.run(id, scope, source, topic, resultRef).changes) {
          if (!sameEvent.get(id, scope, source, topic, resultRef)) throw new Error('Conflicting event ID')
          return 0
        }
        const due = now()
        // A producer may narrow delivery to the subscriptions approved when work started.
        const allowed = audience ? JSON.stringify(audience) : null
        const count = Number(fanout.run(id, due, scope, source, topic, allowed, allowed).changes)
        if (count) afterCommit(db, wake)
        else markOrphan.run(due, id)
        return count
      })
    },

    pending(limit = BATCH): Delivery[] {
      return readPending.all(now(), nonnegativeInteger(limit, 'limit')) as unknown as Delivery[]
    },

    nextDue(): number | null {
      return (readNextDue.get()?.due as number | undefined) ?? null
    },

    claim(delivery: Delivery, attemptId: string): boolean {
      if (!db.isTransaction) throw new Error('claim requires a caller transaction')
      if (expireRecovered(delivery)) return false
      const at = now()
      return Boolean(markClaimed.run(attemptId, at, delivery.rowId, delivery.event, delivery.sub, delivery.retries, at, delivery.target,
        delivery.event, delivery.topic, delivery.scope, delivery.source, delivery.resultRef).changes)
    },

    defer(delivery: Delivery, reason: string, delayMs: number): void {
      nonnegativeInteger(delayMs, 'delayMs')
      if (delivery.retries >= MAX_RETRIES) fail(delivery, reason)
      else reschedule.run(reason, nonnegativeInteger(now() + delayMs, 'deadline'), delivery.rowId, delivery.event, delivery.sub, delivery.retries)
    },

    /**
     * Keep a delivery pending without spending a retry. It comes due for another check at the next
     * multiple of recheckMs and never later than its deadline. Deliveries held at different times
     * therefore come due together, in enqueue order. The host releases a delivery when the receiver is
     * ready and fails it once the deadline has passed.
     */
    hold(delivery: Delivery, reason: string, deadline: number, recheckMs: number): void {
      if (!Number.isSafeInteger(recheckMs) || recheckMs <= 0) throw new RangeError('recheckMs must be a positive integer')
      const check = (Math.floor(now() / recheckMs) + 1) * recheckMs
      markHeld.run(reason, Math.min(nonnegativeInteger(deadline, 'deadline'), check), deadline,
        delivery.rowId, delivery.event, delivery.sub, delivery.retries)
    },

    /** Make held deliveries due now, for one target or all of them. They keep their row order and deadline. */
    release(target?: string): number {
      const at = now()
      return Number((target === undefined ? releaseAll.run(at, at) : releaseTarget.run(at, at, target)).changes)
    },

    /** Whether an earlier delivery to the same target is held for this reason. One read through the pending index. */
    heldBefore(delivery: Delivery, reason: string): boolean {
      return readHeldBefore.get(delivery.rowId, reason, delivery.target) !== undefined
    },

    fail,

    /** At most one bounded batch per startup, within the original retention window. Never reset the retry count. */
    recoverUnclaimed(sub: string, reason: string): number {
      const at = now()
      return transaction(db, () => {
        const count = Number(recover.run(sub, reason, MAX_RETRIES, at - retentionMs, BATCH).changes)
        if (count) afterCommit(db, wake)
        return count
      })
    },

    history(target: string, limit = BATCH): Delivery[] {
      return readHistory.all(target, nonnegativeInteger(limit, 'limit')) as unknown as Delivery[]
    },

    prune(): number {
      const cutoff = now() - retentionMs
      return transaction(db, () => Number(pruneDeliveries.run(cutoff, BATCH).changes) + Number(pruneOrphans.run(cutoff, BATCH).changes))
    },
  }
}
