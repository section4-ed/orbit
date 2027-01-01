import { emptySections, type PlanSections, type StructuredPlan } from './agentPlan'
import { innovationWorkflow } from './innovationWorkflow'
import library from './templates.json'
import { bundledTemplates, reviewWorkflowPlan, type AgentTemplate } from './workflowTemplates'

// Short, invented cases accompany the bundled definitions. Never infer a plan
// from arbitrary text or apply a library example to a user's replacement.
const cases: Record<string, [string, string][]> = {
  'Decision history': [
    ['The group approved option A on Tuesday. On Friday someone suggested B.', 'A remains approved. B is a proposal.'],
  ],
  "What's different today?": [
    ['The weekly target rose from 40 to 50. Both reports show 38 completed.', 'The target rose by 10. Actual delivery did not change.'],
  ],
  'Decisions waiting on me': [
    ['The same request appears twice. The requester withdrew it this afternoon.', 'Exclude the withdrawn request.'],
  ],
  "Things I've delegated": [
    ['A task says done but no report or link was provided.', 'Report the deliverable as unverified.'],
  ],
  'Customer feedback patterns': [
    ['One account reported a missing export three times.', 'Count one account. Do not claim a pattern across accounts.'],
  ],
  'Sales meeting prep': [
    ['A buyer suggested inviting Finance. The invitation has no reply.', 'Leave Finance unconfirmed.'],
  ],
  'Project change briefing': [
    ['The owner proposed moving launch from Monday to Friday. No decision followed.', 'Flag the proposal without changing the confirmed launch date.'],
  ],
  'Promise tracker': [
    ['I will send the proposal by Friday.', 'Record the speaker as owner and Friday as the deadline.'],
    ['We might send a proposal next week.', 'Exclude this tentative offer.'],
    ['On Monday I committed to sending the proposal. On Tuesday I sent it.', 'Close the original promise without adding a second row.'],
  ],
  'Quiet deals': [
    ['The buyer last replied 17 days ago. A meeting is booked tomorrow.', 'Exclude the deal because it has an agreed next step.'],
  ],
}

// Only the reviewed catalog uses this sentence layout. Keep unmatched
// sentences as steps, including new copy added in a later catalog review.
const outputLine = /^(Lead with|End with|Write a private|Aim for|Limit the entire|Show previous|Order open|For each|Put confirmed|Give the number|Prepare a one-page|Suggest a three|State both|Report up to|Give one row|List the last|Sort by)\b/

export const isLibraryTemplate = (template: AgentTemplate) => library.some(entry => entry === template)

export function templatePlan(template: AgentTemplate, scope: string, instructions: string, name: string): StructuredPlan {
  const workflow = reviewWorkflowPlan(template, scope, instructions, name)
  if (workflow) return workflow
  const plan = emptySections()
  const formatted = template.formatInstructions?.(scope, instructions)
  const definition: StructuredPlan = { schemaVersion: 3, name, instructions: formatted ?? instructions, plan }
  if (!formatted && scope) plan.sources = [scope]
  if (instructions !== template.instructions) return definition

  plan.successCriteria = [template.review]
  if (!isLibraryTemplate(template)) return definition
  plan.objective = template.summary
  plan.examples = (cases[template.name] ?? []).map(([input, expected]) => ({ input, expected }))
  // The reviewed catalog uses a common second paragraph for source and action limits.
  const [task, limits] = instructions.split('\n\n')
  if (limits && instructions === task + '\n\n' + limits) {
    plan.boundaries = limits.split(/(?<=\.) /)
    const output = []
    for (const line of task.split(/(?<=\.) /)) {
      const condition = /^If ([^,]+), (.+)$/.exec(line)
      if (condition) plan.rules.push({ when: condition[1], then: condition[2] })
      else if (outputLine.test(line)) output.push(line)
      else plan.steps.push(line)
    }
    plan.output = output.join(' ')
    definition.instructions = ''
  }
  return definition
}

/**
 * Built-in templates a session can draft from, by the key Templates saves with the draft.
 * The Calendar Agent has its own enable flow and saved Plan copies belong to one install.
 */
export const draftTemplates: ReadonlyMap<string, AgentTemplate> = new Map<string, AgentTemplate>([
  ...bundledTemplates.map(template => [template.name, template] as const),
  ...innovationWorkflow.roles.map(role => [role.key, role.template] as const),
])

/**
 * What a session saves from a template. The sources become the one Sources and scope entry the editor requires.
 * A library template takes what its editor takes: instructions beside its sections, and non-empty sections in
 * place of its own. Any other template is reviewed text with fixed sections, which the editor shows as text and
 * scope only. It keeps that text, its boundaries and its check, and instructions are added after the text.
 */
export function templateDraft(template: AgentTemplate, name: string, instructions: string, sections: Partial<PlanSections>): StructuredPlan {
  const { sources = [], ...edited } = sections
  const scope = sources.map(source => source.trim()).filter(Boolean).join('\n')
  if (!scope) throw new Error('List the approved sources and scope in plan.sources. ' + template.scope)
  const filled = Object.entries(edited).filter(([, value]) => typeof value === 'string' ? value.trim() : value.length)
  const added = instructions.trim()
  const definition = templatePlan(template, scope, template.instructions, name)
  if (isLibraryTemplate(template)) {
    if (added) definition.instructions = instructions
    Object.assign(definition.plan, Object.fromEntries(filled))
  } else {
    if (filled.length) throw new Error('This template’s sections are fixed. Leave them empty and put extra guidance in instructions.')
    if (added) definition.instructions = definition.instructions ? [definition.instructions, 'Additional instructions:', added].join('\n\n') : added
  }
  return definition
}
