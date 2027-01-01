import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { HIDDEN_KEY, isHiddenProvider, parseHidden } from '../../shared/agents'
import type { HomeProject, LinkedWorkSource, NativeProject, ProjectEdit, SessionProjects, WorkRelation } from '../../shared/linkedWork'
import { OPAQUE_ID, orbitUrl, parseOrbitTarget, parseOrbitUrl, sessionLink } from '../../shared/orbitLinks'
import type { ChangeEvent } from '../../shared/types'
import { linearKey, projectName } from '../projectInputs'
import { isDismissedSessionLink, resolveLink } from '../deepLink'
import { linkWork, objectUrl, unlinkWork } from './linkedWork'
import { getSetting } from './settings'
import { afterCommit, stmt, transaction } from './sqlite'
import { onTicketAddress, onWorkerAddress } from './runs'
import { delegationRelations } from './workTopics'

type Change = Extract<ChangeEvent, { kind: 'sessionProjects' }>
const listeners = new WeakMap<DatabaseSync, (change: Change) => void>()
export function onProjectChange(db: DatabaseSync, notify: (change: Change) => void) {
  listeners.set(db, notify)
  onTicketAddress(db, (runId, url) => {
    const row = stmt(db, `SELECT p.*, s.issue_uuid FROM project_ticket_starts s JOIN native_projects p ON p.id=s.project_id
      WHERE s.run_id=? AND s.linear_key=p.linear_key`).get(runId) as (Stored & { issue_uuid: string }) | undefined
    if (!row || !parseOrbitUrl(url)) return
    const target = project(row)
    if (linkWork(db, url, target.url, 'agent')) membershipChanged(db, url, target, true, 'agent', row.issue_uuid)
  })
  onWorkerAddress(db, url => {
    const projectIds = delegatedProjectLinks(db, url, delegationRelations(db, url)).map(p => p.url.slice(PREFIX.length))
    if (projectIds.length) notify({ kind: 'sessionProjects', url, projectIds, members: [{ url, role: 'worker' }] })
  })
}

// Notify only the edited session and direct workers whose inherited context changed.
// An explicit edge or dismissal always supersedes a parent's membership.
function membershipChanged(db: DatabaseSync, url: string, target: NativeProject, joined: boolean, source: LinkedWorkSource = 'manual', ticketUuid?: string) {
  afterCommit(db, () => {
    const notify = listeners.get(db)
    if (!notify) return
    const members: NonNullable<Change['members']> = [
      { url, role: joined ? 'member' : 'removed', ...(source === 'agent' && { source }) },
    ]
    for (const child of delegationRelations(db, url)) {
      if (child.label !== 'Delegated to') continue
      if (stmt(db, 'SELECT 1 FROM linked_work WHERE first_url = ? AND second_url = ?').get(target.url, child.url)) continue
      if (!joined && delegatedProjectLinks(db, child.url, delegationRelations(db, child.url)).some(p => p.url === target.url)) continue
      members.push({ url: child.url, role: joined ? 'worker' : 'removed' })
    }
    notify({ kind: 'sessionProjects', url, projectIds: [target.id], members, ...(ticketUuid && { ticketUuid }) })
  })
}

type Stored = { id: string; name: string; linear_url: string | null }
function project(row: Stored): NativeProject {
  return { id: row.id, name: row.name, url: orbitUrl({ kind: 'project', id: row.id })!,
    ...(row.linear_url ? { linearUrl: row.linear_url } : {}) }
}

export function nativeProject(db: DatabaseSync, url: string): NativeProject | null {
  const target = typeof url === 'string' && parseOrbitTarget(url)
  if (!target || target.kind !== 'project' || orbitUrl(target) !== url) return null
  const row = stmt(db, 'SELECT * FROM native_projects WHERE id = ?').get(target.id) as Stored | undefined
  return row ? project(row) : null
}

