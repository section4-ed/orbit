import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { isRecord, isUuid } from '../../../shared/guards'
import { parseJsonObject } from '../../jsonl'
import { stmt } from '../../store/sqlite'
import { trackerWrite, type ScopedWrite } from '../../tickets/trackerWrite'
import { codexHome } from './lockdown'

const broad = '|ticket change'
const tool = 'linear.BulkUpdateIssue'
const notice = 'Codex automatic review denied the tool Bulk update issue in Linear. '
const maxBytes = 8 * 1024 * 1024

// Only an explicit check by the original session reads its own indexed record.
// Scope is derived locally, never supplied by a caller or written over a refusal.
interface Check {
  pending?: Promise<void>
  write?: ScopedWrite
  inspected?: string
  invalidated?: boolean
}
const checks = new WeakMap<DatabaseSync, Map<string, Check>>()

export function priorTicketDecision(db: DatabaseSync, key: string, saved: string) {
  const write = saved === broad && checks.get(db)?.get(key)?.write
  return write ? '|' + write : saved
}

function cache(db: DatabaseSync) {
  let sessions = checks.get(db)
  if (!sessions) checks.set(db, sessions = new Map())
  return sessions
}

export function invalidateTicketDecision(db: DatabaseSync, key: string) {
  // A second denial can have the very same category. Drop even an in-flight
  // result and don't reinterpret a decision made by this running version.
  cache(db).set(key, { invalidated: true })
}

export function checkPriorTicketDecision(db: DatabaseSync, runId: string) {
  const run = stmt(db, `SELECT r.native_ref AS ref FROM runs r JOIN tracker_provider_refusals f
    ON f.session_key = 'codex:' || r.native_ref
    WHERE r.id = ? AND r.provider = 'codex' AND f.operation = ?`).get(runId, broad)
  if (!isUuid(run?.ref)) return
  const key = 'codex:' + run.ref
  const sessions = cache(db)
  const check = sessions.get(key) ?? {}
  if (check.pending || check.write || check.invalidated) return check.pending
  sessions.set(key, check)
  check.pending = verify(db, runId, run.ref, check).catch(() => undefined).then(write => {
    // An invalidation replaces this entry, including while the read is in flight.
    check.write = write
    delete check.pending
  })
  return check.pending
}

async function verify(db: DatabaseSync, runId: string, ref: string, check: Check): Promise<ScopedWrite | undefined> {
  function ownedPath() {
    const owners = stmt(db, "SELECT id FROM runs WHERE provider = 'codex' AND native_ref = ? LIMIT 2").all(ref)
    if (owners.length !== 1 || owners[0]?.id !== runId) return
    const paths = stmt(db, "SELECT path FROM ticket_scans WHERE provider = 'codex' AND native_ref = ? LIMIT 2").all(ref)
    const path = paths[0]?.path
    if (paths.length === 1 && typeof path === 'string' && path.endsWith('-' + ref + '.jsonl')) return path
  }
  const path = ownedPath()
  if (!path) return
  const root = resolve(codexHome(), 'sessions')
  if (!path.startsWith(root + '/') || await realpath(path) !== path) return
  const before = await stat(path)
  if (!before.isFile() || !before.size || before.size > maxBytes) return
  const last = stmt(db, 'SELECT max(seq) AS seq FROM events WHERE run_id = ?').get(runId)
  const signature = [before.dev, before.ino, before.size, before.ctimeMs, last?.seq].join(':')
  if (check.inspected === signature) return
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  let text: string
  try {
    const { size, dev, ino } = await file.stat()
    if (dev !== before.dev || ino !== before.ino || size !== before.size) return
    if (await realpath(path) !== path) return
    const current = await stat(path)
    if (current.dev !== dev || current.ino !== ino || !current.isFile()) return
    const data = Buffer.alloc(size)
    if ((await file.read(data, 0, size, 0)).bytesRead !== size || data[size - 1] !== 10) return
    const after = await stat(path)
    if (after.dev !== dev || after.ino !== ino || after.size !== size || after.ctimeMs !== before.ctimeMs) return
    text = new TextDecoder('utf-8', { fatal: true }).decode(data)
  } finally {
    await file.close()
  }
  if (resolve(codexHome(), 'sessions') !== root || ownedPath() !== path) return
  check.inspected = signature
  const decision = findDecision(text, ref)
  if (!decision) return
  // Older rows de-duplicated denials. Require one owner and one matching
  // review, no manual approvals and a matching successful or denied receipt
  // for every ticket update Orbit started.
  if (stmt(db, 'SELECT 1 FROM pending_requests WHERE run_id = ? LIMIT 1').get(runId)) return
  const denials = stmt(db, `SELECT seq, at, json_extract(payload, '$.message') AS message FROM events
    WHERE run_id = ? AND type = 'notice' AND json_extract(payload, '$.message') LIKE 'Codex automatic review denied%' LIMIT 2`).all(runId)
  const denial = denials[0]
  if (denials.length !== 1 || denial?.message !== notice + decision.reason || typeof denial.at !== 'number' ||
      Math.abs(denial.at - decision.end) > 1000) return
  const start = stmt(db, `SELECT seq, json_extract(payload, '$.turnId') AS id FROM events
    WHERE run_id = ? AND type = 'turn.started' AND seq < ? ORDER BY seq DESC LIMIT 1`).get(runId, denial.seq!)
  const end = stmt(db, `SELECT json_extract(payload, '$.turnId') AS id FROM events
    WHERE run_id = ? AND type = 'turn.completed' AND seq > ? ORDER BY seq LIMIT 1`).get(runId, denial.seq!)
  if (start?.id !== decision.turn || end?.id !== decision.turn) return
  const calls = stmt(db, `SELECT seq, json_extract(payload, '$.itemId') AS id, json_extract(payload, '$.name') AS name, at
    FROM events WHERE run_id = ? AND type = 'tool.started'`).all(runId)
  for (const call of calls) {
    const op = trackerWrite(call.name)
    if (op === 'unmapped') return
    if (op !== 'ticket change' && op !== 'ticket save') continue
    if (typeof call.id !== 'string' || typeof call.at !== 'number') return
    const receipt = decision.calls.get(call.id)
    if (!receipt || call.name !== 'codex_apps.' + receipt.tool || Math.abs(call.at - receipt.at) > 1000) return
    decision.calls.delete(call.id)
    if (call.id === decision.id && (Number(call.seq) <= Number(start.seq) || Number(call.seq) >= Number(denial.seq))) return
  }
  if (decision.calls.size) return
  return decision.write
}

