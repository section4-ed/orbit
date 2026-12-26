import { expect, it, vi } from 'vitest'
import { compilePlan, emptySections, type StructuredPlan } from '../../src/shared/agentPlan'
import { REVIEWER } from '../../src/shared/portableAgents'
import { claudeArgs } from '../../src/main/housekeeping/claude'
import { usesConnectors } from '../../src/main/housekeeping/connectors'
import { parseOutput, TASKS } from '../../src/main/housekeeping/prompts'
import type { Housekeeper, HousekeepingTask } from '../../src/main/housekeeping/types'
import { testPlan } from '../../src/main/planExamples'

const plan: StructuredPlan = {
  schemaVersion: 3, name: 'Book returns', instructions: 'Classify the book return.',
  plan: {
    ...emptySections(),
    objective: 'Identify overdue rooms and materials.',
    rules: [{ when: 'A return is past due.', then: 'State it is late.' }],
    examples: [
      { input: 'Return was made after closing.', expected: 'Synthetic answer A' },
      { input: 'Return was made on time.', expected: 'Synthetic answer B' },
    ],
  },
}

function housekeeper(value: unknown) {
  const run = vi.fn(async (_task: HousekeepingTask, _input: string) => ({
    value: value as never, model: 'test-model', backend: 'claude' as const, ms: 1,
  }))
  return { run } satisfies Housekeeper
}

it('uses the plan rules and tested inputs without any compiled answer key and returns actuals in order', async () => {
  const hk = housekeeper({ results: [{ id: 1, actual: '' }, { id: 0, actual: 'Late\nPlease reshelve.' }] })
  expect(compilePlan(plan)).toContain('Synthetic answer A')
  await expect(testPlan(hk, plan)).resolves.toEqual(['Late\nPlease reshelve.', ''])
  expect(hk.run).toHaveBeenCalledExactlyOnceWith('test_plan', expect.any(String))
  const [, input] = hk.run.mock.calls[0]!
  expect(JSON.parse(input)).toEqual({
    instructions: compilePlan({ ...plan, plan: { ...plan.plan, examples: [] } }),
    inputs: plan.plan.examples.map(({ input }, id) => ({ id, input })),
  })
  expect(input).not.toContain('Synthetic answer')
  expect(input).not.toContain('Expected result')
})

it('rejects unsupported definitions, invalid fields and excessive cases before sending anything', async () => {
  const hk = housekeeper(null)
  const withExamples = (examples: unknown) => ({ ...plan, plan: { ...plan.plan, examples } })
  for (const raw of [null, REVIEWER, { schemaVersion: 2, name: 'A plan', instructions: 'Check books.' },
    withExamples([]), withExamples([{ input: '', expected: 'ok' }]), withExamples([{ input: 'Case' }]),
    withExamples([{ input: 'Case', expected: 'a'.repeat(4001) }]),
    withExamples([{ input: 'x'.repeat(3001), expected: 'ok' }]),
    withExamples([{ input: 'Case', expected: 'Bearer ' + 'x'.repeat(20) }]),
    withExamples(Array.from({ length: 9 }, () => ({ input: 'Case', expected: 'ok' }))),
  ]) await expect(testPlan(hk, raw)).rejects.toThrow()
  expect(hk.run).not.toHaveBeenCalled()
})

it('rejects malformed, partial, duplicate or unexpected results', async () => {
  const onTime = { id: 1, actual: 'On time' }
  for (const value of [null, { results: [onTime] }, { results: [onTime, onTime] },
    { results: [onTime, { id: 2, actual: 'Late' }] }, { results: [onTime, { id: 0, actual: 17 }] },
    { results: [onTime, { id: 0, actual: 'a'.repeat(4001) }] }, { results: [onTime, { id: 0, actual: 'a\0b' }] },
  ]) await expect(testPlan(housekeeper(value), plan)).rejects.toThrow(/results|answer every example/)
})

it('runs with the no-connector, no-tool housekeeping settings and omits malformed output from errors', () => {
  expect(usesConnectors('test_plan')).toBe(false)
  const args = claudeArgs('test_plan', ['synthetic_server'])
  expect(args[args.indexOf('--tools') + 1]).toBe('')
  expect(args[args.indexOf('--setting-sources') + 1]).toBe('')
  expect(args).toContain('--strict-mcp-config')
  expect(args).toContain('--no-session-persistence')
  expect(TASKS.test_plan.prompt('synthetic')).toContain('Use no tools and take no actions.')
  expect(() => parseOutput('test_plan', 'synthetic private text')).toThrow(/\[omitted\]/)
})
