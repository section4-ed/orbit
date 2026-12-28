import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { transaction } from '../../../src/main/store/sqlite'
import { nextWorkdayStart, type WorkSchedule } from '../../../src/shared/schedule'
import { nextNightStart, type ShiftSettings } from '../../../src/shared/shifts'

export type Revision = { project: string; revision: string }
type Occurrence = Revision & { starts: number }
type Outcome = 'pending' | 'triggered' | 'missed' | 'suppressed'
type Window = Occurrence & { deadline: number; runId: string | null; launchedAt: number | null; outcome: Outcome }
type Retirement = 'stopped' | 'revoked' | 'replaced'

const revisionKey = ({ project, revision }: Revision) => [project, revision] as const
const occurrenceKey = (slot: Occurrence) => [...revisionKey(slot), slot.starts] as const
const sameProject = (slot: Occurrence, projects: readonly string[]) =>
  projects.length > 0 && projects.every(project => project === slot.project)

const pending = "project = ? AND revision = ? AND starts = ? AND outcome = 'pending'"

/** Test-only Night shift. The terminal occurrence row is the durable trigger or local bell receipt. */
export function recurringWindow(file: string) {
  const db = new DatabaseSync(file)
  db.exec(`
    CREATE TABLE IF NOT EXISTS night_revision (
      project TEXT NOT NULL,
      revision TEXT NOT NULL,
      schedule TEXT NOT NULL,
      approvedAt INTEGER NOT NULL,
      retired TEXT CHECK (retired IN ('stopped', 'revoked', 'replaced')),
      PRIMARY KEY (project, revision)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS night_active_project ON night_revision (project) WHERE retired IS NULL;
    CREATE TABLE IF NOT EXISTS night_occurrence (
      project TEXT NOT NULL,
      revision TEXT NOT NULL,
      starts INTEGER NOT NULL,
      deadline INTEGER NOT NULL CHECK (deadline > starts),
      runId TEXT UNIQUE,
      launchedAt INTEGER,
      outcome TEXT NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending', 'triggered', 'missed', 'suppressed')),
      PRIMARY KEY (project, revision, starts),
      FOREIGN KEY (project, revision) REFERENCES night_revision (project, revision)
    );
    CREATE INDEX IF NOT EXISTS night_deadlines ON night_occurrence (deadline) WHERE outcome = 'pending';
  `)

  function retire(project: string, revision: string | null, reason: Retirement) {
    const row = db.prepare(`
      UPDATE night_revision SET retired = ?
      WHERE project = ? AND retired IS NULL AND (? IS NULL OR revision = ?)
      RETURNING revision
    `).get(reason, project, revision, revision) as { revision: string } | undefined
    if (row) {
      db.prepare(`
        UPDATE night_occurrence SET outcome = 'suppressed'
        WHERE project = ? AND revision = ? AND outcome = 'pending'
      `).run(project, row.revision)
    }
  }

  return {
    db,
    // One reviewed future grant for this project and revision. The fixture materializes two strictly future slots.
    grant(ref: Revision, night: Pick<ShiftSettings, 'nightTime' | 'nightDays'>, work: WorkSchedule, approvedAt: number) {
      transaction(db, () => {
        retire(ref.project, null, 'replaced')
        db.prepare('INSERT INTO night_revision (project, revision, schedule, approvedAt) VALUES (?, ?, ?, ?)')
          .run(...revisionKey(ref), JSON.stringify({ night, work }), approvedAt)
        let after = approvedAt
        for (let i = 0; i < 2; i++) {
          const starts = nextNightStart(night, work.timeZone, after)
          const deadline = starts === null ? null : nextWorkdayStart(work, starts)
          if (starts === null || deadline === null) throw new Error('Fixture requires a Night shift and a next workday')
          db.prepare('INSERT INTO night_occurrence (project, revision, starts, deadline) VALUES (?, ?, ?, ?)')
            .run(...revisionKey(ref), starts, deadline)
          after = starts
        }
      })
    },

    // Model the scheduler's createRun transaction. Never adopt a manual or previously created run.
    startScheduled(slot: Occurrence, projects: readonly string[], now: number) {
      return transaction(db, () => {
        db.prepare(`UPDATE night_occurrence SET outcome = 'missed' WHERE ${pending} AND deadline <= ?`)
          .run(...occurrenceKey(slot), now)
        const runId = randomUUID()
        const created = db.prepare(`
          UPDATE night_occurrence SET runId = ?, launchedAt = ?, outcome = ?
          WHERE ${pending} AND runId IS NULL AND starts <= ?
        `).run(runId, now, sameProject(slot, projects) ? 'pending' : 'suppressed', ...occurrenceKey(slot), now)
        return created.changes ? runId : undefined
      })
    },

    // Observed success must be in [launch, deadline). Stop or mixed-project evidence can suppress an open
    // slot even after the wall clock rolls back. The first committed terminal transition wins.
    settle(slot: Occurrence, runId: string, projects: readonly string[], state: 'success' | 'stopped', now: number) {
      const suppressed = state === 'stopped' || !sameProject(slot, projects)
      return Number(db.prepare(`
        UPDATE night_occurrence
        SET outcome = CASE WHEN ? THEN 'suppressed' WHEN deadline <= ? THEN 'missed' ELSE 'triggered' END
        WHERE ${pending} AND runId = ? AND (? OR launchedAt <= ?)
      `).run(Number(suppressed), now, ...occurrenceKey(slot), runId, Number(suppressed), now).changes)
    },

    retire(ref: Revision, reason: Retirement) {
      transaction(db, () => retire(ref.project, ref.revision, reason))
    },

    wake(now: number) {
      return Number(db.prepare("UPDATE night_occurrence SET outcome = 'missed' WHERE outcome = 'pending' AND deadline <= ?")
        .run(now).changes)
    },

    windows(ref: Revision) {
      return db.prepare('SELECT * FROM night_occurrence WHERE project = ? AND revision = ? ORDER BY starts')
        .all(...revisionKey(ref)) as unknown as Window[]
    },
  }
}
