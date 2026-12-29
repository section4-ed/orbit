import { feature } from './capabilityDefinition'
import { TRACKER_POLICY_TOOL } from './sessionToolNames'

// Public operation IDs double as side-session requirements. Only these reviewed
// connector spellings identify an operation. Titles and keywords are search text.
function operation<const Name extends string, const Effect extends string>(
  name: Name, effect: Effect, title: string, purpose: string, aliases: readonly string[] = [],
) {
  const id = `connector.linear.${name}` as const
  return {
    ...feature(id, 'Provider', title, name.replaceAll('_', ' '), 'behavior', purpose,
      'Check tracker_permissions and verify this session’s Linear connector, account and destination.',
      'A requirement grants no access. Respect provider decisions and verify the result before another write.',
      'scope', [TRACKER_POLICY_TOOL, 'connectors']),
    name, effect, aliases,
  }
}

// Reviewed Claude connector inventory. Housekeeping separately limits which
// of these reads it can use. Adding an alias here never grants execution.
export const claudeLinearReads = [
  'get_attachment',
  'get_diff',
  'get_diff_threads',
  'get_document',
  'get_initiative',
  'get_issue',
  'get_issue_status',
  'get_milestone',
  'get_notifications',
  'get_project',
  'get_release',
  'get_release_note',
  'get_team',
  'get_template',
  'get_user',
  'get_workspace',
  'list_comments',
  'list_custom_views',
  'list_cycles',
  'list_diffs',
  'list_documents',
  'list_initiative_labels',
  'list_initiatives',
  'list_issue_labels',
  'list_issue_statuses',
  'list_issues',
  'list_milestones',
  'list_project_labels',
  'list_projects',
  'list_release_notes',
  'list_releases',
  'list_teams',
  'list_users',
  'search_documentation',
] as const

export const linearCapabilities = [
  operation('read', 'read', 'Check issues and projects in Linear', 'Verify scope and compare existing work, including completed projects.', [
    ...claudeLinearReads, 'search_issues', 'search_projects', 'list_project_updates', 'list_project_milestones',
    'get_project_milestone', 'get_current_user', 'retrieve_entities', 'search_entities', 'describe_entity_types',
  ]),
  operation('create_issue', 'ticket creation', 'Create an issue in Linear', 'File a ticket in the verified team and confirm its identifier.', ['add_issue']),
  operation('update_issue', 'ticket change', 'Update an issue in Linear', 'Edit or move a ticket. Check completion separately before changing status.', ['restore_issue', 'close_issue', 'complete_issue', 'reopen_issue', 'transition_issue']),
  operation('bulk_update_issue', 'ticket change', 'Update multiple issues in Linear', 'Check all issue IDs. Show acceptance and shipping evidence for each proposed closure.'),
  operation('save_issue', 'ticket save', 'Save an issue in Linear', 'Determine whether this creates or edits an issue before writing.'),
  operation('delete_issue', 'ticket deletion', 'Delete an issue in Linear', 'Check deletion permission for this ticket.'),
  operation('post_comment', 'comment', 'Comment on work in Linear', 'Check the target and disclosure permissions before posting.', ['create_comment', 'add_comment', 'add_issue_comment', 'create_issue_comment', 'post_issue_comment']),
  operation('edit_comment', 'comment', 'Edit a comment in Linear', 'Verify the existing comment and permitted content.', ['update_comment', 'resolve_comment', 'unresolve_comment']),
  operation('delete_comment', 'comment', 'Delete a comment in Linear', 'Check separate deletion authority for the comment.'),
  operation('create_project', 'project creation', 'Create a project in Linear', 'Requires explicit authorization. Compare plausible projects in the verified team first, including completed work. Reuse a clear match.'),
  operation('update_project', 'project edit', 'Update a project in Linear', 'Manage the assigned project. Check completion separately before marking it done.'),
  operation('save_project', 'project change', 'Save a project in Linear', 'Verify the exact effect. A combined save cannot establish independent creation or editing.'),
  operation('restore_project', 'project change', 'Restore a project in Linear', 'Verify separate authorization for the existing project.'),
  operation('delete_project', 'project deletion', 'Delete a project in Linear', 'Deleting a whole project requires separate authorization.'),
  operation('create_project_milestone', 'milestone creation', 'Add a milestone in Linear', 'Create a milestone on the assigned project.'),
  operation('update_project_milestone', 'milestone edit', 'Edit a milestone in Linear', 'Verify milestone completion separately from editing details.'),
  operation('delete_project_milestone', 'milestone deletion', 'Delete a milestone in Linear', 'Check deletion permission on the assigned project.'),
  operation('create_project_update', 'project update posting', 'Post a progress update in Linear', 'Publish permitted progress on the assigned project.'),
  operation('update_project_update', 'project update edit', 'Edit a progress update in Linear', 'Revise a specific update on the assigned project.'),
  operation('delete_project_update', 'project update deletion', 'Delete a progress update in Linear', 'Check deletion permission for a specific project update.'),
] as const

type Operation = typeof linearCapabilities[number]
const operations = new Map<string, Operation>()
const ids = new Map<string, Operation>()
for (const entry of linearCapabilities) {
  ids.set(entry.id, entry)
  for (const name of [entry.name, ...entry.aliases]) {
    operations.set(name, entry)
    operations.set(name.replaceAll('_', ''), entry)
  }
}

export const linearCapability = (id: string) => ids.get(id)
export const linearOperation = (name: string) => operations.get(name.toLowerCase())
