import { codeReviewOperation, linearBinding, issueHashes, scopedWrite, trackerWrite, verifiedOperation, type TrackerWrite } from './trackerWrite'
import { isDeepStrictEqual } from 'node:util'
import { realpathSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { isAbsolute, normalize } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { isRecord } from '../../shared/guards'
import { ticketCompletion, TICKET_MODES, type TicketCompletion, type TicketMode } from '../../shared/ticketBehavior'
import { isTrackerDecision, LINEAR_ESTIMATE_GUIDANCE, ROUTINE_ACTIONS, TICKET_COST_GUIDANCE, TRACKER_ACTIONS, TRACKER_DEFAULTS, TRACKER_KINDS, trackerActions, type TrackerAction, type TrackerPolicy, type TrackerScope } from '../../shared/trackerPermissions'
import { SESSION_ID } from '../../shared/orbitLinks'
import { parseCardKey, sessionRefKey } from '../../shared/board'
import { isCliProvider, type CliProvider } from '../../shared/types'
import { stmt } from '../store/db'
import { directoryIdentity } from '../paths'
import { getRun, newestRunOf, parentOf } from '../store/runs'
import { priorTicketDecision, invalidateTicketDecision } from '../providers/codex/ticketDecision'
import { getSetting } from '../store/settings'

// Resolving '..' lexically could cross a symlink into a different project.
function validProject(folder: string): boolean {
  return isAbsolute(folder) && !folder.split('/').includes('..') && normalize(folder) !== '/' &&
    folder.length <= 4096 && !folder.includes('\0')
}

function scopeKey(scope: TrackerScope): string {
  if (scope === null) return 'global'
  if ('folder' in scope) return 'folder:' + normalize(scope.folder).replace(/\/$/, '')
  return 'session:' + sessionRefKey(scope.provider, scope.nativeRef)
}

export function parseTrackerScope(raw: unknown): TrackerScope {
  if (raw === null) return null
  if (isRecord(raw)) {
    const { folder, provider, nativeRef } = raw
    if (typeof folder === 'string' && validProject(folder)) return { folder }
    if (isCliProvider(provider) && typeof nativeRef === 'string' && SESSION_ID.test(nativeRef)) {
      return { provider, nativeRef }
    }
  }
  throw new Error('Choose a project folder or a session.')
}

export function parseTrackerPolicy(scope: TrackerScope, raw: unknown): TrackerPolicy {
  if (!isRecord(raw) || !isRecord(raw.rules)) throw new Error('Invalid tracker permissions.')
  if (Object.keys(raw.rules).some(key => !Object.hasOwn(TRACKER_DEFAULTS, key))) throw new Error('Invalid tracker permission.')
  const rules: TrackerPolicy['rules'] = {}
  for (const action of trackerActions) {
    const value = raw.rules[action]
    if (value === undefined) continue
    if (!isTrackerDecision(value) || (scope && 'nativeRef' in scope && value === 'allow')) throw new Error('Invalid tracker permission.')
    rules[action] = value
  }
  if (raw.destination === undefined) return { rules }
  if (!scope || !('folder' in scope) || !isRecord(raw.destination)) throw new Error('Choose a project for this destination.')
  if ('linear' in raw.destination) throw new Error('Reopen How Orbit works to review this destination.')
  const { kind, name } = raw.destination
  const selected = TRACKER_KINDS.find((item) => item === kind)
  if (!selected || typeof name !== 'string' || !name.trim() || name.length > 160 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new Error('Enter a tracker and its destination.')
  }
  return { rules, destination: { kind: selected, name: name.trim() } }
}

interface ApprovalIdentity {
  directory: string
  previous?: TrackerAction[]
}

export function projectIdentity(folder: string): ApprovalIdentity | null {
  try {
    const directory = directoryIdentity(folder)
    return directory ? { directory } : null
  } catch {
    return null
  }
}

export function launchDirectory(db: DatabaseSync, runId: string): string | null | undefined {
  return stmt(db, 'SELECT directory FROM tracker_run_folders WHERE run_id = ?').get(runId)?.directory as string | null | undefined
}

interface StoredPolicy extends TrackerPolicy {
  identity?: ApprovalIdentity
  // An automatic Ask on upgrade must yield to a later global Deny.
  review?: TrackerAction[]
}

// Settings reads omit runId. A session with no verified launch passes null.
function policyRow(db: DatabaseSync, key: string, runId?: string | null, globalRules?: TrackerPolicy['rules']): { policy: TrackerPolicy; revision: string; identity?: ApprovalIdentity; review?: TrackerAction[]; restricted?: 'retired' | 'unverified' } {
  const row = stmt(db, 'SELECT body, revision FROM tracker_policies WHERE scope = ?').get(key) as { body: string; revision: string } | undefined
  if (!row) return { policy: { rules: {} }, revision: '' }
  const { identity, destination, rules, review } = JSON.parse(row.body) as StoredPolicy
  // Project only current fields. An old team or account grant must never authorize a provider connector.
  const policy: TrackerPolicy = { rules: {} }
  if (destination) policy.destination = { kind: destination.kind, name: destination.name }
  const retired = key.startsWith('folder:') && ((destination && 'linear' in destination) || (identity && 'account' in identity))
  for (const action of trackerActions) if (rules[action]) policy.rules[action] = rules[action]
  if (review && key.startsWith('folder:')) {
    const inherited = globalRules ?? policyRow(db, 'global').policy.rules
    for (const action of review) {
      if (inherited[action] === 'deny') delete policy.rules[action]
      else policy.rules[action] = 'ask'
    }
  }
  if (identity || retired) {
    const current = identity && projectIdentity(key.slice('folder:'.length))
    const launch = identity && runId && launchDirectory(db, runId)
    if (identity && (identity.directory !== current?.directory || (runId && launch !== undefined && launch !== identity.directory))) {
      for (const action of trackerActions) if (policy.rules[action] === 'allow') delete policy.rules[action]
      // A fresh session in a replacement folder can confirm a new destination.
      // A stale or invalidated launch cannot make that request.
      const staleLaunch = runId && (!launch || launch !== current?.directory)
      return { policy: { rules: policy.rules }, review, restricted: staleLaunch ? 'unverified' : undefined, revision: row.revision + ':unavailable' }
    }
    if (retired || (runId !== undefined && !launch)) {
      const inherited = globalRules ?? policyRow(db, 'global').policy.rules
      const pending: TrackerAction[] = []
      for (const action of trackerActions) {
        // Older runs retain only routine permissions they already had for this exact destination.
        if (!retired && runId && launch === undefined && identity?.previous?.includes(action)) continue
        if ((policy.rules[action] ?? inherited[action]) === 'allow') {
          // Leave inherited denials in the global policy when another action is saved.
          if (retired && TRACKER_DEFAULTS[action] === 'ask') pending.push(action)
          if (inherited[action] === 'deny' && TRACKER_DEFAULTS[action] === 'ask') delete policy.rules[action]
          else policy.rules[action] = TRACKER_DEFAULTS[action]
        }
      }
      return { policy, restricted: retired ? 'retired' : 'unverified', review: pending, revision: row.revision + (retired ? ':retired' : ':unverified'), identity: current ?? undefined }
    }
  }
  return { policy, revision: row.revision, identity, review }
}

export const trackerPolicy = (db: DatabaseSync, scope: TrackerScope): TrackerPolicy => policyRow(db, scopeKey(scope)).policy

// Older destinations entered in Settings may only have a path. Reconfirm the folder
// before extending automatic access to whatever is now at that path.
export function editableTrackerPolicy(db: DatabaseSync, scope: TrackerScope) {
  const { policy, identity, restricted } = policyRow(db, scopeKey(scope))
  if (!scope || !('folder' in scope)) return policy
  const directory = identity?.directory ?? projectIdentity(scope.folder)?.directory ?? null
  return { ...policy, directory, confirmDestination: !!policy.destination && (!identity || !!restricted) }
}

export function saveTrackerPolicy(db: DatabaseSync, scope: TrackerScope, policy: TrackerPolicy, identity?: ApprovalIdentity): TrackerPolicy {
  const inherited = identity ? trackerPolicy(db, null).rules : undefined
  const old = scope && 'folder' in scope ? policyRow(db, scopeKey(scope), undefined, inherited) : undefined
  const unchanged = old && isDeepStrictEqual(old.policy.destination, policy.destination)
  // A rename or unrelated approval does not settle a pending action, even while a global Deny hides it.
  const review = old?.review?.filter(action => policy.rules[action] === old.policy.rules[action])
  if (identity && old && inherited) {
    // A new destination must not activate grants left over from the old global editor.
    // Keep only explicit approvals for this destination.
    if (!unchanged && policy.destination) {
      const rules = { ...policy.rules }
      for (const action of trackerActions) {
        if (!rules[action] && inherited[action] === 'allow') rules[action] = TRACKER_DEFAULTS[action]
      }
      policy = { ...policy, rules }
    }
    const previous = ROUTINE_ACTIONS.filter(action =>
      (!old.identity || old.identity.previous?.includes(action)) &&
      (old.policy.rules[action] ?? inherited[action]) === 'allow' &&
      (policy.rules[action] ?? inherited[action]) === 'allow')
    identity = { ...identity, previous: unchanged ? previous : [] }
  }
  const body = JSON.stringify({ ...policy, identity, review: review?.length ? review : undefined })
  stmt(db, `INSERT INTO tracker_policies (scope, body, revision) VALUES (?, ?, ?)
    ON CONFLICT(scope) DO UPDATE SET body = excluded.body, revision = excluded.revision WHERE body <> excluded.body`).run(scopeKey(scope), body, randomUUID())
  return policy
}

// Settings can remain open while an approval dialog saves a project policy.
export function saveEditedPolicy(db: DatabaseSync, scope: TrackerScope, raw: unknown, original: unknown) {
  const current = policyRow(db, scopeKey(scope))
  if (!isDeepStrictEqual(current.policy, parseTrackerPolicy(scope, original))) {
    throw new Error('Tracker permissions changed. Reopen How Orbit works and review your edits before saving.')
  }
  const next = parseTrackerPolicy(scope, raw)
  const changedDestination = !isDeepStrictEqual(current.policy.destination, next.destination)
  if (scope && 'folder' in scope && (changedDestination || (next.destination && (!current.identity || current.restricted)))) {
    if (changedDestination && trackerActions.some((action) => next.rules[action] === 'allow')) {
      throw new Error('Remove standing approvals before changing the tracker destination.')
    }
    const identity = projectIdentity(scope.folder) ?? undefined
    if (next.destination && (!identity || !isRecord(original) || original.directory !== identity.directory)) {
      throw new Error('The project folder changed. Reopen Settings and choose the folder again.')
    }
    const saved = saveTrackerPolicy(db, scope, next, next.destination ? identity : undefined)
    return { ...saved, directory: identity?.directory ?? null }
  }
  return saveTrackerPolicy(db, scope, next, current.identity)
}

// Keep tracker restrictions across a handoff without granting family access. Read the source
// alongside the provider refusal, including during dispatch before a native ref has been saved.
function trackerAncestry(db: DatabaseSync, key: string, runId?: string) {
  const card = parseCardKey(key)
  const session = card?.kind === 'session' ? card : null
  return stmt(db, `SELECT (SELECT CASE WHEN typeof(operation) = 'text' THEN operation ELSE '' END
    FROM tracker_provider_refusals WHERE session_key = ?) AS refusal,
    coalesce((SELECT source_key FROM project_ticket_starts WHERE run_id = ?),
      (SELECT s.source_key FROM runs r JOIN project_ticket_starts s ON s.run_id = r.id
       WHERE r.provider = ? AND r.native_ref = ? LIMIT 1),
      (SELECT source_key FROM parent_session_starts WHERE run_id = ?),
      (SELECT s.source_key FROM runs r JOIN parent_session_starts s ON s.run_id = r.id
       WHERE r.provider = ? AND r.native_ref = ? LIMIT 1)) AS source`)
    .get(key, runId ?? null, session?.provider ?? null, session?.nativeRef ?? null,
      runId ?? null, session?.provider ?? null, session?.nativeRef ?? null) as { refusal: string | null; source: string | null }
}

/** Connector hints only need the inherited refusal, never the project's rules or account. */
function trackerRestrictions(db: DatabaseSync, session: TrackerScope, runId?: string, visit?: (key: string) => void) {
  const visited = new Set<string>()
  let key = session && 'nativeRef' in session ? sessionRefKey(session.provider, session.nativeRef) : null
  const initialKey = key
  if (!key && runId) {
    // A child's MCP server can ask for tools before the provider assigns its session ID.
    const launch = stmt(db, 'SELECT coalesce((SELECT source_key FROM project_ticket_starts WHERE run_id = ?), ' +
      '(SELECT source_key FROM parent_session_starts WHERE run_id = ?), ' +
      '(SELECT parent_ref FROM runs WHERE id = ?)) AS source').get(runId, runId, runId)
    if (typeof launch?.source === 'string') key = launch.source
  }
  const refusedOperations = new Set<TrackerWrite>()
  const edits = new Set<string>()
  const completions = new Set<string>()
  let unknownRefusal = false
  let legacyProjectRefusal = false
  const inheritedProjectChanges: string[] = []
  const inheritedTicketChanges = new Set<string>()
  // Follow restrictions across provider and folder changes.
  while (key && !visited.has(key) && visited.size < 32) {
    visited.add(key)
    visit?.(key)
    const ancestry = trackerAncestry(db, key, key === initialKey ? runId : undefined)
    if (ancestry.refusal !== null) {
      // Old rows start with one bare category. Only a known project operation is
      // distinct from issue work. Later, delimited denials still apply individually.
      const refusal = priorTicketDecision(db, key, ancestry.refusal)
      const legacy = !refusal.startsWith('|')
      const values = refusal.slice(legacy ? 0 : 1).split('|')
      for (const [index, value] of values.entries()) {
        const scoped = !legacy || index > 0 ? scopedWrite(value) : undefined
        if (scoped) {
          if (key !== initialKey) inheritedTicketChanges.add(key)
          const denied = scoped.effect === 'ticket edit' ? edits : completions
          for (const hash of scoped.targets) denied.add(hash)
          continue
        }
        const operation = verifiedOperation(value)
        if (legacy && index === 0) {
          if (operation === 'project change' || operation === 'project creation' || operation === 'project deletion') legacyProjectRefusal = true
          else unknownRefusal = true
        }
        if (operation === 'project change' && key !== initialKey) inheritedProjectChanges.push(key)
        if (operation === 'ticket save') {
          // Some providers omit the arguments that distinguish create from update.
          refusedOperations.add('ticket creation')
          refusedOperations.add('ticket change')
        } else if (operation) refusedOperations.add(operation)
        else unknownRefusal = true
      }
    }
    key = ancestry.source ?? parentOf(db, key)
  }
  // A separate project request cannot undo a scoped issue decision. Any
  // additional or unidentified denial keeps whole-project writes blocked.
  const localIssuesOnly = !!initialKey && visited.size === 1 && !key && !unknownRefusal && !refusedOperations.size && !!(edits.size || completions.size)
  return { localIssuesOnly, refused: unknownRefusal || refusedOperations.size > 0 || edits.size > 0 || completions.size > 0, edits, completions, refusedOperations, unknownRefusal, legacyProjectRefusal, inheritedTicketChanges, inheritedProjectChanges, incomplete: !!key }
}

// Honor ordinary subfolder/.. paths, but never collapse a symlink into a different project.
function trackerFolder(folder: string | null): string | null {
  if (!folder?.split('/').includes('..')) return folder
  const normalized = normalize(folder).replace(/\/$/, '')
  try {
    return realpathSync.native(folder) === realpathSync.native(normalized) ? normalized : null
  } catch {
    return null
  }
}

export function effectiveTrackerPolicy(db: DatabaseSync, path: string | null, session: TrackerScope, runId?: string, linearIssueIds?: unknown) {
  const folder = trackerFolder(path)
  const ambiguous = path !== null && folder === null
  const savedMode = getSetting(db, 'tickets.mode')
  const savedCompletion = getSetting(db, 'tickets.completion')
  const mode = TICKET_MODES.find(value => value === savedMode)
  const completion = ticketCompletion(mode, savedCompletion)
  const global = policyRow(db, 'global')
  const project = folder && validProject(folder) ? policyRow(db, scopeKey({ folder }), runId ?? (session ? null : undefined), global.policy.rules) : null
  const automatic = mode === 'automatic'
  const unverified = automatic && project?.restricted === 'unverified'
  const needsConfirmation = automatic && !!project?.policy.destination && (!project.identity || project.restricted === 'retired')
  const destination = needsConfirmation ? undefined : project?.policy.destination
  // Automatic access belongs to the mode, never to a saved action. Apply it before session restrictions.
  const standingRules = { ...TRACKER_DEFAULTS }
  if (!automatic || (unverified && destination)) Object.assign(standingRules, global.policy.rules, project?.policy.rules)
  else if (destination) for (const action of trackerActions) standingRules[action] = 'allow'
  const sessionRestrictions = new Set<TrackerAction>()
  const revisions = [global.revision, project?.revision ?? '']
  const { localIssuesOnly, refused, edits, completions, refusedOperations, unknownRefusal, legacyProjectRefusal, inheritedTicketChanges, inheritedProjectChanges, incomplete } = trackerRestrictions(db, session, runId, key => {
    const local = policyRow(db, 'session:' + key)
    revisions.push(key, local.revision)
    for (const action of trackerActions) {
      const restriction = local.policy.rules[action]
      if (restriction) sessionRestrictions.add(action)
      if (restriction === 'deny' || (restriction === 'ask' && standingRules[action] === 'allow')) standingRules[action] = restriction
    }
  })
  const scopeBlocked = incomplete || ambiguous
  if (scopeBlocked) for (const action of trackerActions) standingRules[action] = 'deny'

  if (mode || completion) revisions.push(JSON.stringify([mode, completion]))
  const rules = { ...standingRules }
  const perWriteApproval: TrackerAction[] = mode === 'ask' ? trackerActions : completion === 'ask' ? ['close'] : []
  for (const action of perWriteApproval) if (rules[action] === 'allow') rules[action] = 'ask'
  if (completion === 'open') rules.close = 'deny'
  if (mode === 'off') for (const action of trackerActions) rules[action] = 'deny'
  // A first destination would activate these grants even if a session or preference temporarily masks them.
  const requiresSettings = !destination && (automatic
    ? scopeBlocked || sessionRestrictions.size === trackerActions.length
    : trackerActions.some(action =>
      (project?.policy.rules[action] ?? global.policy.rules[action]) === 'allow' &&
      (!ROUTINE_ACTIONS.some(routine => routine === action) || rules[action] !== 'allow')))
  // Filter both sets against the session rules before ticket-specific denials
  // narrow them. Refusing an issue edit cannot decide a milestone edit.
  const managed: string[] = []
  const checked = issueHashes(linearIssueIds)
  const overlaps = (denied: Set<string>) => denied.size > 0 && (!checked || [...checked].some(hash => denied.has(hash)))
  const editBlocked = overlaps(edits)
  const completionBlocked = overlaps(completions)
  let canCheckIssues = false
  let separateProjectCreation = false
  if (refused) {
    const scoped = !unknownRefusal && !scopeBlocked && destination?.kind === 'Linear' && !!project?.identity && !project.restricted
    if (scoped && automatic) {
      separateProjectCreation = localIssuesOnly && rules.create === 'allow'
      for (const [operation, action, label] of managedWrites) {
        if (rules[action] === 'allow' && !refusedOperations.has(operation)) managed.push(label)
      }
      if (rules.update === 'allow' && !editBlocked && !refusedOperations.has('ticket change')) managed.push('Organize issues')
    }
    canCheckIssues = scoped && !refusedOperations.has('ticket change') &&
      ((editBlocked && rules.update === 'allow') || (completionBlocked && rules.close === 'allow'))
    if (editBlocked) rules.update = 'deny'
    if (completionBlocked) rules.close = 'deny'
    for (const action of trackerActions) {
      const operation = ticketOperations[action]
      if (!scoped || rules[action] !== 'allow' || !operation || refusedOperations.has(operation)) rules[action] = 'deny'
    }
  }
  const ticketScope = { canCheckIssues, edits: !!edits.size, completions: !!completions.size, checked: !!checked, editBlocked, completionBlocked }
  return { destination, rules, managed, separateProjectCreation, ticketScope, standingRules, mode, completion, needsConfirmation, unverified, scopeBlocked, perWriteApproval, sessionRestrictions, requiresSettings, refused, refusedOperations, legacyProjectRefusal, inheritedTicketChanges, inheritedProjectChanges, revision: JSON.stringify(revisions) }
}

const ticketOperations: Partial<Record<TrackerAction, TrackerWrite>> = {
  create: 'ticket creation', update: 'ticket change', close: 'ticket change', comment: 'comment',
}

// Project actions use the same session restrictions as their ticket equivalents.
// These are existing-project actions only. Creation needs separate user intent.
const managedWrites = [
  ['milestone creation', 'create', 'Create milestones'],
  ['milestone edit', 'update', 'Edit milestones'],
  ['project edit', 'update', 'Change project details or status short of completion'],
  ['project update posting', 'comment', 'Post project updates'],
  ['project update edit', 'update', 'Edit project updates'],
  ['project edit', 'close', 'Complete the project'],
  ['milestone edit', 'close', 'Complete milestones'],
] as const satisfies readonly (readonly [TrackerWrite, TrackerAction, string])[]

const trackerNames = new Set(TRACKER_KINDS.filter(kind => kind !== 'Other').map(kind => kind.toLowerCase()))

const labelKey = (label: string) => label.trim().toLowerCase().replace(/[ _-]+/g, ' ')

/** Keep custom labels local to the same ancestry that supplied the restriction, even in Scratch. */
export function connectorRestriction(db: DatabaseSync, session: TrackerScope, runId: string, ...projects: (string | null)[]) {
  const keys: string[] = []
  const restrictions = trackerRestrictions(db, session, runId, key => keys.push(key))
  const { refused, incomplete, unknownRefusal, refusedOperations } = restrictions
  if (!refused && !incomplete) return
  const note = refused ? REFUSAL : UNKNOWN_TRACKER_SCOPE
  let custom: Set<string> | undefined
  function customLabels() {
    if (custom) return custom
    custom = new Set<string>()
    const folders = new Set(projects)
    for (const key of keys) {
      const ref = parseCardKey(key)
      if (ref?.kind !== 'session') continue
      const row = stmt(db, 'SELECT folder FROM runs WHERE provider = ? AND native_ref = ? ORDER BY started_at DESC, rowid DESC LIMIT 1')
        .get(ref.provider, ref.nativeRef)
      if (typeof row?.folder === 'string') folders.add(row.folder)
    }
    for (const path of folders) {
      const folder = trackerFolder(path)
      if (!folder || !validProject(folder)) continue
      // Refusals still cover saved custom trackers awaiting destination confirmation.
      const destination = trackerPolicy(db, { folder }).destination
      if (destination?.kind === 'Other') custom.add(labelKey(destination.name))
    }
    return custom
  }
  const ticketScope = restrictions.edits.size || restrictions.completions.size
  const guidance = !unknownRefusal && !incomplete ? SCOPED_REFUSAL : note
  // A withheld requirement cannot launch a worker. Discovery can distinguish
  // an actual refusal from an operation requiring more evidence in the lead.
  const stop = { access: refused ? 'denied' : 'unverified', note } as const
  const pending = (reason: string) => ({ access: 'unverified', note: SCOPED_REFUSAL + ' ' + reason } as const)
  function check(service: string, operation?: string) {
    const name = labelKey(service)
    const parts = name.split(/[^a-z0-9]+/)
    if (name === 'linear' && !incomplete && !unknownRefusal) {
      if (!operation) return
      const effect = linearBinding(operation, name)?.effect
      if (!effect) return stop
      if (effect === 'read') return
      if (refusedOperations.has(effect)) return stop
      if (effect === 'project creation' && restrictions.localIssuesOnly) return pending(projectRequest)
      if (effect === 'ticket change' && ticketScope) return pending(issueCheck)
      if (effect === 'ticket save') {
        if (ticketScope || refusedOperations.has('ticket creation') || refusedOperations.has('ticket change')) return stop
        return
      }
      if (managedWrites.some(([operation]) => operation === effect)) {
        if (refusedOperations.has('project change')) return pending(broadProjectWarning)
        return
      }
      if (!Object.values(ticketOperations).includes(effect)) return stop
      return
    }
    if (parts.includes('linear') || parts.includes('jira') || parts.includes('asana')) return stop
    if (operation && /(?:^|[^a-z])(?:tickets?|issues?)(?:$|[^a-z])/i.test(operation)) return stop
    // Only look up custom destinations when the built-in rules haven't already blocked the operation.
    if (name === 'other' || parts.some(part => trackerNames.has(part))) {
      if (!operation) return stop
      if (!codeReviewOperation(operation, service) && (/issue|ticket|comment|page/i.test(operation) || trackerWrite(operation, { server: name }))) return stop
    }
    if (customLabels().has(name)) return stop
  }
  return { guidance, check, blocks: (service: string, operation?: string) => !!check(service, operation) }
}

export function recordTrackerRefusal(db: DatabaseSync, provider: CliProvider, nativeRef: string, operation?: TrackerWrite): void {
  // Preserve single-category rows. NULL always wins, including legacy unscoped refusals.
  if (provider === 'codex') invalidateTicketDecision(db, sessionRefKey(provider, nativeRef))
  const category = operation && scopedWrite(operation) ? operation : verifiedOperation(operation ?? null)
  stmt(db, `INSERT INTO tracker_provider_refusals (session_key, operation) VALUES (?, ?)
    ON CONFLICT(session_key) DO UPDATE SET operation = nullif(operation, '') || excluded.operation
    WHERE typeof(operation) = 'text' AND (excluded.operation IS NULL OR instr('|' || operation || '|', excluded.operation || '|') = 0)`)
    .run(sessionRefKey(provider, nativeRef), category ? '|' + category : null)
}

const stopAfterRefusal =
  'stop the tracker operation and report the provider decision. Project approval cannot clear a provider refusal. ' +
  'Do not ask for approval again or retry through another tool, identity or destination.'

const uncertainWrite = 'Check uncertain results before another write. Leave an unconfirmed change pending to avoid duplicates.'

const issueCheck = 'For independent edits, organization or closures, check tracker_permissions with linearIssueIds containing every proposed Linear issue UUID. Never retry a refused effect.'

const bulkEvidence = 'Before any bulk closure, show evidence for each ticket’s acceptance criteria and required shipping. Leave partial or unverified tickets open.'

const common =
  'These are Orbit user settings. Follow stricter session instructions, provider decisions and connector access restrictions. ' +
  'Keep tracking work after unexpected errors. ' + uncertainWrite + ' Omit unauthorized extras such as private links. ' +
  'If a provider refuses a tracker operation or disclosure, ' + stopAfterRefusal +
  ' Recheck tracker_permissions and continue independent permitted tracking. Never repeat the refused effect or disclosure. If blocked, record progress and pending tracker changes in this session. ' +
  bulkEvidence + ' ' + TICKET_COST_GUIDANCE + ' A ticket template can request a cost before closing. Keep costs out of other trackers. ' + LINEAR_ESTIMATE_GUIDANCE + ' '

export const REFUSAL = 'The provider declined a tracker action in this session or one of its parent sessions, so ' +
  stopAfterRefusal + ' Keep progress and pending tracker changes in this session when blocked.'

export const SCOPED_REFUSAL = 'A provider refused a specific tracker operation. Never repeat it or its disclosure. Check tracker_permissions for independent ticket work and managed project actions.'

const broadProjectWarning = 'The recorded project change may refer to a project edit, milestone or progress update. ' +
  'Before any such action, verify every original provider decision, including those in this session. Only proceed with a different, clearly independent operation. ' +
  'If its scope is unclear, leave that action pending.'

export const UNKNOWN_TRACKER_SCOPE = 'Cannot verify tracker permissions across this session’s ancestry. Stop the tracker operation.'

export function trackerBlock(db: DatabaseSync, session: TrackerScope, runId: string) {
  const { refused, unknownRefusal, incomplete } = trackerRestrictions(db, session, runId)
  if (refused) return unknownRefusal || incomplete ? REFUSAL : SCOPED_REFUSAL
  return incomplete ? UNKNOWN_TRACKER_SCOPE : undefined
}

const projectRequest = 'Check tracker_permissions in the requesting session. Creating a project requires a separate explicit user request. A handoff grants no permission.'

const linearProjectGuidance =
  'Before proposing or creating a Linear project, even to group tickets, verify the authorized workspace and team. If unclear, pause. Search only there, including completed projects. ' +
  'For every plausible match, even one, compare scope, exclusions, milestones and open and completed issues with the requested outcome. ' +
  'Explain the fit. Reuse a clear match. Pause if evidence is missing or ambiguous. ' +
  'Create only if none fits and project creation is authorized. Moving tickets requires update permission.'

export const DEFAULT_TRACKER_GUIDANCE = common + linearProjectGuidance +
  ' No verified project tracker is configured here. Ask the user to name and authorize a destination and the action before writing. Do not infer sensitive sharing or deletion permission.'

// Another app owns the queue and can consume it after a revocation. Never enqueue a grant.
export const QUEUED_TRACKER_GUIDANCE = common +
  'Queued turn. Before proposing a Linear project or making any tracker write or disclosure, read tracker_permissions at execution if listed. ' +
  'Without current Orbit policy, do not write or disclose. Do not propose a project. Report the missing check. ' +
  'Follow the current policy even if the queued message includes approval. If permitted, close only tickets associated with this work.'

export function queuedTrackerGuidance(guidance: string): string {
  if (guidance.startsWith(REFUSAL)) return guidance
  const split = guidance.indexOf('\n')
  return guidance.startsWith(SCOPED_REFUSAL) && split > 0
    ? guidance.slice(0, split + 1) + QUEUED_TRACKER_GUIDANCE
    : QUEUED_TRACKER_GUIDANCE
}

const modeGuidance = {
  automatic: 'Manage tickets automatically for this work. Use allowed actions without asking again.',
  ask: 'Ask the user for explicit approval before each ticket write or disclosure. A standing project approval does not replace this confirmation.',
  requested: 'Propose or make ticket writes or disclosures only when the user explicitly requests the ticket action. Follow the tracker permissions for that action.',
  off: 'Routine ticket writes are off. Do not create, update, comment on, or complete tickets.',
} satisfies Record<TicketMode, string>

const completionGuidance = {
  verified: 'When the ticket mode and permissions allow closure, close only tickets associated with this work. Before closing, verify the work is complete and, when the project requires shipping, verify it shipped. Leave partial work open. After closing, check the tracker to confirm the ticket status.',
  ask: 'When the ticket mode permits closure, ask the user to approve each close. A standing project approval does not replace this confirmation.',
  open: 'Leave tickets open. Do not mark them complete or move them to a completed status.',
} satisfies Record<TicketCompletion, string>

const linearProjectActions = {
  create: 'Create milestones',
  update: 'Edit project details, milestones and updates, change status short of completion, organize issues',
  comment: 'Post project updates and comments',
  close: 'Complete the project and milestones under the same completion rules as tickets',
  conversation: 'Share conversation content',
  delete: 'Delete milestones and project updates',
} satisfies Record<TrackerAction, string>

function actionGroups({ rules, destination }: ReturnType<typeof effectiveTrackerPolicy>, labels: Record<TrackerAction, string>) {
  return (['allow', 'ask', 'deny'] as const).flatMap(decision => {
    const actions = trackerActions.filter(action => (destination || rules[action] !== 'allow' ? rules[action] : 'ask') === decision)
    return actions.length ? [`${decision.toUpperCase()}: ${actions.map(action => labels[action]).join(', ')}.`] : []
  })
}

export function trackerGuidance(policy: ReturnType<typeof effectiveTrackerPolicy>, sourcesReadable = false): string {
  const { rules, destination, mode, completion, managed } = policy
  if (policy.refused) {
    // An inherited decision may cover more than the requested change. Do not
    // expose even membership in the denied batch without source access.
    if (policy.inheritedTicketChanges.size && !sourcesReadable) {
      return REFUSAL + ' Keep all writes pending. Check tracker_permissions for access to the original decisions.'
    }
    const recorded = [...policy.refusedOperations].map(operation => 'Recorded operation: ' + operation + '.')
    const { edits, completions, checked, editBlocked, completionBlocked } = policy.ticketScope
    if (edits) recorded.push('Recorded operation: ticket edit.')
    if (completions) recorded.push('Recorded operation: ticket status change.')
    const remaining = ROUTINE_ACTIONS.filter(action => rules[action] === 'allow')
    if (!destination && (edits || completions)) {
      return [REFUSAL, ...recorded, 'Keep writes pending. Verify the tracker destination in Settings → How Orbit works before checking independent work.'].join(' ')
    }
    if (!destination || (!remaining.length && !managed.length && !policy.ticketScope.canCheckIssues)) return [REFUSAL, ...recorded].join(' ')
    // Only this first line, with reviewed categories and no grants, may travel in a queue.
    const warning = [SCOPED_REFUSAL, ...recorded, policy.legacyProjectRefusal &&
      'Older Orbit versions saved only the first refusal. Verify the requested work is separate from every prior refusal. If uncertain, keep it pending.'].filter(Boolean).join(' ')
    return warning + '\n' + [
      managed.length ? 'Continue independent tracking, including permitted project management.' : 'Continue independent ticket tracking only.', uncertainWrite,
      'Report a refusal once. Do not ask again. Never repeat a refused action or disclosure, even in a different field, tool or session. Honor broader restrictions.',
      'Verify the account and destination with this session’s connector. For this work only at',
      destination.kind, JSON.stringify(destination.name) + '.',
      policy.refusedOperations.has('ticket change') && 'For an older Codex bulk refusal, check tracker_permissions in the original session. Only a verified match can distinguish independent changes. Never retry the refused action.',
      (edits || completions) && 'Before any write, verify every original provider decision, including inherited decisions. If any scope is unclear or broader, keep affected changes pending.',
      (edits || completions) && (checked
        ? 'Edit, organization and completion permissions apply only to the exact Linear issue UUIDs just checked. Recheck any different set.'
        : issueCheck),
      completionBlocked && 'Do not change ticket status or complete tickets in this scope. Permitted edits must leave status unchanged.',
      editBlocked && 'Do not edit or move tickets in this scope. Any permitted closure must change only status.',
      remaining.length ? 'For tickets the remaining permissions are ' + remaining.map(action => TRACKER_ACTIONS[action]).join(', ') + '.' : 'No ticket writes.',
      managed.length && 'Verify the workspace, team and project identity. Only for the existing Linear project you manage for this work, continue these independent actions under the same completion rules as tickets.',
      managed.length && policy.refusedOperations.has('project change') && broadProjectWarning,
      managed.length && 'Permitted actions on the assigned project include ' + managed.join(', ') + '.',
      managed.length && (policy.separateProjectCreation
        ? 'You may create a separate Linear project only if the user explicitly requested it and it is independent of every refusal. An explicit request already given is sufficient. Never delete a project, delete items or include private links. ' + linearProjectGuidance
        : 'Never create or delete a project, delete items or include private links.'),
      'Never share conversation content, private material or costs. Keep any blocked changes in the session.',
      remaining.length && mode && modeGuidance[mode],
      rules.close === 'allow' && bulkEvidence,
      rules.close === 'allow' && completion && completionGuidance[completion],
      managed.length && rules.close !== 'allow' && completion === 'verified' &&
        'For any permitted completion, verify the work is complete and, when required, verify it shipped. Check the resulting status.',
      LINEAR_ESTIMATE_GUIDANCE,
    ].filter(Boolean).join(' ')
  }
  let context = destination
    ? `The configured project tracker is ${destination.kind} at ${JSON.stringify(destination.name)}. Standing permission applies only there, for work the user asked for or the project workflow requires. Do not ask again for allowed actions. `
    : policy.needsConfirmation ? 'Confirm the saved tracker for this folder in Settings → How Orbit works before writing. '
    : 'No project tracker is saved here. '
  if (policy.unverified) context += 'This launch could not be verified. Start a new session for automatic access. '
  if (!destination && !policy.needsConfirmation && !policy.unverified && mode !== 'off') {
    if (policy.requiresSettings) context += 'Set the project destination in Settings → How Orbit works. '
    else if (mode === 'automatic') {
      context += 'Ask once to confirm the project destination using request_project_tracker_approval without actions when available. Until then, require explicit destination and action approval. '
    } else if (mode === 'ask') context += 'Require explicit destination and action approval before each ticket write. '
    else {
      context += 'For a standing project workflow with a known destination, use request_project_tracker_approval when available to ask once in Orbit for the required routine actions. Otherwise require explicit destination and action approval. '
      if (completion === 'ask' || completion === 'open') context += 'Exclude completion from requests for standing project approval. '
    }
  }
  const restricted = trackerActions.filter(action => policy.sessionRestrictions.has(action) && rules[action] === 'ask')
  if (restricted.length) context += 'Session restrictions require one-time approval for ' +
    restricted.map(action => TRACKER_ACTIONS[action]).join(', ') + '. Do not request standing approval for these actions. '
  const groups = actionGroups(policy, TRACKER_ACTIONS)
  const behavior = [mode && modeGuidance[mode], completion && completionGuidance[completion]].filter(Boolean)
  if (!policy.scopeBlocked && mode !== 'off' && (!destination || destination.kind === 'Linear')) {
    if (mode === 'automatic' && destination?.kind === 'Linear' && !policy.unverified) {
      behavior.push(
        'Verify the workspace, team and project identity. Only for the existing Linear project you manage for this work, the user authorizes ALLOW actions without further confirmation.',
        ...actionGroups(policy, linearProjectActions),
        'Creating or deleting a whole project requires separate authorization.',
      )
    }
    behavior.push(linearProjectGuidance)
  }
  if (destination?.kind === 'Linear' && mode !== 'off' && rules.create !== 'deny') {
    behavior.push('If a successful Linear creation lacks a URL, use an authorized lookup of the returned issue ID for its UUID, identifier, title and URL. Never invent a link.')
  }
  return common + context + [...groups, ...behavior, 'Check this session’s provider connector before writing. Unverified discovery alone is inconclusive. Use permitted read-only checks for account and scope. A read cannot authorize a write or clear a refusal.'].join(' ')
}

export function runTrackerGuidance(db: DatabaseSync, runId: string, readableSources?: (keys: string[]) => string[], linearIssueIds?: unknown): string {
  const row = stmt(db, 'SELECT provider, folder, native_ref FROM runs WHERE id = ?').get(runId)
  if (!row || !isCliProvider(row.provider)) return DEFAULT_TRACKER_GUIDANCE
  const session = typeof row.native_ref === 'string' ? { provider: row.provider, nativeRef: row.native_ref } : null
  const policy = effectiveTrackerPolicy(db, typeof row.folder === 'string' ? row.folder : null, session, runId, linearIssueIds)
  // Only explicit checks may point to readable sources. Never put a session
  // address in startup guidance, discovery or a queue.
  if (!readableSources) return trackerGuidance(policy)
  const sources = new Set(policy.inheritedTicketChanges)
  if (policy.managed.length) for (const key of policy.inheritedProjectChanges) sources.add(key)
  if (!sources.size) return trackerGuidance(policy)
  const links = readableSources([...sources])
  const missing = links.length < sources.size
  if (missing && policy.inheritedTicketChanges.size) {
    return REFUSAL + ' Some inherited decisions have no readable source here. Keep all writes pending.'
  }
  const guidance = trackerGuidance(policy, true)
  if (guidance.startsWith(REFUSAL)) return guidance
  return [
    guidance,
    missing && 'Some inherited decisions have no readable source here. Keep affected project actions pending until every decision is verified.',
    links.length && 'Use read_session to check the provider notices in these accessible source transcripts. Keep these references local.',
    ...links,
  ].filter(Boolean).join(' ')
}

export function codexTrackerGuidance(db: DatabaseSync, nativeRef: string, runId?: string): string {
  const run = runId ? getRun(db, runId) : newestRunOf(db, 'codex', nativeRef)
  const folder = run?.folder ??
    (stmt(db, "SELECT folder FROM external_sessions WHERE provider = 'codex' AND native_ref = ?").get(nativeRef)?.folder as string | null | undefined)
  const policy = effectiveTrackerPolicy(db, folder ?? null, { provider: 'codex', nativeRef }, run?.id)
  return trackerGuidance(policy)
}
