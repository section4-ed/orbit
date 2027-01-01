import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { sessionCardKey } from '../../shared/board'
import { NIGHT_GROUP_ID } from '../../shared/shifts'
import type { Provider } from '../../shared/types'
import { ensurePrivateDir } from '../fsAtomic'
import { dbPath, orbitHome } from '../paths'
import { migrateHoursCandidates } from './agentTurns'
import { dropEventSourceIndex, installEventSourceIndex } from './eventSourceIndex'
import { installFolderIndex } from './folderIndex'
import { dropCard } from './board'
import { prepareScopedMessageIndex } from './messageIndex'
import { OBSERVE_ORDER } from './observeOrder'
import { indexPluginReferences } from './pluginReferences'
import { getSetting, HOURS_WAITS_SINCE, setSetting } from './settings'
import schema from './schema.sql?raw'
import { hasTable, transaction } from './sqlite'

// Keep the store's existing entry points. Modules used by migrations import the primitives directly.
export { afterCommit, groupBy, hasTable, iso, onRollback, sqlList, stmt, transaction } from './sqlite'

/**
 * Run columns added after plan 1 shipped the runs table; CREATE TABLE IF NOT EXISTS never adds them to an existing
 * database. Tables new since then are created whole from schema.sql, the source of truth.
 */
const ADDED_RUN_COLUMNS: { column: string; decl: string }[] = [
  { column: 'started_by_managed_agent', decl: 'INTEGER NOT NULL DEFAULT 0' },
  { column: 'generated_title', decl: 'TEXT' },
  { column: 'recovery_checked_at', decl: 'INTEGER' },
  { column: 'followups_through', decl: 'TEXT' },
  { column: 'managed_result', decl: 'TEXT' },
  { column: 'managed_personal', decl: 'INTEGER NOT NULL DEFAULT 0' },
  { column: 'done_at', decl: 'INTEGER' },
  { column: 'done_revision', decl: 'INTEGER NOT NULL DEFAULT 0' },
  { column: 'parent_ref', decl: 'TEXT' },
  { column: 'agent_started', decl: 'INTEGER NOT NULL DEFAULT 0' },
  { column: 'waits_on_you_at', decl: 'INTEGER' },
  { column: 'fast', decl: 'INTEGER NOT NULL DEFAULT 0' },
  { column: 'fast_known', decl: 'INTEGER NOT NULL DEFAULT 0' },
  { column: 'keeper_state', decl: 'TEXT' },
  { column: 'keeper_lines', decl: 'TEXT' },
  { column: 'stopping_at', decl: 'INTEGER' },
  { column: 'stop_shortfall', decl: 'TEXT' },
  { column: 'extra_folders', decl: 'TEXT' },
  { column: 'tools', decl: 'TEXT' },
]

const ADDED_EXTERNAL_COLUMNS: { column: string; decl: string }[] = [
  { column: 'started_in', decl: 'TEXT' },
  { column: 'last_turn', decl: 'TEXT' },
  { column: 'record_activity_at', decl: 'INTEGER' },
  { column: 'imported_through', decl: 'INTEGER' },
  { column: 'driven_at', decl: 'INTEGER' },
  { column: 'record_sig', decl: 'TEXT' },
  { column: 'session_started_at', decl: 'INTEGER' },
  { column: 'desktop_session_id', decl: 'TEXT' },
  { column: 'awaiting_user', decl: 'INTEGER' },
  { column: 'desktop_awaiting', decl: 'INTEGER' },
  { column: 'waits_on_you', decl: 'INTEGER' },
  { column: 'waiting_judged_at', decl: 'INTEGER' },
  { column: 'waiting_turn_id', decl: 'TEXT' },
  { column: 'seen_at', decl: 'INTEGER' },
  { column: 'marked_done_at', decl: 'INTEGER' },
  { column: 'followups_through', decl: 'TEXT' },
  { column: 'parent_ref', decl: 'TEXT' },
  { column: 'agent_started', decl: 'INTEGER NOT NULL DEFAULT 0' },
  { column: 'desktop_running', decl: 'INTEGER' },
  { column: 'background_job_list', decl: 'TEXT' },
  { column: 'session_step', decl: 'TEXT' },
]

/** The table's column names; none for a table it does not have. */
const columnNames = (db: DatabaseSync, table: string): Set<string> =>
  new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name))

