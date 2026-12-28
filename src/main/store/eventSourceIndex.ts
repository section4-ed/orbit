import type { DatabaseSync } from 'node:sqlite'
import { hasTable, transaction } from './sqlite'

// The sent project wins unless the send failed. Share this precedence with the final authorization read.
export const taskProjects = (bySource = false) => `SELECT t.id, t.state,
    CASE WHEN t.run_id IS NOT NULL AND sent.status IS NOT 'failed' THEN sent.folder
      ELSE coalesce(ti.folder, e.folder, filed.folder, g.folder) END AS folder
    FROM todos t ${bySource ? 'INDEXED BY idx_todos_source' : ''}
    LEFT JOIN runs sent ON sent.id = t.run_id
    LEFT JOIN todo_inputs ti ON ti.native_ref = t.source_ref AND ti.turn_key = t.source_turn AND ti.provider = t.source_provider
    LEFT JOIN external_sessions e ON e.provider = t.source_provider AND e.native_ref = t.source_ref
    LEFT JOIN runs filed ON filed.id = e.run_id
    LEFT JOIN task_groups g ON g.id = t.group_id AND g.deleted_at IS NULL
    WHERE t.deleted_at IS NULL`

// Recompute only affected keys. A missing folder cannot match a lookup. The index is never a grant.
const tasks = (filter: string, bySource = false) => `
  INSERT INTO active_event_sources(kind,id,folder)
  SELECT 'task', id, folder FROM (${taskProjects(bySource)} AND t.state = 'open' AND ${filter}) WHERE true
  ON CONFLICT(kind,id) DO UPDATE SET folder = excluded.folder WHERE folder IS NOT excluded.folder;`

// The first item supplies a candidate. Discovery verifies the entire shift before returning it.
const shifts = (filter: string) => `
  INSERT INTO active_event_sources(kind,id,folder)
  SELECT 'shift', r.id, (SELECT folder FROM shift_items WHERE shift_run_id = r.id AND removed_at IS NULL LIMIT 1)
  FROM shift_runs r WHERE r.finished_at IS NULL AND r.stopped_at IS NULL AND ${filter}
  ON CONFLICT(kind,id) DO UPDATE SET folder = excluded.folder WHERE folder IS NOT excluded.folder;`

// SQLite rewrites trigger references on table rename. Rebuild this derived index with legacy task inputs.
export function dropEventSourceIndex(db: DatabaseSync) {
  if (!hasTable(db, 'active_event_sources')) return
  for (const table of ['todos', 'task_groups', 'todo_inputs', 'external_sessions', 'runs', 'shift_runs', 'shift_items'])
    for (const action of ['insert', 'update', 'delete']) db.exec(`DROP TRIGGER IF EXISTS source_${table}_${action}`)
  db.exec('DROP TRIGGER IF EXISTS source_shift_move; DROP TABLE active_event_sources')
}

/** Backfill open work once. Keep subsequent changes in the owner's transaction, including rollbacks. */
export function installEventSourceIndex(db: DatabaseSync) {
  if (hasTable(db, 'active_event_sources')) return
  transaction(db, () => {
    db.exec(`
      CREATE TABLE active_event_sources(kind TEXT NOT NULL, id TEXT NOT NULL, folder TEXT, PRIMARY KEY(kind,id));
      CREATE INDEX event_sources_page ON active_event_sources(kind,folder);
      ${tasks('1')}
      ${shifts('1')}
    `)
    function watch(table: string, columns: string, refresh: (row: string) => string, remove = refresh, guard = '') {
      db.exec(`
        CREATE TRIGGER source_${table}_insert AFTER INSERT ON ${table} BEGIN ${refresh('new')} END;
        CREATE TRIGGER source_${table}_delete AFTER DELETE ON ${table} BEGIN ${remove('old')} END;
        CREATE TRIGGER source_${table}_update AFTER UPDATE OF ${columns} ON ${table} ${guard}
          BEGIN ${refresh('new')} END;
      `)
    }
    const drop = (kind: string, row: string) => `DELETE FROM active_event_sources WHERE kind = '${kind}' AND id = ${row}.id`
    watch('todos', 'state,deleted_at,group_id,run_id,source_provider,source_ref,source_turn',
      row => `${drop('task', row)} AND (${row}.state <> 'open' OR ${row}.deleted_at IS NOT NULL);
        ${tasks('t.id = ' + row + '.id')}`, row => drop('task', row) + ';')
    watch('task_groups', 'folder,deleted_at', row => tasks('t.group_id = ' + row + '.id'))
    const source = (row: string) => `t.source_provider = ${row}.provider AND t.source_ref = ${row}.native_ref`
    watch('todo_inputs', 'folder', row => tasks(source(row) + ' AND t.source_turn = ' + row + '.turn_key'))
    watch('external_sessions', 'folder,run_id', row => tasks(source(row)), undefined,
      'WHEN old.folder IS NOT new.folder OR old.run_id IS NOT new.run_id')
    // Force the two-column source lookup for the IN subquery. Otherwise SQLite may scan every open task.
    watch('runs', 'folder,status', row => tasks('t.run_id = ' + row + '.id') +
      tasks(`(t.source_provider,t.source_ref) IN (SELECT provider,native_ref FROM external_sessions WHERE run_id = ${row}.id)`, true),
      undefined, "WHEN old.folder IS NOT new.folder OR (old.status = 'failed') <> (new.status = 'failed')")
    watch('shift_runs', 'finished_at,stopped_at',
      row => `${drop('shift', row)} AND (${row}.finished_at IS NOT NULL OR ${row}.stopped_at IS NOT NULL);
        ${shifts('r.id = ' + row + '.id')}`, row => drop('shift', row) + ';')
    const shift = (row: string) => shifts('r.id = ' + row + '.shift_run_id')
    watch('shift_items', 'folder,removed_at,shift_run_id', shift)
    db.exec(`CREATE TRIGGER source_shift_move AFTER UPDATE OF shift_run_id ON shift_items
      WHEN old.shift_run_id IS NOT NULL AND old.shift_run_id IS NOT new.shift_run_id BEGIN ${shift('old')} END;`)
  })
}
