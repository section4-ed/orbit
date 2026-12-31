import { linearCapability } from '../../shared/linearCapabilities'
import { sessionRefKey } from '../../shared/board'
import type { DatabaseSync } from 'node:sqlite'
import {
  CAPABILITIES, CAPABILITY_VERSION, MANAGED_TRIGGER_EXAMPLES, automationAvailability,
  capabilityById, findCapabilities, isAutomationCapability, resolveCapability,
  type Capability, type CapabilityScope, type Evidence,
} from '../../shared/capabilities'
import { CHROME_KEYS, isChromeProvider } from '../../shared/chrome'
import type { PluginDiscoveryState } from '../../shared/plugins/discovery'
import { FIND_RELATED_WORK_TOOL, LAUNCHES_TOOL, MANAGED_TOOLS, NATIVE_PROJECT_TOOL, PREFERENCES_TOOL, PROJECT_APPROVAL_TOOL } from '../../shared/sessionToolNames'
import { isCliProvider } from '../../shared/types'
import type { CommandCatalog } from '../skills/catalog'
import type { SitesHub } from '../sites'
import { stmt } from '../store/db'
import { inShift } from '../store/shifts'
import { parentOf } from '../store/runs'
import { isDelegatedWorker } from './delegation'
import { getSetting } from '../store/settings'
import { connectorRestriction, launchDirectory, REFUSAL, SCOPED_REFUSAL } from '../tickets/policy'

const LIMIT = 5

/** MCP has already checked argument types and lengths. Never echo the query or the caller's scope. */
export function discoveryAnswer(args: Record<string, unknown>, scope: CapabilityScope) {
  const exact = typeof args.id === 'string' ? capabilityById(args.id) : undefined
  const entries = args.id !== undefined ? (exact ? [exact] : [])
    : typeof args.topic === 'string' ? findCapabilities(args.topic) : CAPABILITIES
  const alternatives = args.alternatives ? entries[0]?.related.flatMap(id => capabilityById(id) ?? []) ?? [] : []
  const candidates = new Set<Capability>([...entries.slice(0, 1), ...alternatives, ...entries])
  const matches = []
  for (const entry of candidates) {
    const state = resolveCapability(entry, scope)
    if (typeof args.available === 'boolean' && args.available !== (state.supported && state.access === 'available')) continue
    const { id, title, owner, purpose, limitation, related } = entry
    matches.push({ id, title, owner, purpose, ...state, limitation, related })
    if (matches.length === LIMIT) break
  }
  return {
    version: CAPABILITY_VERSION, matches,
    ...(matches.some(({ id }) => isAutomationCapability(id)) && {
      automation: {
        ...automationAvailability(scope),
        examples: MANAGED_TRIGGER_EXAMPLES,
        guidance: 'Use listed tools to request composer review or verify setup. Orbit checks project and agent eligibility when called. An approved local event starts the action. Check recorded deliveries for outcomes.',
      },
    }),
    note: args.id !== undefined && !exact ? 'Unknown or removed feature. Search by topic.'
      : 'Availability describes local support only. Use only listed tools and recheck scope, permissions and access at execution.',
  }
}

export interface DiscoverySources {
  /** Already loaded state only. Discovery never loads or contacts an update service. */
  updater?: () => { staged: boolean } | undefined
  linear?: () => PluginDiscoveryState
  commands?: Partial<Pick<CommandCatalog, 'skillHint'>>
  sites?: () => SitesHub | undefined
}

function linearEvidence(state: PluginDiscoveryState): Evidence {
  switch (state) {
    case 'available': return { access: 'setup', guidance: 'Available in Settings → Plugins. Review the release before installing.' }
    case 'disabled': return { access: 'setup', guidance: 'Disabled. Review the plugin in Settings → Plugins before enabling.' }
    case 'incompatible': return { access: 'setup', guidance: 'Incompatible. Review a compatible release in Settings → Plugins.' }
    case 'installed': return { access: 'setup', guidance: 'Installed without connector access. Check the release and its permissions.' }
    case 'revoked': return { access: 'denied', guidance: 'Plugin approval was revoked. Stop and respect that decision.' }
    case 'setup': return { access: 'setup', guidance: 'Review the pending plugin setup in Settings → Plugins.' }
    case 'enabled': return { access: 'unverified', guidance: 'Plugin enabled. Open the Linear tab to verify the connection and account for linked work.' }
  }
}

