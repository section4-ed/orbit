# Local events

`@orbit/events` is a private TypeScript package for Node 24 and `node:sqlite`. Pass an open `DatabaseSync` to `createEventBus({ db, transaction, afterCommit, wake, now, retentionMs })`. Initialization creates the package's tables, indexes and trigger idempotently. The host owns the connection and its schema version.

The two host callbacks are `transaction(db, fn)` and `afterCommit(db, fn)`. Nested calls to `transaction` join the caller's transaction. `afterCommit` runs its callback only after the outermost commit and discards it on rollback. The host can commit a source result and its `publish` call together, then drain deliveries when `wake` runs. The package uses no timers. The host checks `nextDue()` on startup and after draining or deferring work, and can set one alarm for that absolute time in milliseconds. `now` defaults to `Date.now`.

## Subscriptions and publishing

- `subscribe({ id, scope, source, topic, target })` creates an edge. Subscription IDs are unique. The combination of scope, source, topic and target is also unique. A cycle within one scope is rejected, including self-edges and paths across topics.
- `subscriptions(endpoint?)` lists current edges in ID order, optionally restricted to one endpoint. `subscribed(id)` checks a live grant. `incoming(target)` counts its sources. `unsubscribe(id)` removes the edge and immediately marks its queued deliveries failed with reason `unsubscribed`. A missing ID has no effect.
- `publish({ id, scope, source, topic, resultRef }, audience?)` optionally narrows delivery to subscription ID and target pairs present at the start of work. It enqueues for exact scope, source and topic matches in the same transaction and returns the number of new deliveries. A retained ID with identical fields returns zero. Changing any field for that ID throws. Publications with zero matches are recorded as well. Only a publication with new deliveries registers a wake.

## Delivery lifecycle

- `pending(limit = 100)` returns due deliveries ordered by due time, oldest enqueue first for ties. `nextDue()` returns the earliest pending due time, or `null`.
- Pass a delivery read from the bus to `claim(delivery, attemptId)` inside the same caller transaction that creates the attempt. It returns `true` for a current, due delivery and records the attempt ID in the terminal `claimed` state. A competing or stale claim returns `false`. Rollback restores the pending delivery alongside the attempt write.
- `defer(delivery, reason, delayMs)` reschedules a current pending delivery for `now() + delayMs`. It permits three reschedules. The fourth deferral makes the delivery terminally `failed` with the supplied reason. `fail(delivery, reason)` fails a current pending delivery immediately. Stale snapshots have no effect. Delays are nonnegative integer milliseconds. The host rearms its alarm after a deferral.
- `history(target, limit = 100)` shows pending and terminal deliveries in newest enqueue order, including deliveries from removed subscriptions. A delivery includes its event, subscription, routing fields and result reference, `state`, `attempt`, `reason`, `due`, `retries`, `finishedAt` and `rowId`. Use `rowId` and `retries` as opaque snapshot identifiers.
- `prune()` removes up to 100 terminal deliveries per call once they reach `retentionMs` in age. It also removes up to 100 eligible event receipts and returns the total number of deliveries and receipts removed. An event ID stays reserved while any of its deliveries exist and until its receipt is pruned. Unmatched receipts reach eligibility `retentionMs` after publication. Retention defaults to seven days. Pending deliveries are retained until they become terminal.
