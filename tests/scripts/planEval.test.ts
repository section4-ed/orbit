import { expect, it, vi } from 'vitest'
import type { HousekeepingTask } from '../../src/main/housekeeping/types'
import { WORKFLOWS } from '../../scripts/plan-eval-cases'
import { planEvalPrompts, runPlanEval, scorePlanEval } from '../../scripts/plan-eval'

it('uses the same held-out inputs in all arms and exposes only the full plan demonstrations', () => {
  const prompts = planEvalPrompts()
  expect(prompts).toHaveLength(WORKFLOWS.length * 3)
  for (const workflow of WORKFLOWS) {
    const arms = prompts.filter(trial => trial.workflow === workflow.id)
    const [original, formatted, full] = arms.map(({ prompt }) => JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)))
    expect(original.instructions).not.toContain('## Objective')
    expect(formatted.instructions).toContain('## Objective')
    expect(formatted.instructions).not.toContain('## Examples')
    for (const { input, expected } of workflow.details.examples) {
      expect(full.instructions).toContain(input)
      expect(full.instructions).toContain(expected)
    }
    const heldOut = workflow.heldOut.map(({ input }, id) => ({ id, input }))
    for (const trial of [original, formatted, full]) {
      expect(trial.inputs).toEqual(heldOut)
      expect(Object.keys(trial)).toEqual(['instructions', 'inputs'])
      for (const { input } of heldOut) expect(trial.instructions).not.toContain(input)
    }
  }
})

it('scores strict JSON matches, field matches, invalid JSON and missing cases without a provider', () => {
  const { id: workflow, heldOut } = WORKFLOWS[0]!
  const exact = JSON.stringify(heldOut[0]!.expected)
  const extra = JSON.stringify({ ...heldOut[1]!.expected, extra: 'unrequested' })
  const scores = scorePlanEval([{ workflow, arm: 'original', results: [
    { id: 1, actual: extra }, { id: 0, actual: exact }, { id: 2, actual: 'not JSON' },
  ] }])
  expect(scores.byArm).toEqual([
    { arm: 'original', cases: 12, exact: 1, matchedFields: 4, fields: 24, missing: 9, invalidJson: 1 },
    { arm: 'formatted', cases: 12, exact: 0, matchedFields: 0, fields: 24, missing: 12, invalidJson: 0 },
    { arm: 'full', cases: 12, exact: 0, matchedFields: 0, fields: 24, missing: 12, invalidJson: 0 },
  ])
  const duplicate = { id: 0, actual: exact }
  expect(() => scorePlanEval([{ workflow, arm: 'original', results: [duplicate, duplicate] }])).toThrow(/duplicate result/)
})

it('runs the same prompt batches through an injected housekeeper and can score the returned responses', async () => {
  const run = vi.fn(async (_task: HousekeepingTask, input: string) => {
    const { inputs } = JSON.parse(input) as { inputs: { id: number; input: string }[] }
    const results = inputs.map(({ id, input }) => {
      const sample = WORKFLOWS.flatMap(workflow => workflow.heldOut).find(test => test.input === input)!
      return { id, actual: JSON.stringify(sample.expected) }
    })
    return { value: { results } as never, backend: 'claude' as const, model: 'fixture', ms: 1 }
  })
  const responses = await runPlanEval({ run })
  const prompts = planEvalPrompts()
  expect(run.mock.calls.map(([task, input]) => [task, JSON.parse(input)])).toEqual(
    prompts.map(({ prompt }) => ['test_plan', JSON.parse(prompt.slice(prompt.indexOf('\n') + 1))]),
  )
  expect(scorePlanEval(responses).byArm.map(({ exact }) => exact)).toEqual([12, 12, 12])
})
