import { emptySections, type StructuredPlan } from '../../shared/agentPlan'
import type { AgentTemplate } from './AgentTemplates'
import library from './templates.json'
import { reviewWorkflowPlan } from './workflowTemplates'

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
