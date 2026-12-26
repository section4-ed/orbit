import { setImmediate as yieldToApp } from 'node:timers/promises'
import type { DatabaseSync } from 'node:sqlite'
import { sessionKey } from '../../shared/thread'
import { CLI_PROVIDERS, type ChangeEvent, type Provider, type Run } from '../../shared/types'
import type { PortableAgents } from '../portableAgents'
import { hasTable, stmt, transaction } from '../store/db'
import { appendEvent, createRun, setRunStatus } from '../store/runs'
import { keepNotice } from '../store/sessionNotices'

const TITLE = 'Orbit Managed plan upgrade'
const active = new WeakMap<DatabaseSync, Promise<void>>()

interface Options {
  db: DatabaseSync
  agents: PortableAgents
  stopped(): boolean
  providerShown?: (provider: Provider) => boolean
  changed(event: ChangeEvent): void
}

export function upgradeManagedPlans(options: Options): Promise<void> {
  const { db } = options
  const current = active.get(db)
  if (current) return current
  const upgrade = runUpgrade(options).finally(() => active.delete(db))
  active.set(db, upgrade)
  return upgrade
}

async function runUpgrade({ db, agents, stopped, providerShown, changed }: Options) {
  await yieldToApp()
  if (stopped()) return
  // Snapshot UUID folders once. Keep each pending revision durably across the filesystem/SQLite commit boundary.
  if (!hasTable(db, 'managed_plan_upgrade')) transaction(db, () => {
    db.exec(`CREATE TABLE managed_plan_upgrade (
      id INTEGER PRIMARY KEY CHECK (id = 1), scanned INTEGER NOT NULL DEFAULT 0,
      complete INTEGER NOT NULL DEFAULT 0, run_id TEXT, report TEXT
    ); CREATE TABLE managed_plan_upgrade_drafts (
      id TEXT PRIMARY KEY, revision INTEGER, state TEXT NOT NULL DEFAULT 'pending', issue TEXT
    ); INSERT INTO managed_plan_upgrade(id) VALUES (1);`)
  })
  const migration = stmt(db, 'SELECT scanned, complete, run_id, report FROM managed_plan_upgrade WHERE id = 1').get() as {
    scanned: number; complete: number; run_id: string | null; report: string | null
  }
  if (migration.complete) return

  let folderFailed = false
  if (!migration.scanned) {
    let ids: string[] = []
    try {
      const candidates = agents.planUpgradeCandidates()
      // A new profile has no library yet. Do not mark a missing library as permanently scanned.
      if (!candidates) return
      ids = candidates
    } catch {
      folderFailed = true
    }
    if (!folderFailed) transaction(db, () => {
      for (const id of ids) stmt(db, 'INSERT INTO managed_plan_upgrade_drafts(id) VALUES (?)').run(id)
      stmt(db, 'UPDATE managed_plan_upgrade SET scanned = 1 WHERE id = 1').run()
    })
  }

  const candidates = stmt(db, "SELECT id, revision, issue FROM managed_plan_upgrade_drafts WHERE state IN ('pending', 'failed')").all() as {
    id: string; revision: number | null; issue: string | null
  }[]
  const failures = new Set<string>()
  let issuesChanged = false
  for (const [index, { id, revision, issue: priorIssue }] of candidates.entries()) {
    if (index > 0 && index % 16 === 0) await yieldToApp()
    if (stopped()) return
    let outcome: 'upgraded' | 'recovered' | 'skipped' | 'failed'
    let issue: string | null = null
    let writing = false
    try {
      outcome = agents.upgradePlan(id, revision, (pendingRevision) => {
        stmt(db, 'UPDATE managed_plan_upgrade_drafts SET revision = ? WHERE id = ?').run(pendingRevision, id)
        writing = true
      })
    } catch (error) {
      outcome = 'failed'
      // Only report known stages. Filesystem errors and parser messages can contain paths or private text.
      issue = writing ? 'Could not save the upgraded file. Check disk space and write access.'
        : error instanceof SyntaxError ? 'Invalid JSON. Check the original file or restore it from a backup.'
        : 'Could not read or validate the draft. Check its folder permissions and definition.'
      failures.add(issue)
    }
    if (priorIssue !== issue) issuesChanged = true
    stmt(db, 'UPDATE managed_plan_upgrade_drafts SET state = ?, issue = ? WHERE id = ?')
      .run(outcome === 'recovered' ? 'upgraded' : outcome, issue, id)
  }
  if (stopped()) return

  const { upgraded, failed } = stmt(db, `SELECT count(*) FILTER (WHERE state = 'upgraded') AS upgraded,
    count(*) FILTER (WHERE state = 'failed') AS failed FROM managed_plan_upgrade_drafts`).get() as { upgraded: number; failed: number }
  const hasIssues = folderFailed || failed > 0
  const report = [
    upgraded === 1 ? 'Upgraded one local managed agent to a structured plan.'
      : upgraded ? `Upgraded ${upgraded} local managed agents to structured plans.`
      : hasIssues ? 'No local managed agents were upgraded.' : 'No local managed agents needed an upgrade.',
    upgraded ? 'Orbit kept the original instructions, revision history, approvals and timing. The new plan fields are empty.' : '',
    folderFailed ? 'Orbit could not read its local agent folder.' : '',
    failed === 1 ? 'One local agent definition could not be read or upgraded.'
      : failed ? `${failed} local agent definitions could not be read or upgraded.` : '',
    ...Array.from(failures).sort(),
    hasIssues ? 'Check Agents for unreadable drafts. Orbit will retry outstanding records the next time it opens.' : '',
  ].filter(Boolean).join('\n\n')

  const runId = transaction(db, () => {
    if (!hasIssues) {
      stmt(db, 'UPDATE managed_plan_upgrade SET complete = 1 WHERE id = 1').run()
      stmt(db, 'DELETE FROM managed_plan_upgrade_drafts').run()
    }
    if (report === migration.report || !(upgraded || hasIssues || migration.run_id)) return

    // A provider is only card metadata. The report is entirely local and has no provider session to resume.
    const id = migration.run_id ?? createRun(db, {
      instruction: TITLE, provider: CLI_PROVIDERS.find(provider => providerShown?.(provider)) ?? 'codex',
      model: '', effort: null, folder: '', permissionProfile: 'auto',
    }).id
    appendEvent(db, id, { type: 'notice', message: report })
    setRunStatus(db, id, hasIssues ? 'failed' : 'completed', {
      allowTerminal: true, hasOutput: !hasIssues, error: hasIssues ? 'Some managed plans could not be upgraded.' : null,
    })
    keepNotice(db, {
      title: TITLE, body: report, session: TITLE, link: sessionKey({ type: 'run', id }), at: Date.now(), needsYou: hasIssues,
    })
    stmt(db, 'UPDATE managed_plan_upgrade SET run_id = ?, report = ? WHERE id = 1').run(id, report)
    return id
  })
  if (runId) {
    changed({ kind: 'sessions', runIds: [runId] })
    changed({ kind: 'notifications' })
  }
  // An open report may have been restored before the retry, even when the summary remains identical.
  const refresh = runId ?? (issuesChanged && migration.run_id)
  if (refresh) changed({ kind: 'thread', key: sessionKey({ type: 'run', id: refresh }) })
}

// Use current checkpoint data for the local display, outside the transcript and investigation message.
export function planUpgradeIssues(db: DatabaseSync) {
  return stmt(db, "SELECT id, issue FROM managed_plan_upgrade_drafts WHERE state = 'failed' ORDER BY id").all()
    .map(({ id, issue }) => String(id).slice(0, 8) + '… ' + issue)
}

/** Return only the sanitized summary stored by the upgrade, never arbitrary session events. */
export function planUpgradeReport(db: DatabaseSync, runId: string) {
  return stmt(db, 'SELECT report FROM managed_plan_upgrade WHERE id = 1 AND run_id = ?').get(runId)?.report
}

/** This local report has notices in Orbit's event log and no separate provider transcript. */
export function isPlanUpgradeRun(db: DatabaseSync, run: Pick<Run, 'id' | 'title' | 'nativeRef'>): boolean {
  return run.nativeRef === null && run.title === TITLE && hasTable(db, 'managed_plan_upgrade') &&
    !!planUpgradeReport(db, run.id)
}