export function projectList(db: DatabaseSync, query: string): NativeProject[] {
  if (typeof query !== 'string' || query.length > 512) throw new Error('Invalid project search')
  const term = query.trim()
  if (term.startsWith('orbit://')) {
    const exact = nativeProject(db, term)
    return exact ? [exact] : []
  }
  return (stmt(db, `SELECT * FROM native_projects WHERE instr(lower(name),lower(?)) > 0
    ORDER BY rowid DESC LIMIT 40`).all(term) as Stored[]).map(project)
}

export function availableProjectSession(db: DatabaseSync, url: string, hidden = parseHidden(getSetting(db, HIDDEN_KEY))) {
  const session = typeof url === 'string' && parseOrbitUrl(url)
  return !!session && sessionLink(session.provider, session.ref) === url && !isHiddenProvider(hidden, session.provider) &&
    !isDismissedSessionLink(db, url) && !!resolveLink(db, session)
}

// Canonical project addresses sort before session addresses. Seek the shared edge
// in the same direction for membership, lookup and rekeying.
function member(db: DatabaseSync, url: string, projectUrl: string) {
  return !!stmt(db, 'SELECT 1 FROM linked_work WHERE first_url = ? AND second_url = ? AND dismissed = 0').get(projectUrl, url)
}
export function projectForSession(db: DatabaseSync, url: string, projectUrl: string): NativeProject | null {
  const match = nativeProject(db, projectUrl)
  return match && availableProjectSession(db, url) && member(db, url, projectUrl) ? match : null
}

const PREFIX = 'orbit://project/'
function memberships(db: DatabaseSync, url: string) {
  const rows = stmt(db, `SELECT p.* FROM linked_work l CROSS JOIN native_projects p
    ON p.id = substr(l.first_url, ?) WHERE l.second_url = ? AND l.dismissed = 0
      AND l.first_url GLOB 'orbit://project/*' ORDER BY p.rowid DESC`).all(PREFIX.length + 1, url) as Stored[]
  return rows.map(project)
}

function checkExternal(db: DatabaseSync, url: string | null, id?: string) {
  if (url === null) return null
  const key = linearKey(url)
  const owner = stmt(db, 'SELECT id FROM native_projects WHERE linear_key = ?').get(key)
  if (owner && owner.id !== id) throw new Error('This Linear project is already linked. Join its existing Orbit project.')
  return key
}

// Connector results identify an effort by workspace and project key, even
// across renamed slugs. Never pick a project on another session by title.
function sessionEdit(db: DatabaseSync, edit: ProjectEdit): ProjectEdit {
  if (edit.action === 'leave' || (edit.action === 'bind' && edit.linearUrl === null))
    throw new Error('Remove project links from the sidebar.')
  if (edit.action === 'join' || !edit.linearUrl) return edit
  const key = linearKey(edit.linearUrl)
  if (stmt(db, 'SELECT 1 FROM dismissed_project_links WHERE linear_key = ?').get(key))
    throw new Error('This Linear link was removed. Restore it from the project sidebar.')
  if (edit.action === 'bind') return edit
  const owner = stmt(db, 'SELECT id FROM native_projects WHERE linear_key = ?').get(key)
  return owner ? { action: 'join', projectUrl: PREFIX + owner.id } : edit
}

function create(db: DatabaseSync, url: string, source: LinkedWorkSource, name: string, linearUrl?: string) {
  const title = projectName(name)
  if (linearUrl === null) throw new Error('Invalid Linear project link.')
  // Only the same session and exact inputs constitute a retry. Similar titles
  // elsewhere are never a reason to merge independently created projects.
  const previous = memberships(db, url).filter(p => p.name === title)
  if (previous.length) {
    if (previous.length === 1 && previous[0]!.linearUrl === linearUrl) return previous[0]!
    throw new Error('This session already has a project with that name. Select it to edit its link.')
  }
  if (source === 'agent' && linearUrl === undefined) {
    const removed = stmt(db, `SELECT 1 FROM linked_work l CROSS JOIN native_projects p
      ON p.id = substr(l.first_url, ?) WHERE l.second_url = ? AND l.dismissed = 1
      AND l.first_url GLOB 'orbit://project/*' AND p.name = ? LIMIT 1`).get(PREFIX.length + 1, url, title)
    if (removed) throw new Error('A project with this name was removed from this session. Restore it from the sidebar.')
  }
  const key = checkExternal(db, linearUrl === undefined ? null : linearUrl)
  const address = objectUrl(db, 'project', randomUUID())
  const id = address.slice(PREFIX.length)
  stmt(db, 'INSERT INTO native_projects (id, name, linear_url, linear_key) VALUES (?, ?, ?, ?)')
    .run(id, title, linearUrl ?? null, key)
  return nativeProject(db, address)!
}

