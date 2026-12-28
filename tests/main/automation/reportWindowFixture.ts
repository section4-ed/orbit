import type { DatabaseSync } from 'node:sqlite'
import { folderIdentity } from '../../../src/main/automation/sources'
import { afterCommit, stmt, transaction } from '../../../src/main/store/sqlite'
import { localMinute } from '../../../src/shared/schedule'

export const reportRetentionMs = 7 * 86_400_000
export const maxReportSources = 8
export const maxReportRevisions = 3

interface Window {
  id: string
  businessDate: string
  timeZone: string
  startsAt: number
  deadline: number
  sources: readonly string[]
}

interface Evidence {
  source: string
  revision: number
  resultRef: string
  digest: string
}

interface Report extends Evidence {
  eventId: string
  occurrence: string
  project: string
  businessDate: string
  completedAt: number
}

interface Attempt {
  occurrence: string
  claimedAt: number
  inputs: Evidence[]
}

export function reportWindows(db: DatabaseSync, folder: string, now: () => number) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS report_windows (
      id TEXT PRIMARY KEY, project TEXT NOT NULL, business_date TEXT NOT NULL,
      starts_at INTEGER NOT NULL, deadline INTEGER NOT NULL, sources TEXT NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0, UNIQUE (project, business_date)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS report_window_deadlines ON report_windows (deadline, id);
    CREATE TABLE IF NOT EXISTS report_events (
      occurrence TEXT NOT NULL REFERENCES report_windows(id) ON DELETE CASCADE,
      event_id TEXT NOT NULL, source TEXT NOT NULL, revision INTEGER NOT NULL,
      result_ref TEXT NOT NULL, digest TEXT NOT NULL,
      PRIMARY KEY (occurrence, event_id), UNIQUE (occurrence, source, revision)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS report_attempts (
      occurrence TEXT PRIMARY KEY REFERENCES report_windows(id) ON DELETE CASCADE,
      claimed_at INTEGER NOT NULL, inputs TEXT NOT NULL
    ) STRICT;
  `)

  function eligible(occurrence: string, at: number) {
    return stmt(db, `
      SELECT project, business_date AS businessDate, starts_at AS startsAt, sources
      FROM report_windows w WHERE id = ? AND project = ? AND revoked = 0
        AND starts_at <= ? AND ? < deadline
        AND NOT EXISTS (SELECT 1 FROM report_attempts a WHERE a.occurrence = w.id)
    `).get(occurrence, folderIdentity(folder), at, at) as
      (Pick<Window, 'businessDate' | 'startsAt'> & { project: string; sources: string }) | undefined
  }

  return {
    open(window: Window) {
      const { id, businessDate, timeZone, startsAt, deadline, sources } = window
      if (startsAt >= deadline || now() >= deadline ||
          localMinute(startsAt, timeZone).slice(0, 10) !== businessDate ||
          localMinute(deadline - 1, timeZone).slice(0, 10) !== businessDate ||
          !sources.length || sources.length > maxReportSources || new Set(sources).size !== sources.length) return false
      const project = folderIdentity(folder)
      if (!project) return false
      // One immutable approved window per project and local date for this fixture's receiver.
      return stmt(db, `
        INSERT INTO report_windows (id, project, business_date, starts_at, deadline, sources)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
      `).run(id, project, businessDate, startsAt, deadline, JSON.stringify(sources)).changes === 1
    },

    record(report: Report) {
      return transaction(db, () => {
        const at = now()
        const window = eligible(report.occurrence, at)
        if (!window || report.project !== window.project || report.businessDate !== window.businessDate ||
            report.completedAt < window.startsAt || report.completedAt > at ||
            !(JSON.parse(window.sources) as string[]).includes(report.source)) return false
        const sourceKey = [report.occurrence, report.source] as const
        const oldest = stmt(db, `
          SELECT revision FROM report_events WHERE occurrence = ? AND source = ?
          ORDER BY revision DESC LIMIT 1 OFFSET ?
        `).get(...sourceKey, maxReportRevisions - 1) as { revision: number } | undefined
        if (oldest && report.revision <= oldest.revision) return false
        const stored = stmt(db, `
          INSERT INTO report_events (occurrence, event_id, source, revision, result_ref, digest)
          VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
        `).run(report.occurrence, report.eventId, report.source, report.revision, report.resultRef, report.digest).changes === 1
        // Keep the highest revisions. A newer correction and its eviction commit together.
        if (stored && oldest) stmt(db, 'DELETE FROM report_events WHERE occurrence = ? AND source = ? AND revision = ?')
          .run(...sourceKey, oldest.revision)
        return stored
      })
    },

    claim(occurrence: string, dispatch: (attempt: Attempt) => void) {
      return transaction(db, () => {
        const claimedAt = now()
        const window = eligible(occurrence, claimedAt)
        if (!window) return false
        const latest = stmt(db, `
          SELECT source, revision, result_ref AS resultRef, digest FROM report_events
          WHERE occurrence = ? AND source = ? ORDER BY revision DESC LIMIT 1
        `)
        const inputs = (JSON.parse(window.sources) as string[]).map(source => latest.get(occurrence, source) as Evidence | undefined)
        if (!inputs.every(input => input !== undefined)) return false
        const claimed = stmt(db, `
          INSERT INTO report_attempts (occurrence, claimed_at, inputs) VALUES (?, ?, ?) ON CONFLICT DO NOTHING
        `).run(occurrence, claimedAt, JSON.stringify(inputs)).changes === 1
        if (claimed) afterCommit(db, () => dispatch({ occurrence, claimedAt, inputs }))
        return claimed
      })
    },

    revoke(occurrence: string) {
      return stmt(db, 'UPDATE report_windows SET revoked = 1 WHERE id = ? AND project = ? AND revoked = 0')
        .run(occurrence, folderIdentity(folder)).changes === 1
    },

    prune() {
      return stmt(db, `
        DELETE FROM report_windows WHERE id IN (
          SELECT id FROM report_windows WHERE deadline <= ? ORDER BY deadline, id LIMIT 100
        )
      `).run(now() - reportRetentionMs).changes
    },
  }
}