/** Adds each column the table lacks; CREATE TABLE IF NOT EXISTS never adds columns to a table that already exists. */
function addMissingColumns(db: DatabaseSync, table: string, columns: { column: string; decl: string }[]): void {
  const have = columnNames(db, table)
  for (const { column, decl } of columns) {
    if (!have.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`)
  }
}

/** Drops each of the table's columns it still has. */
function dropColumns(db: DatabaseSync, table: string, columns: string[]): void {
  const have = columnNames(db, table)
  for (const column of columns) if (have.has(column)) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`)
}

/** The goal-era tables, each before any table it references. */
const GOAL_ERA_TABLES = ['handoffs', 'comparisons', 'artifact_versions', 'artifacts', 'decisions', 'steps', 'goals']

/**
 * Before goal-era data is dropped, a copy of the whole database as it stands, once, in the data root's backups folder:
 * nothing is lost for good. A database with no file (in memory) has nothing to copy.
 */
function snapshotBeforeGoalRemoval(db: DatabaseSync): void {
  const main = (db.prepare('PRAGMA database_list').all() as { name: string; file: string }[]).find((d) => d.name === 'main')
  if (!main?.file) return
  const folder = join(dirname(main.file), 'backups')
  const target = join(folder, 'orbit-before-goal-removal.db')
  if (existsSync(target)) return
  mkdirSync(folder, { recursive: true })
  db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`)
}

/**
 * Takes out what goals left in a database made before they were removed: their tables, the
 * goal_id columns, the run columns only goals wrote, and steps (a goal's units of work, one run each), whose
 * instruction moves onto its run. A run that was in a goal stays, as a session on the board: done when its goal was
 * done or it was a second opinion or review (which answered other runs), and waiting on no one, as Chad may have moved
 * past its question in the goal. It runs before the schema is applied, and drops the search view and triggers first
 * (the schema recreates them): SQLite refuses to drop a column a view or trigger names. The database is copied first
 * (snapshotBeforeGoalRemoval), then changed in one transaction; a database without goals has nothing to take out.
 */
function dropGoalEra(db: DatabaseSync): void {
  if (!hasTable(db, 'goals')) return
  snapshotBeforeGoalRemoval(db)
  transaction(db, () => {
    const runColumns = columnNames(db, 'runs')
    const now = Date.now()
    if (runColumns.has('goal_id') && runColumns.has('done_at')) {
      db.prepare(`UPDATE runs SET done_at = (SELECT g.done_at FROM goals g WHERE g.id = runs.goal_id)
        WHERE done_at IS NULL AND goal_id IN (SELECT id FROM goals WHERE done_at IS NOT NULL) AND status NOT IN ('starting', 'running')`).run()
    }
    if (runColumns.has('step_id') && runColumns.has('done_at') && columnNames(db, 'steps').has('action')) {
      db.prepare(`UPDATE runs SET done_at = ? WHERE done_at IS NULL AND status NOT IN ('starting', 'running')
        AND step_id IN (SELECT id FROM steps WHERE action IN ('second_opinion', 'review'))`).run(now)
    }
    const inGoal = ['goal_id', 'former_goal_id'].filter((c) => runColumns.has(c)).map((c) => `${c} IS NOT NULL`).join(' OR ')
    if (inGoal && runColumns.has('waits_on_you_at')) db.exec(`UPDATE runs SET waits_on_you_at = NULL WHERE ${inGoal}`)
    if (inGoal && columnNames(db, 'external_sessions').has('waits_on_you')) {
      db.exec(`UPDATE external_sessions SET waits_on_you = 0 WHERE waits_on_you = 1 AND run_id IN (SELECT id FROM runs WHERE ${inGoal})`)
    }
    const searchTriggers = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND (name GLOB 'search_*' OR name GLOB 'session_search_*')")
      .all() as { name: string }[]
    for (const { name } of searchTriggers) db.exec(`DROP TRIGGER "${name}"`)
    db.exec('DROP VIEW IF EXISTS session_search_rows')
    // The goal search index's own view and tables, on a database with the original goal index.
    db.exec('DROP VIEW IF EXISTS search_rows')
    db.exec('DROP TABLE IF EXISTS search_fts')
    db.exec('DROP TABLE IF EXISTS search_index')
    // Indexes on the run columns that go: SQLite refuses to drop an indexed column.
    for (const index of ['idx_runs_goal', 'idx_runs_goal_line', 'idx_runs_step']) db.exec(`DROP INDEX IF EXISTS ${index}`)
    if (hasTable(db, 'steps')) {
      addMissingColumns(db, 'runs', [{ column: 'instruction', decl: "TEXT NOT NULL DEFAULT ''" }])
      db.exec("UPDATE runs SET instruction = coalesce((SELECT s.instruction FROM steps s WHERE s.id = runs.step_id), '')")
    }
    dropColumns(db, 'runs', ['step_id', 'goal_id', 'former_goal_id', 'update_line', 'files_truncated', 'artifacts_scanned_at', 'artifacts_scanned_seq'])
    dropColumns(db, 'todos', ['goal_id'])
    dropColumns(db, 'todo_inputs', ['goal_id'])
    // waiting_turn_ended_at only served the rule that settled a question once a later step started in its goal.
    dropColumns(db, 'external_sessions', ['suggested_goal_id', 'suggestion_source', 'suggestion_tried_at', 'waiting_turn_ended_at'])
    for (const table of GOAL_ERA_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`)
    // A goal's pin names no card (a board_cards row with neither a group nor a pin is removed).
    if (hasTable(db, 'board_cards')) db.exec("DELETE FROM board_cards WHERE card_key LIKE 'goal:%'")
  })
}