export function editProject(db: DatabaseSync, url: string, input: ProjectEdit, source: LinkedWorkSource = 'manual'): NativeProject {
  return transaction(db, () => {
    if (!availableProjectSession(db, url)) throw new Error('Session no longer available')
    const edit = source === 'agent' ? sessionEdit(db, input) : input
    if (!edit || !['create', 'join', 'leave', 'bind'].includes(edit.action)) throw new Error('Invalid project action')
    const target = edit.action === 'create' ? create(db, url, source, edit.name, edit.linearUrl) : nativeProject(db, edit.projectUrl)
    if (!target) throw new Error('Orbit project not found on this Mac.')
    let changed: boolean
    if (edit.action === 'bind') {
      if (!member(db, url, target.url)) throw new Error('Join this Orbit project before changing its link.')
      const key = checkExternal(db, edit.linearUrl, target.id)
      if (source === 'agent' && target.linearUrl && linearKey(target.linearUrl) !== key)
        throw new Error('This Orbit project already has a different Linear link. Its link is unchanged.')
      changed = stmt(db, 'UPDATE native_projects SET linear_url = ?, linear_key = ? WHERE id = ? AND linear_url IS NOT ?')
        .run(edit.linearUrl, key, target.id, edit.linearUrl).changes !== 0
      if (changed && target.linearUrl && linearKey(target.linearUrl) !== key)
        stmt(db, 'DELETE FROM project_linear_readers WHERE project_id=?').run(target.id)
    } else {
      changed = edit.action === 'leave' ? unlinkWork(db, url, target.url) : linkWork(db, url, target.url, source)
      if (source === 'agent' && !changed && !member(db, url, target.url))
        throw new Error('This project was removed from the session. Rejoin from the sidebar to restore it.')
    }
    if (changed && (edit.action === 'create' || edit.action === 'bind') && edit.linearUrl) {
      // The linking session is a routing hint, never proof of the account.
      const session = parseOrbitUrl(url)
      const hint = session?.provider === 'codex' || session?.provider === 'claude' ? session.provider : null
      stmt(db, 'INSERT OR IGNORE INTO project_linear_readers(project_id, generation, hint) VALUES (?,?,?)')
        .run(target.id, randomUUID(), hint)
    }
    if (changed && source === 'manual' && (edit.action === 'bind' || edit.action === 'create')) {
      if (edit.action === 'bind' && target.linearUrl)
        stmt(db, 'INSERT OR IGNORE INTO dismissed_project_links VALUES (?)').run(linearKey(target.linearUrl))
      if (edit.linearUrl) stmt(db, 'DELETE FROM dismissed_project_links WHERE linear_key = ?').run(linearKey(edit.linearUrl))
    }
    if (changed && edit.action === 'bind') afterCommit(db, () => listeners.get(db)?.({
      kind: 'sessionProjects', url, projectIds: [target.id], metadataChanged: true,
    }))
    else if (changed) membershipChanged(db, url, target, edit.action !== 'leave', source)
    return edit.action === 'bind' ? nativeProject(db, target.url)! : target
  })
}

