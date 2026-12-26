import { taskInstructions, MAX_PLAN_EXAMPLES, MAX_PLAN_INPUT } from '../shared/agentPlan'
import { parsePortableDefinition, rejectCredentials } from '../shared/portableAgents'
import { validate } from './housekeeping/prompts'
import type { Housekeeper } from './housekeeping/types'

export function planExampleInput(instructions: string, inputs: string[]): string {
  if (!inputs.length || inputs.length > MAX_PLAN_EXAMPLES) throw new Error('Supply one to eight examples to test.')
  rejectCredentials(instructions)
  for (const input of inputs) {
    if (typeof input !== 'string' || !input.trim() || input.length > MAX_PLAN_INPUT || input.includes('\0'))
      throw new Error('Each test input must contain 1 to 3,000 characters.')
    rejectCredentials(input)
  }
  return JSON.stringify({ instructions, inputs: inputs.map((input, id) => ({ id, input })) })
}

/** Send only the plan and inputs. Return a complete batch in input order. */
export async function runPlanExamples(hk: Housekeeper, instructions: string, inputs: string[]): Promise<string[]> {
  const { value } = await hk.run<unknown>('test_plan', planExampleInput(instructions, inputs))
  if (!validate('test_plan', value)) throw new Error('Invalid plan example results.')
  const { results } = value as { results: { id: number; actual: string }[] }
  if (results.length !== inputs.length) throw new Error('The model did not answer every example.')
  const byId = new Map(results.map(({ id, actual }) => [id, actual]))
  return inputs.map((_, id) => {
    const actual = byId.get(id)
    if (actual === undefined) throw new Error('The model did not answer every example exactly once.')
    return actual
  })
}

export async function testPlan(hk: Housekeeper, raw: unknown): Promise<string[]> {
  const definition = parsePortableDefinition(raw)
  if (definition.schemaVersion !== 3) throw new Error('A structured plan is required.')
  const { examples } = definition.plan
  const instructions = taskInstructions(definition)
  return runPlanExamples(hk, instructions, examples.map(({ input }) => input))
}