/**
 * Takes out what Claude Cowork support left in a database made while Orbit had it (removed 2026-12-09): the
 * sessions listed from Cowork (started_in 'cowork') and the column that pointed a converted one at the run continuing
 * it. Each such session leaves the board as a dismissed one does (dropCard: out of its group, unpinned) and its row is
 * deleted; one filed as a run keeps its row and card, which are the run's, now marked started in Claude. The runs those
 * sessions were continued as are ordinary Claude Code runs and stay. It runs last in migrate, on the current schema,
 * since it calls into the board (dropCard). A database without that column has nothing to take out, so this runs once.
 */
function dropCoworkEra(db: DatabaseSync): void {
  if (!hasTable(db, 'external_sessions') || !columnNames(db, 'external_sessions').has('continued_run_id')) return
  transaction(db, () => {
    const rows = db.prepare("SELECT provider, native_ref, state FROM external_sessions WHERE started_in = 'cowork'").all() as {
      provider: Provider
      native_ref: string
      state: string
    }[]
    for (const r of rows) if (r.state !== 'filed') dropCard(db, sessionCardKey(r.provider, r.native_ref))
    db.exec("DELETE FROM external_sessions WHERE started_in = 'cowork' AND state != 'filed'")
    db.exec("UPDATE external_sessions SET started_in = 'claude' WHERE started_in = 'cowork'")
    dropColumns(db, 'external_sessions', ['continued_run_id'])
  })
}

/** The first Shifts' tables, each before any table it references. */
const SHIFTS_V1_TABLES = ['shift_verifications', 'shift_decisions', 'shift_reports', 'shift_attempts', 'shift_items', 'shifts']

/**
 * Takes out what the first Shifts left (replaced on 2026-12-10): its tables, whose shift_items has
 * another shape than today's, and the runs column that marked a contained worker. Pre-launch, so nothing is carried
 * over: the sessions its workers ran stay as ordinary sessions. It runs before the schema is applied, which would
 * otherwise keep the old shift_items and fail on its new indexes. A database without the old `shifts` table has
 * nothing to take out, so this runs once.
 */
