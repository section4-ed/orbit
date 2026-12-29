import { linearCapabilities, linearOperation } from '../../shared/linearCapabilities'
import { createHash } from 'node:crypto'
import { isRecord, isUuid } from '../../shared/guards'

// Only reviewed categories may enter provider context. Scoped decisions also
// carry one-way issue fingerprints locally for matching explicit permission checks.
// Never persist a connector label, argument, account, error message or raw tool name.
const operations = [...linearCapabilities.map(entry => entry.effect).filter(effect => effect !== 'read'),
  'tracker approval', 'cost disclosure'] as const
type TicketEffect = 'ticket edit' | 'ticket status change'
export type ScopedWrite = `${TicketEffect}:${string}`
// Unmapped provider denials use the existing unknown refusal record (NULL).
// Never persist an unreviewed label or guess a narrower category.
export type TrackerWrite = typeof operations[number] | ScopedWrite | 'unmapped'
const issueLimit = 100

export function issueHashes(ids: unknown) {
  if (!Array.isArray(ids) || !ids.length || ids.length > issueLimit || !ids.every(isUuid)) return
  return new Set(ids.map(id => createHash('sha256').update(id.toLowerCase()).digest('hex')))
}

export function scopedWrite(value: string) {
  const [effect, hashes, extra] = value.split(':')
  if ((effect !== 'ticket edit' && effect !== 'ticket status change') || !hashes || extra !== undefined) return
  const targets = hashes.split(',')
  if (targets.length <= issueLimit && targets.every(hash => /^[a-f0-9]{64}$/.test(hash))) return { effect, targets } as const
}

// Names are not workflow types. Block every status transition, including closure,
// for the affected issues. Mixed writes keep the broader restriction.
function linearUpdate(bulk: boolean, input: unknown): ScopedWrite | undefined {
  if (!isRecord(input)) return
  const field = bulk ? 'issues' : 'issue'
  const issues = bulk ? input.issues : [input.issue]
  if (!Array.isArray(issues) || issues.length > issueLimit) return
  const hashes = issueHashes(issues.map(issue => isRecord(issue) && Object.keys(issue).length === 1 && issue.id))
  if (!hashes) return
  const keys = Object.keys(input).filter(key => key !== field)
  const state = input.state
  const ids = [...hashes].sort().join(',')
  if (keys.length === 1 && keys[0] === 'state' && isRecord(state) && Object.keys(state).length === 1 &&
      (state.type === 'completed' || (typeof state.name === 'string' && state.name.trim() !== ''))) return `ticket status change:${ids}`
  if (keys.length && keys.every(key => ['title', 'description', 'priority', 'assignee', 'labels', 'dueDate', 'milestone', 'project'].includes(key))) {
    return `ticket edit:${ids}`
  }
}

export const verifiedOperation = (value: string | null) => operations.find(operation => operation === value)

const tracker = /(?:^|[ _/.-])(?:linear|jira|notion|github|gitlab|asana)(?:[ _/.-]|$)/
const linear = /(?:^|[ _/.-])linear(?:[ _/.-]|$)/

const orbitName = (name: string) => name.replace(/^(?:mcp__orbit__|mcp_orbit_|orbit\.)/i, '').toLowerCase()

// Older sessions can still name these removed tools in a denial or a worker requirement.
export function retiredTrackerTool(name: string): TrackerWrite | undefined {
  const bare = orbitName(name)
  if (bare === 'create_linear_ticket') return 'ticket creation'
  if (bare === 'complete_linear_ticket') return 'ticket change'
}

// A connector's configured server name can itself contain words like "PR review".
export function codeReviewOperation(name: string, server?: unknown): boolean {
  let operation = name.replace(/^mcp__.+?__/i, '')
  if (typeof server === 'string' && operation.toLowerCase().startsWith(server.toLowerCase() + '.')) {
    operation = operation.slice(server.length + 1)
  }
  return /pullrequest|mergerequest|reviewcomment|pendingreview|prcomment|prreview/i.test(operation.replace(/[_ ./-]/g, ''))
}

// Strip transport wrappers only. A similar suffix or a title is never a binding.
export function linearBinding(name: string, server?: unknown) {
  let bare = name.toLowerCase().replace(/^mcp__.+?__/, '')
  if (typeof server === 'string' && bare.startsWith(server.toLowerCase() + '.')) bare = bare.slice(server.length + 1)
  return linearOperation(bare.replace(/^(?:codex_apps[.])?linear[._]/, ''))
}

/** Classify a structured decision only. A failed call or a discovery hint is not a decision. */
export function trackerWrite(name: unknown, context: { server?: unknown; connector?: unknown; input?: unknown } = {}): TrackerWrite | undefined {
  if (typeof name !== 'string') return
  const tool = name.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase()
  const bare = orbitName(tool)
  if (bare === 'request_project_tracker_approval') return 'tracker approval'
  if (bare === 'session_cost') return 'cost disclosure'
  const retired = retiredTrackerTool(tool)
  if (retired) return retired

  const { server, connector, input } = context
  const namespace = [server, connector, tool].filter(v => typeof v === 'string').join('/').toLowerCase()
  const compact = tool.replace(/[_ .-]/g, '')
  // Declining a code review action must not disable unrelated tracker work.
  if (codeReviewOperation(name, server)) return
  // Claude can expose a managed issue tool under an opaque server UUID.
  const opaqueIssue = isUuid(tool.split('__')[1]) && /^mcp__[^_]+__(?:save|create|update|delete)_issue$/.test(tool)
  if (!tracker.test(namespace) && !opaqueIssue) return
  if (linear.test(namespace) || opaqueIssue) {
    const binding = linearBinding(name, server)
    if (!binding) return 'unmapped'
    if (binding.effect === 'read') return
    if (binding.effect === 'ticket save') {
      if (!isRecord(input)) return 'ticket save'
      return typeof input.id === 'string' && input.id ? 'ticket change' : 'ticket creation'
    }
    // Only the reviewed update payloads can narrow a refusal to issue IDs.
    if (binding.name === 'bulk_update_issue' || binding.name === 'update_issue') {
      const operation = name.toLowerCase().replace(/^(?:mcp__codex_apps__linear_|linear[._])/, '')
      if (operation === binding.name || operation === binding.name.replaceAll('_', '')) {
        return linearUpdate(binding.name === 'bulk_update_issue', input) ?? binding.effect
      }
    }
    return binding.effect
  }
  if (/(?:create|add)(?:issue|ticket|task)$/.test(compact)) return 'ticket creation'
  if (/delete(?:issue|ticket|task)$/.test(compact)) return 'ticket deletion'
  if (/(?:post|create|update|add|edit|resolve|unresolve|delete)(?:issue)?comment$/.test(compact)) return 'comment'
  if (/(?:save|update|close|complete|reopen|restore|transition|write)(?:issue|ticket|task)$/.test(compact)) return 'ticket change'
  // Preserve provider-specific operations such as jira.add_issue_comment and notion.update_page.
  if (/(?:create|save|update|comment|close|complete|delete|transition|write|add)[_ -].*(?:ticket|issue|comment|page)|(?:issue|ticket|comment)[_ -].*(?:create|save|update|close|delete|write|add)/.test(tool)) return 'ticket change'
}