/** Publish drawer changes when Related work edits a project's session or task links. */
export function changeProjectLink(db: DatabaseSync, from: string, to: string, action: 'link' | 'unlink') {
  for (const [url, other] of [[from, to], [to, from]] as const) {
    const target = typeof url === 'string' && parseOrbitTarget(url)
    if (!target || target.kind !== 'project') continue
    const match = nativeProject(db, url)
    if (!match && action === 'link') throw new Error('Orbit project not found on this Mac.')
    const endpoint = typeof other === 'string' && parseOrbitTarget(other)
    if (!match || !endpoint || (endpoint.kind !== 'session' && endpoint.kind !== 'task')) continue
    if (endpoint.kind === 'session' && action === 'link' && !availableProjectSession(db, other))
      throw new Error('Session no longer available')
    const changed = action === 'link' ? linkWork(db, url, other, 'manual') : unlinkWork(db, url, other)
    if (changed) {
      if (endpoint.kind === 'session') membershipChanged(db, other, match, action === 'link')
      else afterCommit(db, () => listeners.get(db)?.({
        kind: 'sessionProjects', url: orbitUrl(endpoint)!, projectIds: [match.id],
      }))
    }
    return changed
  }
  return action === 'link' ? linkWork(db, from, to, 'manual') : unlinkWork(db, from, to)
}

// Decode only the selected session edges, then seek dismissals by provider and native ref.
const visibleSessions = `parts AS (
    SELECT *, substr(path, 1, instr(path,'/') - 1) AS provider,
      substr(path, instr(path,'/') + 1) AS ref FROM edges
  ), visible AS (
    SELECT * FROM parts p WHERE p.provider NOT IN (SELECT value FROM json_each(?2))
    AND NOT EXISTS (SELECT 1 FROM external_sessions x
      WHERE x.provider = p.provider AND x.native_ref = p.ref AND x.state = 'dismissed')
  )`

const members = `WITH edges AS (
    SELECT second_url AS url, substr(second_url, length('orbit://session/') + 1) AS path
    FROM linked_work WHERE first_url = ?1 AND dismissed = 0 AND second_url GLOB 'orbit://session/*'
  ), ${visibleSessions}`

const homeMembership = `WITH selected AS (
    SELECT value AS id, '${PREFIX}' || value AS address FROM json_each(?1)
  ), edges AS (
    SELECT p.id, l.second_url AS url, substr(l.second_url, length('orbit://session/') + 1) AS path
    FROM selected p CROSS JOIN linked_work l ON l.first_url = p.address
      AND l.dismissed = 0 AND l.second_url GLOB 'orbit://session/*'
  ), ${visibleSessions}
  SELECT id, url, NULL AS task_key FROM visible
  UNION ALL
  SELECT p.id, l.second_url, o.object_key
    FROM selected p CROSS JOIN linked_work l ON l.first_url = p.address
      AND l.dismissed = 0 AND l.second_url GLOB 'orbit://task/*'
    LEFT JOIN orbit_object_ids o ON o.kind = 'task' AND o.id = substr(l.second_url, length('orbit://task/') + 1)`

