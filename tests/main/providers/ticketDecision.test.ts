// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { macOSBlocks } from '../../../src/main/folderGrant'
import { directoryKey } from '../../../src/main/paths'
import { sessionToolHandlers } from '../../../src/main/sessionTools/tools'
import { TurnWaits } from '../../../src/main/sessionTools/waits'
import { FakeAdapter } from '../../../src/main/providers/fake'
import { RunSupervisor } from '../../../src/main/supervisor'
import { openDb } from '../../../src/main/store/db'
import { appendEvent, createRun } from '../../../src/main/store/runs'
import { setSetting } from '../../../src/main/store/settings'
import { codexTrackerGuidance, projectIdentity, recordTrackerRefusal, saveTrackerPolicy } from '../../../src/main/tickets/policy'

const opened = vi.hoisted(() => vi.fn())
vi.mock('node:fs/promises', async actual => {
  const fs = await actual<typeof import('node:fs/promises')>()
  return { ...fs, open: (...args: Parameters<typeof fs.open>) => { opened(args[0]); return fs.open(...args) } }
})

let home: string
let db: ReturnType<typeof openDb>
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'decision-')))
  vi.stubEnv('CODEX_HOME', home)
  vi.stubEnv('ORBIT_HOME', join(home, 'orbit'))
  db = openDb(':memory:')
})
afterEach(() => {
  db.close()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

function fixture() {
  const ref = randomUUID()
  const turn = randomUUID()
  const issues = Array.from({ length: 31 }, () => ({ id: randomUUID() }))
  const folder = join(home, 'demo')
  mkdirSync(folder)
  const run = createRun(db, { folder, nativeRef: ref, provider: 'codex', status: 'idle', model: 'demo', instruction: 'Test', effort: null, permissionProfile: 'auto' })
  db.prepare('INSERT INTO tracker_run_folders VALUES (?, ?)').run(run.id, directoryKey(statSync(folder, { bigint: true })))
  saveTrackerPolicy(db, { folder }, { destination: { kind: 'Linear', name: 'Demo' }, rules: {} }, projectIdentity(folder)!)
  setSetting(db, 'tickets.mode', 'automatic')
  db.prepare('INSERT INTO tracker_provider_refusals VALUES (?, ?)').run('codex:' + ref, '|ticket change')
  const reason = 'The proposed batch lacks verification.'
  const message = 'Codex automatic review denied the tool Bulk update issue in Linear. ' + reason
  const name = 'codex_apps.linear.BulkUpdateIssue'
  appendEvent(db, run.id, { type: 'turn.started', turnId: turn })
  for (const itemId of ['first', 'second']) appendEvent(db, run.id, { type: 'tool.started', name, itemId, summary: '' })
  appendEvent(db, run.id, { type: 'notice', message })
  appendEvent(db, run.id, { type: 'turn.completed', turnId: turn })
  const now = Date.now()
  const item = { type: 'McpToolCall', server: 'codex_apps', tool: 'linear.BulkUpdateIssue', appName: 'Linear', readOnlyHint: false }
  const call = { type: 'item_completed', thread_id: ref, turn_id: turn, started_at_ms: now, completed_at_ms: now }
  const failed = { ...item, id: 'second', arguments: { issues, state: { name: 'Done' } }, status: 'failed',
    error: { message: 'This action was rejected due to unacceptable risk.\nReason: ' + reason.replace('batch ', 'batch\n  ') + '\nDo not bypass this rejection through a workaround or indirect execution.' } }
  const aborted = randomUUID()
  const rows = [
    { id: ref, session_id: ref, originator: 'orbit' },
    { type: 'task_started', turn_id: aborted },
    { type: 'turn_aborted', turn_id: aborted },
    { type: 'task_started', turn_id: turn },
    { ...call, item: { ...item, id: 'first', status: 'completed', result: { isError: false } } },
    { ...call, item: failed },
    { type: 'task_complete', turn_id: turn },
  ]
  mkdirSync(join(home, 'sessions'))
  const path = join(home, 'sessions', 'rollout-example-' + ref + '.jsonl')
  db.prepare("INSERT INTO ticket_scans(provider, native_ref, path, scanned_to, scanned_at) VALUES ('codex', ?, ?, 0, 0)").run(ref, path)
  const save = () => writeFileSync(path, rows.map((payload, ordinal) => JSON.stringify({ ordinal, type: ordinal ? 'event_msg' : 'session_meta', payload })).join('\n') + '\n')
  const adapters = { claude: new FakeAdapter('claude'), codex: new FakeAdapter('codex'), gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot'), dot: new FakeAdapter('dot') }
  const supervisor = new RunSupervisor(db, adapters, () => {})
  const tools = sessionToolHandlers({ db, supervisor, home, sources: [], folderChecks: macOSBlocks(async () => {}) }, async () => {}, new TurnWaits(db, () => false))
  opened.mockClear()
  return { check: (ids?: string[]) => tools.trackerPolicy!(run.id, ids), run, ref, issues, failed, rows, save, message }
}

it('checks the original bulk refusal once on demand and preserves its scope without rewriting history', async () => {
  const { check, run, ref, issues, save } = fixture()
  save()
  expect(codexTrackerGuidance(db, ref, run.id)).not.toContain('Update tickets')
  expect(opened).not.toHaveBeenCalled()
  const unrelated = randomUUID()
  const [same, other] = await Promise.all([check([issues[30]!.id, unrelated]), check([unrelated])])
  expect(same).toContain('Update tickets')
  expect(same).toContain('only if the user explicitly requested it')
  expect(same).toContain('Search only there, including completed projects')
  expect(same).toContain('Reuse a clear match')
  expect(same).toContain('Moving tickets requires update permission')
  expect(same).not.toContain('Never create or delete a project')
  expect(same).not.toContain('Complete tickets')
  expect(other).toContain('Complete tickets')
  expect(other).not.toContain(issues[0]!.id)
  expect(await check()).toContain('linearIssueIds')
  expect(db.prepare('SELECT operation FROM tracker_provider_refusals').get()?.operation).toBe('|ticket change')
  expect(opened).toHaveBeenCalledTimes(1)
  recordTrackerRefusal(db, 'codex', ref, 'ticket change')
  expect(await check([unrelated])).not.toMatch(/Update tickets|Complete tickets|only if the user explicitly requested it/)
  expect(opened).toHaveBeenCalledTimes(1)
})

it.each([true, false])('checks a later single edit on restart (ordered timestamps %s)', async ordered => {
  const { check, run, rows, save, issues } = fixture()
  const turn = randomUUID()
  const id = 'later'
  appendEvent(db, run.id, { type: 'turn.started', turnId: turn })
  appendEvent(db, run.id, { type: 'tool.started', name: 'codex_apps.linear.UpdateIssue', itemId: id, summary: '' })
  appendEvent(db, run.id, { type: 'turn.completed', turnId: turn })
  const first = rows[4]!
  if (!('item' in first)) throw new Error('Missing fixture receipt')
  const now = Date.now()
  rows.push({ type: 'task_started', turn_id: turn },
    { ...first, turn_id: turn, started_at_ms: now, completed_at_ms: ordered ? now : now - 1, item: { ...first.item, tool: 'linear.UpdateIssue', id } },
    { type: 'task_complete', turn_id: turn })
  save()
  const guidance = await check([issues[0]!.id])
  if (ordered) expect(guidance).toContain('only if the user explicitly requested it')
  else expect(guidance).toContain('Never create or delete a project')
  expect(guidance).not.toContain('Complete tickets')
})

it('rechecks a missing record on a later explicit request', async () => {
  const { check, save } = fixture()
  expect(await check()).not.toContain('Update tickets')
  save()
  expect(await check()).toContain('Update tickets')
})

it.each(['unmapped start', 'unmapped receipt', 'conflicting receipt', 'different item', 'different turn', 'different reason', 'second denial', 'missing receipt', 'mixed edit', 'unfinished turn', 'wrong session', 'old bare record', 'new refusal during read'])(
  'keeps an uncertain refusal broad with %s', async kind => {
    const { check, run, ref, failed, rows, save, message } = fixture()
    if (kind === 'unmapped start') {
      db.prepare(`UPDATE events SET payload = json_set(payload, '$.name', 'codex_apps.linear.UpdateIssueLabels')
        WHERE type = 'tool.started' AND json_extract(payload, '$.itemId') = 'first'`).run()
      rows.splice(4, 1)
    }
    if (kind === 'unmapped receipt') {
      db.prepare(`DELETE FROM events WHERE type = 'tool.started' AND json_extract(payload, '$.itemId') = 'first'`).run()
      const first = rows[4]!
      if ('item' in first) first.item.tool = 'linear.UpdateIssueLabels'
    }
    if (kind === 'conflicting receipt') db.prepare(`UPDATE events SET payload = json_set(payload, '$.name', 'codex_apps.linear.UpdateIssue')
      WHERE type = 'tool.started' AND json_extract(payload, '$.itemId') = 'first'`).run()
    if (kind === 'different turn') {
      const foreign = randomUUID()
      for (const row of rows.slice(3)) if ('turn_id' in row) row.turn_id = foreign
    }
    if (kind === 'different item') failed.id = 'other'
    if (kind === 'different reason') failed.error.message = failed.error.message.replace('batch', 'request')
    if (kind === 'second denial') appendEvent(db, run.id, { type: 'notice', message })
    if (kind === 'missing receipt') rows.splice(4, 1)
    if (kind === 'mixed edit') Object.assign(failed.arguments, { title: 'Edit' })
    if (kind === 'unfinished turn') rows.pop()
    if (kind === 'wrong session') Object.assign(rows[0]!, { id: randomUUID() })
    if (kind === 'old bare record') db.prepare("UPDATE tracker_provider_refusals SET operation='ticket change'").run()
    save()
    const reading = check([randomUUID()])
    if (kind === 'new refusal during read') recordTrackerRefusal(db, 'codex', ref, 'ticket change')
    expect(await reading).not.toMatch(/Update tickets|Complete tickets/)
    if (kind === 'old bare record') expect(opened).not.toHaveBeenCalled()
    if (kind === 'different reason') {
      expect(await check()).not.toContain('Update tickets')
      expect(opened).toHaveBeenCalledTimes(1)
    }
  })
