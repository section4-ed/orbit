import { readFile } from 'node:fs/promises'
import { compilePlan, emptySections, type StructuredPlan } from '../src/shared/agentPlan'
import { isRecord } from '../src/shared/guards'
import { TASKS } from '../src/main/housekeeping/prompts'
import type { Housekeeper } from '../src/main/housekeeping/types'
import { planExampleInput, runPlanExamples } from '../src/main/planExamples'
import { WORKFLOWS } from './plan-eval-cases'

const ARMS = ['original', 'formatted', 'full'] as const
type Arm = typeof ARMS[number]
type TrialResult = { workflow: string; arm: Arm; results: { id: number; actual: string }[] }

const trials = WORKFLOWS.flatMap(workflow => {
  const { id, objective, steps, output, details, heldOut } = workflow
  const baseline = [objective, ...steps, output].join(' ')
  const formatted: StructuredPlan = {
    schemaVersion: 3, name: id, instructions: '', plan: { ...emptySections(), objective, steps, output },
  }
  const instructions: Record<Arm, string> = {
    original: baseline,
    formatted: compilePlan(formatted),
    full: compilePlan({ ...formatted, plan: { ...formatted.plan, ...details } }),
  }
  return ARMS.map(arm => ({ workflow: id, arm, instructions: instructions[arm], heldOut }))
})

const trialKey = (workflow: string, arm: string) => JSON.stringify([workflow, arm])

/** The same prompt and response schema sent through housekeeping, without the held-out answer key. */
export function planEvalPrompts() {
  const task = TASKS.test_plan
  return trials.map(({ workflow, arm, instructions, heldOut }) => ({
    workflow, arm,
    prompt: task.prompt(planExampleInput(instructions, heldOut.map(({ input }) => input))),
    schema: task.schema,
  }))
}

/** Use an isolated housekeeper or a stand-in. Each workflow and arm gets a fresh call. */
export async function runPlanEval(hk: Housekeeper): Promise<TrialResult[]> {
  const batches: TrialResult[] = []
  for (const { workflow, arm, instructions, heldOut } of trials) {
    const actual = await runPlanExamples(hk, instructions, heldOut.map(test => test.input))
    batches.push({ workflow, arm, results: actual.map((text, id) => ({ id, actual: text })) })
  }
  return batches
}

function decodeResponses(raw: unknown) {
  if (!Array.isArray(raw)) throw new Error('Expected an array of {workflow, arm, results} objects.')
  const trialsByKey = new Map(trials.map(trial => [trialKey(trial.workflow, trial.arm), trial]))
  const answers = new Map<string, Map<number, string>>()
  for (const batch of raw) {
    if (!isRecord(batch) || typeof batch.workflow !== 'string' || typeof batch.arm !== 'string' || !Array.isArray(batch.results))
      throw new Error('Expected a workflow, arm and results array.')
    const key = trialKey(batch.workflow, batch.arm)
    const trial = trialsByKey.get(key)
    if (!trial || answers.has(key)) throw new Error(`Unknown or duplicate workflow and arm: ${key}`)
    const results = new Map<number, string>()
    for (const answer of batch.results) {
      if (!isRecord(answer) || typeof answer.id !== 'number' || !Number.isSafeInteger(answer.id) ||
          answer.id < 0 || answer.id >= trial.heldOut.length || results.has(answer.id) || typeof answer.actual !== 'string')
        throw new Error(`Invalid or duplicate result for ${key}.`)
      results.set(answer.id, answer.actual)
    }
    answers.set(key, results)
  }
  return answers
}

function parseAnswer(actual: string | undefined): Record<string, unknown> | undefined {
  if (actual === undefined) return
  try {
    const object: unknown = JSON.parse(actual)
    return isRecord(object) ? object : undefined
  } catch {
    return undefined
  }
}

/** Grade fields independently and require valid JSON with exactly the expected keys for an exact match. */
export function scorePlanEval(raw: unknown) {
  const answers = decodeResponses(raw)
  const cases = trials.flatMap(({ workflow, arm, heldOut }) => {
    const results = answers.get(trialKey(workflow, arm))
    return heldOut.map(({ expected }, id) => {
      const actual = results?.get(id)
      const parsed = parseAnswer(actual)
      const fields = Object.keys(expected)
      const matchedFields = fields.filter(field => parsed?.[field] === expected[field]).length
      return {
        workflow, arm, id, matchedFields, fields: fields.length,
        status: actual === undefined ? 'missing' : !parsed ? 'invalid_json' :
          matchedFields === fields.length && Object.keys(parsed).length === fields.length ? 'exact' : 'mismatch',
      }
    })
  })
  const byArm = ARMS.map(arm => {
    const rows = cases.filter(row => row.arm === arm)
    return {
      arm, cases: rows.length,
      exact: rows.filter(row => row.status === 'exact').length,
      missing: rows.filter(row => row.status === 'missing').length,
      invalidJson: rows.filter(row => row.status === 'invalid_json').length,
      matchedFields: rows.reduce((total, row) => total + row.matchedFields, 0),
      fields: rows.reduce((total, row) => total + row.fields, 0),
    }
  })
  return { byArm, cases }
}

const usage = `Usage: node --experimental-transform-types --import ./scripts/ts-resolve.mjs scripts/plan-eval.ts [--prompts | --score responses.json | --provider claude|codex|gemini]

--prompts (default) emits {workflow, arm, prompt, schema} batches for the three variants.
For offline scoring, save an array of {workflow, arm, results:[{id, actual}]}.
Each actual is the model's response text and each id is the prompt's zero-based input id.
--score grades the saved responses offline. Missing results count in the denominator.
--provider explicitly runs the synthetic batches via Orbit's isolated housekeeping and emits responses and scores.`

async function main(args: string[]) {
  const [command, value] = args
  if (!args.length || (args.length === 1 && command === '--prompts')) return planEvalPrompts()
  if (args.length === 2 && command === '--score') {
    const data: unknown = JSON.parse(await readFile(value, 'utf8'))
    return scorePlanEval(isRecord(data) && Array.isArray(data.responses) ? data.responses : data)
  }
  if (args.length === 2 && command === '--provider' && (value === 'claude' || value === 'codex' || value === 'gemini')) {
    const { createHousekeeper } = await import('../src/main/housekeeping/index')
    const hk = createHousekeeper(value)!
    try {
      const responses = await runPlanEval(hk)
      return { provider: value, model: hk.modelFor?.('test_plan'), responses, scores: scorePlanEval(responses) }
    } finally {
      await hk.dispose?.()
    }
  }
  throw new Error(usage)
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === '--help') console.log(usage)
  else main(args).then(
    value => console.log(JSON.stringify(value, null, 2)),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error)
      process.exitCode = 1
    },
  )
}
