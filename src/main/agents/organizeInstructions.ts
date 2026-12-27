import { asStructured, hasSections, MAX_PLAN_EXAMPLES, type StructuredPlan } from '../../shared/agentPlan'
import { parsePortableDefinition, PlanLengthError, rejectCredentials, type AgentPlan } from '../../shared/portableAgents'
import { isOrganizePlanOutput } from '../housekeeping/prompts'
import type { Housekeeper } from '../housekeeping/types'

/** Only these local, fixed messages may appear in upgrade diagnostics. */
export class OrganizationError extends Error {}

export async function organizeInstructions(
  housekeeper: Housekeeper,
  plan: AgentPlan,
  beforeSend: () => void,
  compact = false,
): Promise<StructuredPlan> {
  const organized = structuredClone(asStructured(plan))
  const { instructions, plan: sections } = organized
  if (!instructions.trim()) throw new OrganizationError('Enter some instructions to organize.')
  rejectCredentials(instructions)

  // A line can express several obligations. Allow splitting and grouping, but
  // require references to every source unit, even when two lines are identical.
  let lineCount = 0
  const lines = instructions.replace(/[^\r\n]+/g, line => line.trim() ? `${++lineCount}| ${line}` : line)
  const input = JSON.stringify({
    lines, compact, hasObjective: !!sections.objective, exampleSlots: MAX_PLAN_EXAMPLES - sections.examples.length,
  })
  const { value } = await housekeeper.run<unknown>('organize_plan', input, () => {
    beforeSend()
    return input
  })
  if (!isOrganizePlanOutput(value)) throw new OrganizationError('The provider returned invalid plan sections.')

  organized.instructions = ''
  const covered = new Set<number>()
  for (const passage of value.passages) {
    const { section, text, lineIds } = passage
    for (const id of lineIds) {
      if (id > lineCount) throw new OrganizationError('The proposed plan referenced an unknown instruction.')
      covered.add(id)
    }
    if (compact && section !== 'objective' && section !== 'instructions')
      throw new OrganizationError('The provider did not return a compact plan.')
    const append = (current: string) => current ? current + '\n\n' + text : text
    switch (section) {
      case 'rules':
        sections.rules.push({ when: text, then: passage.outcome })
        break
      case 'examples':
        sections.examples.push({ input: text, expected: passage.outcome })
        break
      case 'objective':
      case 'output':
        sections[section] = append(sections[section])
        break
      case 'instructions':
        organized.instructions = append(organized.instructions)
        break
      default:
        sections[section].push(text)
    }
  }
  if (covered.size !== lineCount) throw new OrganizationError('The proposed plan did not account for every instruction line.')
  if (!hasSections(organized)) throw new OrganizationError('The provider returned no structured sections.')
  try {
    const result = parsePortableDefinition(organized)
    if (result.schemaVersion === 3) return result
  } catch (error) {
    if (error instanceof PlanLengthError) throw new OrganizationError('The proposed plan exceeds 12,000 generated characters.')
    // Never surface private instruction text or arbitrary parser errors.
  }
  throw new OrganizationError('The proposed sections failed plan validation.')
}
