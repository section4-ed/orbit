import { asStructured, hasSections, MAX_PLAN_EXAMPLES, type StructuredPlan } from '../../shared/agentPlan'
import { parsePortableDefinition, rejectCredentials, type AgentPlan } from '../../shared/portableAgents'
import { isOrganizePlanOutput } from '../housekeeping/prompts'
import type { Housekeeper, OrganizePlanOutput } from '../housekeeping/types'

/** Propose a new arrangement of the free text using only passages from the original. */
export async function organizeInstructions(
  housekeeper: Housekeeper,
  plan: AgentPlan,
  beforeSend: () => void,
): Promise<StructuredPlan> {
  const organized = structuredClone(asStructured(plan))
  const { instructions, name } = organized
  const sections = organized.plan
  if (!instructions.trim()) throw new Error('Enter some instructions to organize.')
  rejectCredentials(instructions)

  const input = JSON.stringify({
    instructions,
    hasObjective: !!sections.objective,
    exampleSlots: MAX_PLAN_EXAMPLES - sections.examples.length,
  })
  const { value } = await housekeeper.run<unknown>('organize_plan', input, () => {
    beforeSend()
    return input
  })
  if (!isOrganizePlanOutput(value)) throw new Error('The model returned invalid plan passages.')

  applyPassages(organized, value.passages)
  const result = parsePortableDefinition(organized)
  if (result.schemaVersion !== 3 || result.name !== name || !hasSections(result))
    throw new Error('Organizing instructions must keep the name and produce a plan with sections.')
  return result
}

function applyPassages(plan: StructuredPlan, passages: OrganizePlanOutput['passages']): void {
  const source = plan.instructions
  const sections = plan.plan
  plan.instructions = ''
  let cursor = 0
  let previousSection: (typeof passages)[number]['section'] | undefined
  const mismatch = () => new Error('The model must assign the original instructions verbatim, once and in order.')

  function take(quote: string): string {
    const start = source.indexOf(quote, cursor)
    const gap = source.slice(cursor, start)
    if (start < 0 || gap.trim()) throw mismatch()
    const lineBreak = Math.max(gap.lastIndexOf('\r'), gap.lastIndexOf('\n'))
    // An omitted separator can contain the indentation of the next passage.
    const atLineStart = cursor === 0 || source[cursor - 1] === '\r' || source[cursor - 1] === '\n'
    const from = lineBreak >= 0 ? cursor + lineBreak + 1 : atLineStart ? cursor : start
    cursor = start + quote.length
    return source.slice(from, cursor)
  }

  for (const passage of passages) {
    const { section } = passage
    const before = cursor
    const text = take(passage.text)
    const append = (current: string) => previousSection === section
      ? current + source.slice(before, cursor)
      : current ? current + '\n\n' + text : text

    switch (section) {
      case 'rules':
        sections.rules.push({ when: text, then: take(passage.outcome) })
        break
      case 'examples':
        sections.examples.push({ input: text, expected: take(passage.outcome) })
        break
      case 'objective':
      case 'output':
        sections[section] = append(sections[section])
        break
      case 'instructions':
        plan.instructions = append(plan.instructions)
        break
      default:
        sections[section].push(text)
    }
    previousSection = section
  }
  if (source.slice(cursor).trim()) throw mismatch()
}