function findDecision(text: string, ref: string) {
  const calls = new Map<string, { tool: string; at: number }>()
  let found: { id: string; end: number; reason: string; write: ScopedWrite; turn: string } | undefined
  let completed = false
  let ordinal = 0
  let turn: string | undefined
  for (const line of text.trimEnd().split('\n')) {
    const row = parseJsonObject<Record<string, unknown>>(line)
    if (!row || row.ordinal !== ordinal++ || !isRecord(row.payload)) return
    const p = row.payload
    if (row.ordinal === 0) {
      if (row.type !== 'session_meta' || p.id !== ref || p.session_id !== ref || p.originator !== 'orbit') return
      continue
    }
    if (row.type === 'session_meta') return
    if (row.type !== 'event_msg') continue
    if (p.type === 'task_started') {
      if (turn || !isUuid(p.turn_id)) return
      turn = p.turn_id
    }
    if (p.type === 'task_complete' || p.type === 'turn_aborted') {
      if (!turn || p.turn_id !== turn) return
      if (found?.turn === turn) completed = p.type === 'task_complete'
      turn = undefined
    }
    if (p.type !== 'item_completed' || !isRecord(p.item) || p.item.type !== 'McpToolCall') continue
    const item = p.item
    const op = trackerWrite(item.tool, { server: item.server, connector: item.appName })
    if (op === 'unmapped') return
    if (op !== 'ticket change' && op !== 'ticket save') continue
    if (!turn || p.turn_id !== turn || p.thread_id !== ref || item.server !== 'codex_apps' ||
        (item.tool !== tool && item.tool !== 'linear.UpdateIssue') ||
        item.appName !== 'Linear' || item.readOnlyHint !== false || typeof item.id !== 'string' || !item.id || calls.has(item.id)) return
    // Orbit timestamps delivery and Codex timestamps execution. Allow the
    // existing dispatch skew between them, never reversed provider events.
    if (typeof p.started_at_ms !== 'number' || typeof p.completed_at_ms !== 'number' ||
        p.completed_at_ms < p.started_at_ms) return
    calls.set(item.id, { tool: item.tool, at: p.started_at_ms })
    if (item.status === 'completed' && isRecord(item.result) && item.result.isError === false && !item.error) continue
    if (item.tool !== tool || found || item.status !== 'failed' || item.result || !isRecord(item.error) ||
        typeof item.error.message !== 'string') return
    const raw = /^This action was rejected due to unacceptable risk\.\nReason: (.+?)\nDo not bypass this rejection through a workaround or indirect execution\./s.exec(item.error.message)?.[1]
    const reason = raw?.replace(/\s+/g, ' ').trim()
    if (!reason || reason.length > 800 || /\[redacted\]|\[attachment omitted\]|…$/i.test(reason)) return
    const write = trackerWrite(tool, { input: item.arguments })
    if (!write?.startsWith('ticket status change:')) return
    found = { id: item.id, end: p.completed_at_ms, reason, write: write as ScopedWrite, turn }
  }
  return found && completed ? { ...found, calls } : undefined
}