/** Home resolves availability and status from its board and Tasks projections. */
export function homeProjects(db: DatabaseSync, ids?: unknown): HomeProject[] {
  if (ids !== undefined && (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')))
    throw new Error('Invalid project IDs')
  if (ids?.length === 0) return []
  const stored = (ids === undefined
    ? stmt(db, 'SELECT id, name, linear_url FROM native_projects').all()
    : stmt(db, `SELECT p.id, p.name, p.linear_url FROM json_each(?) ids
        CROSS JOIN native_projects p ON p.id = ids.value`).all(JSON.stringify([...new Set(ids)]))) as Stored[]
  if (!stored.length) return []

  const projects = new Map<string, HomeProject>(stored.map(row => [row.id, { ...project(row), sessions: [], taskIds: [] }]))
  const hidden = parseHidden(getSetting(db, HIDDEN_KEY))
  const links = stmt(db, homeMembership).all(JSON.stringify([...projects.keys()]), JSON.stringify(hidden)) as {
    id: string; url: string; task_key: string | null
  }[]
  for (const { id, url, task_key } of links) {
    const target = parseOrbitTarget(url)
    if (!target || orbitUrl(target) !== url) continue
    const entry = projects.get(id)!
    if (target.kind === 'session') entry.sessions.push(url)
    if (target.kind === 'task') {
      const key = OPAQUE_ID.test(target.id) ? task_key : target.id
      if (key !== null) entry.taskIds.push(key)
    }
  }
  return [...projects.values()]
}

export function panelProjects(db: DatabaseSync, url: string, id?: string, offset = 0): SessionProjects {
  if (id !== undefined) return panelMembers(db, url, id, offset) ?? { projects: [], urls: [], more: false }
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid project offset')
  // Topic evidence belongs in Related work. Only saved memberships have a project page.
  const saved = availableProjectSession(db, url) ? memberships(db, url) : []
  return { projects: saved.map(native => ({ id: native.id, name: native.name, context: [], native })), urls: [], more: false }
}

export function panelMembers(db: DatabaseSync, url: string, id: string, offset: number): SessionProjects | null {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid project offset')
  if (typeof id !== 'string' || !id.startsWith('local_')) return null
  const target = projectForSession(db, url, PREFIX + id)
  if (!target) return null
  const hidden = parseHidden(getSetting(db, HIDDEN_KEY))
  const rows = stmt(db, `${members}
    SELECT url FROM visible v WHERE url <> ?3 AND (
      EXISTS (SELECT 1 FROM runs r WHERE r.provider = v.provider AND r.native_ref = v.ref) OR
      EXISTS (SELECT 1 FROM external_sessions x WHERE x.provider = v.provider AND x.native_ref = v.ref))
    ORDER BY url LIMIT 21 OFFSET ?4`).all(target.url, JSON.stringify(hidden), url, offset)
  return { projects: [], urls: rows.slice(0, 20).map(row => String(row.url)), more: rows.length > 20 }
}

// Delegation supplies live context in both directions without copying membership
// to siblings or granting a worker permission to change the project.
export function delegatedProjectLinks(db: DatabaseSync, url: string, relations: WorkRelation[]): WorkRelation[] {
  if (nativeProject(db, url)) {
    const hidden = parseHidden(getSetting(db, HIDDEN_KEY))
    const rows = stmt(db, `${members}
      SELECT DISTINCT r.provider, r.native_ref AS ref FROM visible v
      CROSS JOIN runs p ON p.provider = v.provider AND p.native_ref = v.ref AND p.origin = 'orbit'
      CROSS JOIN delegation_workers w ON w.lead_id = p.id
      CROSS JOIN runs r ON r.id = w.run_id AND r.origin = 'orbit'
      WHERE r.provider NOT IN (SELECT value FROM json_each(?2))
        AND NOT EXISTS (SELECT 1 FROM external_sessions x
          WHERE x.provider = r.provider AND x.native_ref = r.native_ref AND x.state = 'dismissed')
        AND NOT EXISTS (SELECT 1 FROM linked_work WHERE first_url = ?1
          AND second_url = 'orbit://session/' || r.provider || '/' || r.native_ref)`).all(url, JSON.stringify(hidden))
    return rows.flatMap(row => {
      const worker = 'orbit://session/' + row.provider + '/' + row.ref
      return parseOrbitUrl(worker) ? [{ url: worker, label: 'Delegated work' }] : []
    })
  }
  const leads = relations.filter(r => r.label === 'Delegated by').map(r => r.url)
  if (!leads.length) return []
  const rows = stmt(db, `SELECT DISTINCT l.first_url AS url FROM json_each(?) lead
    CROSS JOIN linked_work l ON l.second_url = lead.value AND l.dismissed = 0
    CROSS JOIN native_projects p ON p.id = substr(l.first_url, ?)
    WHERE l.first_url GLOB 'orbit://project/*' AND NOT EXISTS (
      SELECT 1 FROM linked_work WHERE first_url = l.first_url AND second_url = ?)`).all(JSON.stringify(leads), PREFIX.length + 1, url)
  return rows.map(row => ({ url: String(row.url), label: 'Parent project' }))
}
