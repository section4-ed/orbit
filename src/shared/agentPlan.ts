import type { AgentPlan, PortableDefinition } from './portableAgents'

export const PLAN_TEST_ACTUAL_MAX = 4000
export const MAX_PLAN_INPUT = 3000
export const MAX_PLAN_EXAMPLES = 8

export const planLabels = {
  objective: 'Objective',
  sources: 'Sources',
  steps: 'Steps',
  rules: 'Rules',
  examples: 'Examples',
  output: 'Output',
  boundaries: 'Boundaries',
  successCriteria: 'Success criteria',
  instructions: 'Additional instructions',
} as const

export interface PlanSections {
  objective: string
  sources: string[]
  steps: string[]
  rules: { when: string; then: string }[]
  examples: { input: string; expected: string }[]
  output: string
  boundaries: string[]
  successCriteria: string[]
}

export interface StructuredPlan {
  schemaVersion: 3
  name: string
  /** Original instructions survive an upgrade byte for byte. */
  instructions: string
  plan: PlanSections
}

export function emptySections(): PlanSections {
  return { objective: '', sources: [], steps: [], rules: [], examples: [], output: '', boundaries: [], successCriteria: [] }
}

export function asStructured(plan: AgentPlan): StructuredPlan {
  return plan.schemaVersion === 3 ? plan : { ...plan, schemaVersion: 3, plan: emptySections() }
}

export function planSummary(definition: PortableDefinition) {
  return (definition.schemaVersion === 3 && definition.plan.objective) || definition.instructions
}

export function hasSections(definition: AgentPlan): boolean {
  return definition.schemaVersion === 3 && Object.values(definition.plan).some(value => value.length)
}

// Empty sections add no content. Keep the same approval identity and byte
// budget even for a legacy definition that used every available byte.
export function planContent(plan: AgentPlan): AgentPlan {
  return hasSections(plan) ? plan : { schemaVersion: 2, name: plan.name, instructions: plan.instructions }
}

export function nameOnlyChange(before: PortableDefinition, after: PortableDefinition) {
  return before.schemaVersion !== 1 && after.schemaVersion !== 1 && before.name !== after.name &&
    JSON.stringify(planContent({ ...before, name: after.name })) === JSON.stringify(planContent(after))
}

const indent = (text: string) => text.replace(/\r\n?|\n/g, '\n    ')
const list = (items: string[], ordered = false) =>
  items.map((item, index) => (ordered ? (index + 1) + '. ' : '- ') + indent(item)).join('\n')

export function taskInstructions(definition: StructuredPlan): string {
  return compilePlan({ ...definition, plan: { ...definition.plan, examples: [] } })
}

/** The exact reusable part of a managed turn. Orbit appends live context separately. */
export function compilePlan(definition: AgentPlan): string {
  if (definition.schemaVersion === 2 || !hasSections(definition)) return definition.instructions
  const p = definition.plan
  const sections: string[] = []
  function section(title: string, body: string) {
    if (body) sections.push('## ' + title + '\n' + body)
  }
  section('Objective', p.objective)
  section('Sources and scope', list(p.sources))
  section('Steps', list(p.steps, true))
  section('Decision rules', list(p.rules.map(rule => 'When ' + rule.when + '\nThen ' + rule.then)))
  section('Instructions', definition.instructions)
  if (p.examples.length) {
    section('Examples (illustrations only, not live inputs)', p.examples.map(({ input, expected }, index) =>
      '### Example ' + (index + 1) + '\nInput\n    ' + indent(input) + '\nExpected result\n    ' + indent(expected),
    ).join('\n\n'))
  }
  section('Output', p.output)
  section('Boundaries and approvals', list(p.boundaries))
  section('Success criteria', list(p.successCriteria))
  return sections.join('\n\n')
}