function dropShiftsV1(db: DatabaseSync): void {
  if (!columnNames(db, 'shifts').has('brief')) return
  transaction(db, () => {
    for (const table of SHIFTS_V1_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`)
    dropColumns(db, 'runs', ['execution'])
  })
}

/**
 * A workflow saved without rules before every workflow owned its connections traced its runs through delivery
 * receipts. Each one adopts the subscriptions it names as its own connections, in its saved order, and from then on
 * records its steps. It keeps its ID, name, project, agents and decisions. Where two of them name one subscription the
 * older keeps it and the other stays unavailable. One statement reads only workflows with neither rules nor a
 * connection and no run history, so a converted database has nothing left to adopt. The runs an adopted workflow had
 * under way are recorded with it, in the same transaction.
 */
function adoptWorkflowConnections(db: DatabaseSync): void {
  transaction(db, () => {
    const { changes, lastInsertRowid } = db.prepare(`INSERT OR IGNORE INTO workflow_edges (sub, workflow_id, source, target)
      SELECT edge.value, w.id, edge.key, edge.key + 1
      FROM managed_workflows w, json_each(w.definition, '$.subscriptions') edge
      WHERE json_extract(w.definition, '$.policy') IS NULL
        AND NOT EXISTS (SELECT 1 FROM workflow_edges WHERE workflow_id = w.id) AND w.archived_at IS NULL
      ORDER BY json_extract(w.definition, '$.createdAt'), w.rowid, edge.key`).run()
    // Each new row takes the next row ID, so the connections adopted now are the rows past those already there.
    if (changes && hasTable(db, 'local_event_deliveries')) recordAdoptedRuns(db, Number(lastInsertRowid) - Number(changes))
  })
}

/** Set once the decisions of a database are in today's choices. */
const WORKFLOW_CHOICES = 'workflows.choices'

/**
 * Rewrites decisions recorded as Pursue, Defer or Decline into today's choices, in place, once. Pursue becomes
 * Approve. A deferred run is open again, set aside with Not now, and each note saved with a deferral stays in its
 * history without a choice. A trial outcome becomes the result. The marker is written with the rewrite, so a later
 * launch reads one setting and leaves the decisions alone.
 */
function renameWorkflowChoices(db: DatabaseSync): void {
  if (getSetting(db, WORKFLOW_CHOICES)) return
  transaction(db, () => {
    db.prepare(`UPDATE workflow_reviews SET
      decision = CASE decision WHEN 'Pursue' THEN 'Approve' WHEN 'Defer' THEN 'Not now' ELSE decision END,
      snapshot = json_patch(snapshot, json_object(
        'decision', CASE decision WHEN 'Pursue' THEN 'Approve' WHEN 'Defer' THEN NULL ELSE decision END,
        'note', CASE decision WHEN 'Defer' THEN NULL ELSE snapshot ->> '$.note' END,
        'result', snapshot ->> '$.outcome', 'resultAt', snapshot ->> '$.outcomeAt', 'outcome', NULL, 'outcomeAt', NULL,
        'decisions', json(CASE
          WHEN json_type(snapshot, '$.decisions') = 'array' THEN (
            SELECT json_group_array(json(CASE entry.value ->> '$.choice'
              WHEN 'Pursue' THEN json_set(entry.value, '$.choice', 'Approve')
              WHEN 'Defer' THEN json_remove(entry.value, '$.choice')
              ELSE entry.value END) ORDER BY entry.key)
            FROM json_each(snapshot, '$.decisions') entry
            WHERE entry.value ->> '$.choice' IS NOT 'Defer' OR entry.value ->> '$.note' <> '')
          WHEN decision = 'Defer' AND snapshot ->> '$.note' <> '' THEN json_array(json_object('note', snapshot ->> '$.note'))
        END)))
    WHERE decision IN ('Pursue', 'Defer') OR (decision = 'Decline' AND instr(snapshot, '"choice":"Defer"') > 0)`).run()
    setSetting(db, WORKFLOW_CHOICES, '1')
  })
}

const reported = (event: string, key: string) =>
  `CASE WHEN json_valid(${event}.resultRef) THEN json_extract(${event}.resultRef, '$.${key}') END`
// An attempt row vouches for its own start. Once it is gone, only the report it published names that start.
const verifiedStart = (attempt: string, report: string, agent: string) => `CASE WHEN ${attempt}.id IS NULL
  THEN typeof(${reported(report, 'startedAt')}) = 'integer' AND ${reported(report, 'startedAt')} > p.since
    AND typeof(${reported(report, 'trigger')}) = 'text' AND typeof(${reported(report, 'runId')}) = 'text'
  ELSE ${attempt}.agent_id = ${agent} AND ${attempt}.folder = p.folder AND ${attempt}.folder_id = p.scope
    AND ${attempt}.at > p.since END`
// A step holds its own run and result only once its attempt row is gone, as an evicted attempt leaves them.
const recordedStart = (attempt: string, report: string) => `coalesce(${attempt}.at, ${reported(report, 'startedAt')}),
  coalesce(${attempt}.trigger, ${reported(report, 'trigger')}),
  CASE WHEN ${attempt}.id IS NULL THEN ${reported(report, 'runId')} END, CASE WHEN ${attempt}.id IS NULL THEN 'completed' END`

/**
 * The runs an adopted workflow had under way were traced through receipts and have no recorded steps, so their next
 * handoff or decision would find no start. Record, once, the steps those receipts still verify, as the receipt trace
 * read them: each start of the first agent that reported on the first connection or is still working, then each
 * attempt that claimed the previous step's report. An attempt reached more than once stays out. This reads only the
 * receipts of the adopted connections and the recent attempts of their agents.
 */
function recordAdoptedRuns(db: DatabaseSync, after: number): void {
  db.prepare(`WITH RECURSIVE
    path AS MATERIALIZED (
      SELECT x.workflow_id AS id, x.sub, x.source AS position,
        json_extract(w.definition, '$.agents[' || x.source || '].id') AS source,
        json_extract(w.definition, '$.agents[' || x.target || '].id') AS target,
        json_extract(w.definition, '$.folderId') AS scope, json_extract(w.definition, '$.agents[0].folder') AS folder,
        coalesce(json_extract(w.definition, '$.createdAt'), 0) AS since
      FROM workflow_edges x JOIN managed_workflows w ON w.id = x.workflow_id WHERE x.rowid > ?
    ),
    step(id, root, position, attempt, at, trigger, run_id, outcome) AS (
      SELECT p.id, e.id, 0, e.id, ${recordedStart('a', 'e')}
      FROM path p
      JOIN local_event_deliveries d ON d.sub = p.sub AND d.target = p.target
      JOIN local_events e ON e.id = d.event AND e.source = p.source AND e.scope = p.scope AND e.topic = 'agent.output.ready'
      LEFT JOIN managed_attempts a ON a.id = e.id
      WHERE p.position = 0 AND ${verifiedStart('a', 'e', 'p.source')}
      UNION ALL
      SELECT p.id, a.id, 0, a.id, a.at, a.trigger, NULL, NULL
      FROM path p JOIN managed_attempts a ON a.agent_id = p.source
      WHERE p.position = 0 AND (a.outcome IN ('starting', 'handed_off') OR a.message_seq IS NOT NULL)
        AND a.folder = p.folder AND a.folder_id = p.scope AND a.at > p.since
        AND NOT EXISTS (SELECT 1 FROM local_event_deliveries WHERE event = a.id AND sub = p.sub)
      UNION ALL
      SELECT s.id, s.root, s.position + 1, d.attempt, ${recordedStart('b', 'own')}
      FROM step s
      JOIN path p ON p.id = s.id AND p.position = s.position
      JOIN local_event_deliveries d ON d.event = s.attempt AND d.sub = p.sub AND d.target = p.target AND d.state = 'claimed'
      JOIN local_events e ON e.id = d.event AND e.source = p.source AND e.scope = p.scope AND e.topic = 'agent.output.ready'
      LEFT JOIN managed_attempts b ON b.id = d.attempt
      LEFT JOIN local_events own ON own.id = d.attempt AND own.source = p.target AND own.scope = p.scope
        AND own.topic = 'agent.output.ready'
      WHERE ${verifiedStart('b', 'own', 'p.target')} AND coalesce(b.trigger, ${reported('own', 'trigger')}) = 'event'
    )
    INSERT OR IGNORE INTO workflow_steps (workflow_id, root, position, attempt, at, trigger, run_id, outcome, check_at)
    SELECT id, root, position, attempt, at, trigger, run_id, outcome, CASE WHEN position = 0 THEN at END
    FROM step GROUP BY id, attempt HAVING count(*) = 1`).run(after)
}

export function migrate(db: DatabaseSync): void {
  dropGoalEra(db)
  dropShiftsV1(db)
  // Old merged background blocks included unobserved time. Rebuild that cache from records.
  if (hasTable(db, 'agent_background') && !columnNames(db, 'agent_background').has('timing')) {
    db.exec('DROP TABLE agent_background; DELETE FROM agent_turn_reads')
  }
  transaction(db, () => {
    prepareScopedMessageIndex(db)
    if (hasTable(db, 'message_search_runs')) addMissingColumns(db, 'message_search_runs', [{ column: 'last_large_id', decl: 'INTEGER' }])
    if (hasTable(db, 'large_messages') && !columnNames(db, 'large_messages').has('pending_folder')) {
      db.exec(`ALTER TABLE large_messages ADD COLUMN pending_folder TEXT;
        UPDATE large_messages SET pending_folder = (SELECT folder FROM message_search_runs WHERE run_id = large_messages.run_id)
        WHERE next IS NOT NULL`)
    }
    // Capture the existing backlog exactly once. A fresh installation gets an empty review.
    const upgradeBlockers = hasTable(db, 'session_blockers') && !hasTable(db, 'blocker_records')
    const firstCleanup = !hasTable(db, 'task_cleanup') && hasTable(db, 'todo_events')
    // Keep source IDs and row order: prompts batch equal-time inputs in insertion order and tasks retain their source IDs.
    const unqualifiedInputs = db.prepare(`SELECT 1 FROM pragma_index_list('todo_inputs') AS idx
      WHERE idx.origin = 'u' AND (SELECT group_concat(name) FROM pragma_index_info(idx.name)) = 'native_ref,turn_key'`).get()
    if (unqualifiedInputs) {
      dropEventSourceIndex(db)
      db.exec('DROP INDEX IF EXISTS idx_todo_inputs_pending; ALTER TABLE todo_inputs RENAME TO todo_inputs_unqualified')
    }
    // Old uniqueness constraints covered a whole request. Preserve their claims as the legacy slot.
    const oldClaims = ['parent_session_starts', 'directed_child_projects'].filter(table =>
      hasTable(db, table) && !columnNames(db, table).has('item_key'))
    for (const table of oldClaims) db.exec(`ALTER TABLE ${table} RENAME TO old_${table}`)
    db.exec(schema)
    for (const table of oldClaims) db.exec(`INSERT INTO ${table} SELECT *, '' FROM old_${table}; DROP TABLE old_${table}`)
    // Earlier versions stored only open requests. Their original requester is unknown.
    if (upgradeBlockers) db.prepare(`INSERT INTO blocker_records (id, run_id, native_ref, blocker, action, ticket, outcome, updated_at)
      SELECT b.id, b.run_id, r.native_ref, b.blocker, b.action, b.ticket, 'raised', ?
      FROM session_blockers b JOIN runs r ON r.id = b.run_id`).run(Date.now())
    if (unqualifiedInputs) db.exec(`INSERT INTO todo_inputs
      (rowid, id, provider, native_ref, turn_key, session_title, folder, final_text, app_summary, wrap_up, queued_at, consumed_at)
      SELECT rowid, id, provider, native_ref, turn_key, session_title, folder, final_text, app_summary, wrap_up, queued_at, consumed_at
      FROM todo_inputs_unqualified;
      DROP TABLE todo_inputs_unqualified`)
    db.exec("DELETE FROM settings WHERE key = 'ui.board.solarSystemBackground'")
    if (firstCleanup) db.exec(`INSERT INTO task_cleanup (todo_id, event_id)
      SELECT t.id, e.id FROM todos t JOIN todo_events e ON e.rowid =
        (SELECT max(rowid) FROM todo_events WHERE todo_id = t.id)
      WHERE t.state = 'open' AND t.deleted_at IS NULL AND t.origin = 'session' AND t.created_by = 'for_you'
        AND NOT EXISTS (SELECT 1 FROM task_sends WHERE todo_id = t.id AND decision = 'sent')
        AND t.id NOT IN (SELECT target_id FROM todo_suggestions WHERE state = 'accepted' AND target_id IS NOT NULL)
        -- An accepted add has no target ID. Its batch may include unrelated automatic changes.
        AND NOT EXISTS (SELECT 1 FROM todo_events a JOIN todo_suggestions s ON a.batch_id = coalesce(s.batch_id, s.id)
          WHERE a.todo_id = t.id AND a.kind = 'added' AND s.state = 'accepted' AND s.target_id IS NULL
            AND CASE WHEN json_valid(s.op) AND json_valid(a.after)
              THEN coalesce(trim(json_extract(s.op, '$.text')) = json_extract(a.after, '$.text'), 1) ELSE 1 END)
        AND NOT EXISTS (SELECT 1 FROM reminders WHERE task_id = t.id)`)
  })
  addMissingColumns(db, 'managed_attempts', [
    { column: 'report_gate', decl: 'TEXT' },
    { column: 'audience', decl: 'TEXT' }, { column: 'dispatch_token', decl: 'TEXT' },
    { column: 'failure', decl: 'TEXT' }, { column: 'provider', decl: 'TEXT' }, { column: 'model', decl: 'TEXT' },
  ])
  addMissingColumns(db, 'tracker_provider_refusals', [{ column: 'operation', decl: 'TEXT' }])
  addMissingColumns(db, 'ticket_scans', [{ column: 'reader_state', decl: 'TEXT' }])
  addMissingColumns(db, 'linear_tickets', [{ column: 'uuid', decl: 'TEXT' }, { column: 'key_at', decl: 'INTEGER' }])
  if (!columnNames(db, 'linear_tickets').has('title_updated_at')) {
    transaction(db, () => {
      db.exec('ALTER TABLE linear_tickets ADD COLUMN title_updated_at TEXT')
      db.exec('ALTER TABLE linear_tickets ADD COLUMN description_updated_at TEXT')
      db.exec(`UPDATE linear_tickets SET title_updated_at = updated_at,
        description_updated_at = CASE WHEN description IS NOT NULL THEN updated_at END WHERE updated_at IS NOT NULL`)
    })
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_linear_tickets_uuid ON linear_tickets(uuid) WHERE uuid IS NOT NULL')
  // Older scans kept only eight days. Provider records can restore turns, but not Orbit-only waits.
  if (!columnNames(db, 'agent_turn_reads').has('read_since')) {
    db.prepare(`INSERT OR IGNORE INTO settings(key, value)
      SELECT ?, ? WHERE EXISTS (SELECT 1 FROM weekly_hours) OR EXISTS (SELECT 1 FROM agent_turn_reads)`)
      .run(HOURS_WAITS_SINCE, String(Date.now() - 8 * 86_400_000))
  }
  addMissingColumns(db, 'agent_turn_reads', [
    { column: 'partial', decl: 'INTEGER NOT NULL DEFAULT 0' },
    { column: 'read_since', decl: 'INTEGER' },
    { column: 'record_activity_at', decl: 'INTEGER' },
  ])
  addMissingColumns(db, 'agent_turns', [{ column: 'timing', decl: 'TEXT' }])
  addMissingColumns(db, 'weekly_hours', [{ column: 'version', decl: 'INTEGER' }, { column: 'capacity_ms', decl: 'INTEGER' }])
  // The built-in Night shift group, always there (it is never removed or renamed).
  db.prepare("INSERT OR IGNORE INTO shift_groups (id, name, kind, created_at) VALUES (?, 'Night shift', 'night', 0)").run(NIGHT_GROUP_ID)
  transaction(db, () => {
    indexPluginReferences(db)
    const runs = columnNames(db, 'runs')
    const backfillRuns = !runs.has('agent_started')
    const backfillSessions = !columnNames(db, 'external_sessions').has('agent_started')
    addMissingColumns(db, 'runs', ADDED_RUN_COLUMNS)
    addMissingColumns(db, 'external_sessions', ADDED_EXTERNAL_COLUMNS)
    // A parent link in Orbit also covers user-created branches. Only backfill recorded agent launches.
    if (backfillRuns) db.exec(`UPDATE runs SET agent_started = 1 WHERE id IN (
      SELECT run_id FROM delegation_workers UNION SELECT run_id FROM directed_child_projects UNION SELECT run_id FROM side_workspaces
    )`)
    // The first dispatch can age out after ten checks. For a persistent session, corroborate a
    // retained link with the first prompt's delivery guard. A schedule association alone isn't proof.
    if (!runs.has('started_by_managed_agent')) db.exec(`UPDATE runs SET started_by_managed_agent = 1 WHERE origin = 'orbit' AND id IN (
      SELECT run_id FROM managed_attempts WHERE after_seq = 1 OR message_seq = 1
      UNION
      SELECT e.run_id FROM events e WHERE e.seq = 1 AND e.type = 'message' AND e.run_id IN (
        SELECT run_id FROM managed_attempts WHERE run_id IS NOT NULL
        UNION SELECT json_extract(binding, '$.runId') FROM managed_runs
      ) AND json_extract(e.payload, '$.role') = 'user' AND json_extract(e.payload, '$.requiresFreshInputs') = 1
    )`)
    // A scheduled check can follow an unread personal turn. Older versions kept only
    // the latest read flag, so err on the side of showing mixed sessions until viewed.
    // Only linked sessions can be reused. Search their indexed user prompts once.
    if (!runs.has('managed_personal')) db.exec(`UPDATE runs SET managed_personal = 1
      WHERE id IN (SELECT json_extract(binding, '$.runId') FROM managed_runs WHERE json_valid(binding))
        AND started_by_managed_agent AND output_seen_at IS NULL AND (done_at IS NULL OR done_at < last_event_at)
        AND EXISTS (SELECT 1 FROM events INDEXED BY idx_events_user
          WHERE run_id = runs.id AND type = 'message' AND json_extract(payload, '$.role') = 'user'
            AND at > coalesce(runs.done_at, 0) AND json_extract(payload, '$.historical') IS NULL
            AND json_extract(payload, '$.requiresFreshInputs') IS NOT 1)`)
    // Keep desktop_awaiting until the provider refreshes it. It may represent an open approval.
    if (backfillSessions) db.exec(`UPDATE external_sessions SET agent_started = 1
      WHERE parent_ref IS NOT NULL OR run_id IN (SELECT id FROM runs WHERE agent_started = 1)`)
  })
  // The watcher takes only the first few records in each state. Older databases just gained the signature above.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_external_sessions_observe ON external_sessions(state, ${OBSERVE_ORDER})`)
  // todos shipped before task groups and sends.
  addMissingColumns(db, 'todos', [
    { column: 'group_id', decl: 'TEXT REFERENCES task_groups(id)' },
    { column: 'run_id', decl: 'TEXT' },
    { column: 'sent_at', decl: 'INTEGER' },
    { column: 'kind', decl: "TEXT NOT NULL DEFAULT 'yours' CHECK (kind IN ('yours', 'agent', 'check'))" },
    { column: 'kind_at', decl: 'INTEGER' },
  ])
  // session_notices shipped before it kept which were Needs you's: those it kept then show as news, and age out.
  addMissingColumns(db, 'session_notices', [
    { column: 'needs_you', decl: 'INTEGER NOT NULL DEFAULT 0' },
    // ...and before it kept Orbit's notices of a setting starting to send session content.
    { column: 'sending', decl: 'TEXT' },
    { column: 'shown', decl: 'INTEGER NOT NULL DEFAULT 1' },
    // Older notices lack reminder provenance. Their titles can also have been set by a session.
    { column: 'reminder_id', decl: 'TEXT' },
    { column: 'reminder_task_id', decl: 'TEXT' },
    { column: 'footer_dismissed', decl: 'INTEGER NOT NULL DEFAULT 0' },
    { column: 'footer_only', decl: 'INTEGER NOT NULL DEFAULT 0' },
  ])
  db.exec('CREATE INDEX IF NOT EXISTS idx_notice_time ON session_notices(footer_only, created_at DESC, id DESC)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_notice_link ON session_notices(link)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_notice_task ON session_notices(reminder_task_id) WHERE reminder_task_id IS NOT NULL')
  // Before a session's Needs you notice replaced its older ones (Notifications.addSessionNotice), each was kept: keep the newest.
  // Only the bell can contain legacy duplicates. Later footer overflow comes from deduplicated entries.
  db.exec(`DELETE FROM session_notices WHERE footer_only = 0 AND needs_you = 1 AND id NOT IN
    (SELECT MAX(id) FROM session_notices WHERE footer_only = 0 AND needs_you = 1 GROUP BY link)`)
  // task_groups shipped before extra folders.
  addMissingColumns(db, 'task_groups', [{ column: 'extra_folders', decl: 'TEXT' }])
  // todo_events shipped before close reasons.
  addMissingColumns(db, 'todo_events', [{ column: 'why', decl: 'TEXT' }])
  addMissingColumns(db, 'delegation_turns', [{ column: 'request_seq', decl: 'INTEGER' }])
  addMissingColumns(db, 'shift_items', [
    { column: 'delegation', decl: 'TEXT' },
    { column: 'common_dir', decl: 'TEXT' },
    { column: 'tidied_at', decl: 'INTEGER' },
  ])
  // for_you_session shipped on build/for-you before retired_at, and before archived_at.
  addMissingColumns(db, 'for_you_session', [
    { column: 'retired_at', decl: 'INTEGER' },
    { column: 'archived_at', decl: 'INTEGER' },
    { column: 'prompt_version', decl: 'TEXT' },
  ])
  // Side sessions by their parent (the session tools walk a card's family), and tasks by their group and by the run
  // they were sent to: here, not in the schema, as these columns came by addMissingColumns above.
  db.exec('CREATE INDEX IF NOT EXISTS idx_runs_parent ON runs(parent_ref)')
  installFolderIndex(db)
  db.exec("CREATE INDEX IF NOT EXISTS idx_external_new_ref ON external_sessions(provider, native_ref) WHERE state = 'new'")
  db.exec('CREATE INDEX IF NOT EXISTS idx_external_jobs ON external_sessions(provider) WHERE background_job_list IS NOT NULL')
  db.exec('CREATE INDEX IF NOT EXISTS idx_external_sessions_parent ON external_sessions(provider, parent_ref)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_todos_group ON todos(group_id)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_todos_run ON todos(run_id)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_todos_kind ON todos(kind, state)')
  // Claude runs Orbit started before their sessions got rows (trackOrbitSession): one driven row each, once.
  db.exec(`INSERT INTO external_sessions (id, provider, native_ref, folder, title, first_message, last_activity_at, state, run_id, driven_at, created_at)
    SELECT lower(hex(randomblob(16))), r.provider, r.native_ref, r.folder, NULL, coalesce(r.title, ''), coalesce(r.last_event_at, r.started_at, 0),
      'filed', r.id, coalesce(r.last_event_at, r.started_at, 0), coalesce(r.started_at, 0)
    FROM runs r
    WHERE r.provider = 'claude' AND r.origin = 'orbit' AND r.native_ref IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM external_sessions e WHERE e.run_id = r.id OR (e.provider = r.provider AND e.native_ref = r.native_ref))
      AND r.rowid = (SELECT max(r2.rowid) FROM runs r2 WHERE r2.provider = r.provider AND r2.native_ref = r.native_ref)`)
  addMissingColumns(db, 'managed_workflows', [{ column: 'archived_at', decl: 'INTEGER' }])
  // A reviewer's, a project's and a folder's workflows are read without the archived ones. Here, not in the schema, as the column came above.
  db.exec(`DROP INDEX IF EXISTS idx_workflows_reviewer;
    DROP INDEX IF EXISTS idx_workflows_project;
    CREATE INDEX IF NOT EXISTS idx_workflows_live_reviewer ON managed_workflows(reviewer) WHERE archived_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_workflows_live_project ON managed_workflows(project_id) WHERE archived_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_workflows_live_folder ON managed_workflows(json_extract(definition, '$.folderId')) WHERE archived_at IS NULL`)
  adoptWorkflowConnections(db)
  renameWorkflowChoices(db)
  dropCoworkEra(db)
  migrateHoursCandidates(db)
  installEventSourceIndex(db)
}

/**
 * Makes the database and its write-ahead and shared-memory files 0600 before SQLite opens it: a new database is created
 * 0600 here (its folder, when missing, 0700), and those SQLite adds later take its mode. A file an earlier launch left
 * wider is tightened.
 */
function privateFiles(file: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  closeSync(openSync(file, 'a', 0o600))
  for (const f of [file, `${file}-wal`, `${file}-shm`]) if (existsSync(f)) chmodSync(f, 0o600)
}

/** Opens Orbit's database at launch (dbPath), its data root made the owner's only (0700) first, as it was left or not. */
export function openOrbitDb(): DatabaseSync {
  ensurePrivateDir(orbitHome())
  return openDb(dbPath())
}

/**
 * Opens (creating the parent folder if needed) the Orbit database, with WAL and foreign keys on. Under WAL,
 * synchronous NORMAL stays consistent and only risks the last commits on power loss, not corruption. The database is
 * the owner's only (privateFiles).
 */
export function openDb(file: string): DatabaseSync {
  if (file !== ':memory:') privateFiles(file)
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = NORMAL')
  db.exec('PRAGMA foreign_keys = ON')
  migrate(db)
  return db
}
