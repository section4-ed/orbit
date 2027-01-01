// @vitest-environment node
import { StatementSync, type DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import { boardProjection } from '../../src/main/boardProjection'
import { runRows, type BoardRowOptions } from '../../src/main/outside/file'
import { openDb } from '../../src/main/store/db'
import { answerPending, openPending } from '../../src/main/store/runs'
import { sessionPlacement } from '../../src/shared/outside'

function session(db: DatabaseSync, id: string, managed = true) {
  db.prepare(`INSERT INTO runs (id, instruction, provider, native_ref, status, folder, started_at, started_by_managed_agent)
    VALUES (?, 'Review the field guide', 'codex', ?, 'idle', '/sample', ?, ?)`).run(id, 'native-' + id, Date.now(), Number(managed))
}

function review(db: DatabaseSync, root: string, runId: string, decision: string | null = null) {
  db.prepare(`INSERT OR IGNORE INTO managed_workflows (id, name, reviewer, definition)
    VALUES ('field-guide', 'Field guide', 'reviewer', '{}')`).run()
  db.prepare(`INSERT INTO workflow_reviews (workflow_id, root, run_id, decision, snapshot)
    VALUES ('field-guide', ?, ?, ?, '{}')`).run(root, runId, decision)
}

it('looks up pending decisions once for the changed managed runs and retains the flag in the board projection', () => {
  const db = openDb(':memory:')
  onTestFinished(() => db.close())
  session(db, 'reviewer')
  session(db, 'earlier-step')
  session(db, 'unrelated-reviewer')
  session(db, 'ordinary', false)
  review(db, 'old', 'earlier-step', 'Decline')
  review(db, 'unrelated', 'unrelated-reviewer')
  const board = boardProjection(db, () => ({}))
  const unrelated = board.read().find(row => row.id === 'unrelated-reviewer')
  expect(unrelated?.workflowDecision).toBe(true)

  const all = vi.spyOn(StatementSync.prototype, 'all')
  onTestFinished(() => all.mockRestore())
  const reads = () => all.mock.calls.filter((_, i) => (all.mock.contexts[i] as StatementSync).sourceSQL.includes('FROM workflow_reviews'))

  board.changed({ kind: 'sessions', runIds: ['ordinary'] })
  board.read()
  expect(reads()).toHaveLength(1)
  expect(JSON.parse(String(reads()[0]![0]))).toEqual(['ordinary'])
  all.mockClear()

  review(db, 'new', 'reviewer')
  review(db, 'second', 'reviewer')
  board.changed({ kind: 'sessions', runIds: ['reviewer', 'earlier-step', 'ordinary'] })
  const rows = board.read()
  expect(reads()).toHaveLength(1)
  expect(JSON.parse(String(reads()[0]![0])).sort()).toEqual(['earlier-step', 'ordinary', 'reviewer'])

  const reviewer = rows.find(row => row.id === 'reviewer')!
  expect(reviewer).toMatchObject({ needsYou: true, waitingReason: 'question', workflowDecision: true })
  expect(sessionPlacement({ ...reviewer, markedDoneAt: new Date().toISOString() }, Date.now() + 90 * 86_400_000)?.column).toBe('needs_you')
  expect(reviewer).not.toHaveProperty('approval')
  expect(reviewer).not.toHaveProperty('hasBlockers')
  expect(sessionPlacement(reviewer, Date.now())).toMatchObject({ column: 'needs_you', reason: 'question' })
  expect(rows.find(row => row.id === 'earlier-step')?.workflowDecision).toBeUndefined()
  expect(rows.find(row => row.id === 'unrelated-reviewer')).toBe(unrelated)
  expect(board.home().entries.find(entry => entry.row.id === 'reviewer')?.row.workflowDecision).toBe(true)
  expect(reads()).toHaveLength(1)

  db.prepare("UPDATE workflow_reviews SET decision = 'Not now' WHERE run_id = ?").run('reviewer')
  board.changed({ kind: 'sessions', runIds: ['reviewer'] })
  expect(board.read().find(row => row.id === 'reviewer')).toMatchObject({ needsYou: false })
  expect(board.read().find(row => row.id === 'reviewer')?.workflowDecision).toBeUndefined()
  expect(reads()).toHaveLength(2)
})

it('restores the verified review when the reviewer outbox clears', () => {
  const db = openDb(':memory:')
  onTestFinished(() => db.close())
  session(db, 'reviewer')
  review(db, 'held', 'reviewer')
  db.prepare("INSERT INTO outbox (kind, key, message, created_at) VALUES ('run', 'reviewer', '{}', ?)").run(Date.now())
  const read = () => runRows(db, '', [], { placementOnly: true })[0]!
  expect(read().workflowDecision).toBeUndefined()
  db.prepare("DELETE FROM outbox WHERE key='reviewer'").run()
  expect(read().workflowDecision).toBe(true)
})

it('keeps real provider and held approvals ahead of the workflow question', () => {
  const db = openDb(':memory:')
  onTestFinished(() => db.close())
  session(db, 'reviewer')
  review(db, 'new', 'reviewer')
  const pending = openPending(db, 'reviewer', { kind: 'approval', providerRequestId: 'permission', prompt: {} })
  const read = (approvalFor?: BoardRowOptions['approvalFor']) =>
    runRows(db, '', [], { placementOnly: true, approvalFor })[0]!

  expect(read()).toMatchObject({
    workflowDecision: true, waitingReason: 'approval', approval: { source: 'pending', id: pending.id },
  })
  answerPending(db, pending.id)
  expect(read(() => ({ id: 'held', cut: null, expandable: false }))).toMatchObject({
    workflowDecision: true, waitingReason: 'approval', approval: { source: 'outside', id: 'held' },
  })
  const row = read()
  expect(row).toMatchObject({ workflowDecision: true, waitingReason: 'question' })
  expect(row).not.toHaveProperty('approval')
})