/** Only the server supplies runId and bound names. Read no message, instruction, credential or private inventory. */
export function sessionCapabilities(db: DatabaseSync, runId: string, args: Record<string, unknown>, exposed: readonly string[], sources: DiscoverySources) {
  const row = stmt(db, 'SELECT provider, folder, native_ref FROM runs WHERE id = ?').get(runId)
  if (!row || !isCliProvider(row.provider)) throw new Error('No local Orbit session for discovery.')
  const { provider } = row
  const folder = typeof row.folder === 'string' ? row.folder : null
  const session = typeof row.native_ref === 'string' ? { provider, nativeRef: row.native_ref } : null
  // Exact IDs take precedence. A tracker mention must not hide other matches, e.g. a reminder.
  const trackerTopic = args.id === undefined && typeof args.topic === 'string' &&
    /\b(?:linear|jira|issues?|tickets?|tracker)\b/i.test(args.topic)
  let restriction: string | undefined
  let guard: ReturnType<typeof connectorRestriction>
  const trackerRestriction = () => {
    if (restriction === undefined) {
      guard = connectorRestriction(db, session, runId, folder)
      restriction = guard?.guidance ?? ''
    }
    return restriction
  }
  const block = (trackerTopic || args.id === 'linear-projects') && trackerRestriction()
  let child: boolean | undefined
  let worker: boolean | undefined
  const answer = discoveryAnswer(args, {
    provider, exposed,
    evidence(id) {
      const operation = linearCapability(id)
      if (operation && trackerRestriction()) {
        const decision = guard?.check('linear', operation.name)
        if (decision) return { access: decision.access, guidance: decision.note }
      }
      if (id === PROJECT_APPROVAL_TOOL && trackerRestriction()) {
        return { access: 'denied', guidance: restriction === REFUSAL ? 'Provider refusal. Stop the tracker operation.' : restriction }
      }
      if (id === 'request_orbit_restart' || id === PROJECT_APPROVAL_TOOL || id === PREFERENCES_TOOL || id === NATIVE_PROJECT_TOOL) {
        if (!session || (id === PROJECT_APPROVAL_TOOL && !folder))
          return { access: 'setup', guidance: 'Use a live top-level project session.' }
        child ??= !!parentOf(db, sessionRefKey(provider, session.nativeRef))
        if (child) return { access: 'denied', guidance: 'Only a top-level session can make this request.' }
      }
      switch (id) {
        case NATIVE_PROJECT_TOOL:
          worker ??= isDelegatedWorker(db, runId)
          if (worker) return { access: 'denied', guidance: 'Only the lead session can request a project change.' }
          // Verify the live composer turn when called. Discovery does not read messages.
          return { access: 'unverified' }
        case FIND_RELATED_WORK_TOOL:
          if (!exposed.includes(id)) break
          worker ??= isDelegatedWorker(db, runId)
          if (worker) return { access: 'denied', guidance: 'Delegated workers cannot search for related work.' }
          if (!session || !folder || !launchDirectory(db, runId)) {
            return { access: 'unverified', guidance: 'Use an Orbit session with a verified launch folder.' }
          }
          break
        case MANAGED_TOOLS.repair:
          return stmt(db, 'SELECT 1 FROM managed_investigations WHERE run_id = ? AND scratch_id IS NOT NULL').get(runId)
            ? { access: 'unverified', guidance: 'Recheck the failed agent and destination at review.' }
            : { access: 'setup', guidance: 'Investigate a failed run whose project could not be verified.' }
        case 'check_orbit_update':
        case 'request_orbit_restart': {
          if (!sources.updater) return { access: 'unverified' }
          const state = sources.updater()
          if (!state) return { access: 'setup', guidance: 'Updates are unavailable in this copy of Orbit right now.' }
          if (id === 'request_orbit_restart' && !state.staged)
            return { access: 'setup', guidance: 'Check for an update and wait until it is staged before requesting a restart.' }
          break
        }
        case 'start_parent_session':
          if (inShift(db, runId)) return { access: 'denied', guidance: 'A Shift cannot start an independent parent session.' }
          // Direct intent is checked at execution. Discovery never reads the composer's text.
          return { access: session ? 'unverified' : 'setup' }
        case LAUNCHES_TOOL:
          if (!session) return { access: 'setup', guidance: 'Use a live Orbit session.' }
          break
        case 'start_side_session':
        case 'send_to_session':
          worker ??= isDelegatedWorker(db, runId)
          if (worker) return { access: 'denied', guidance: 'A delegated worker cannot start side sessions or message another session.' }
          break
        case 'chrome':
          if (isChromeProvider(provider) && getSetting(db, CHROME_KEYS[provider]) === 'off') {
            return { access: 'denied', guidance: 'Chrome is off in Settings → Providers.' }
          }
          break
        case 'skills':
          if (folder && sources.commands?.skillHint?.(runId, provider, folder)) {
            return { access: 'unverified', guidance: 'Skills were recently listed for this session and folder. Confirm them in the slash menu.' }
          }
          break
        case 'sites':
          if (sources.sites?.()?.collectionHint?.(provider, false)) {
            return { access: 'unverified', guidance: 'Sites recently listed a collection for this provider. Verify account and access before use.' }
          }
          break
        case 'linear-projects':
          if (trackerRestriction()) return { access: 'denied', guidance: restriction }
          if (sources.linear) return linearEvidence(sources.linear())
          break
      }
      return undefined
    },
  })
  if (restriction) {
    answer.matches = answer.matches.filter(({ id }) => id !== 'linear-projects' && !(block && block !== SCOPED_REFUSAL && id === 'connectors'))
    answer.note = restriction
  }
  return JSON.stringify(answer)
}
