import { expect, it, vi } from 'vitest'
import { organizeInstructions } from '../../../src/main/agents/organizeInstructions'
import type { Housekeeper, HousekeepingTask } from '../../../src/main/housekeeping/types'
import { asStructured } from '../../../src/shared/agentPlan'
import type { AgentPlan } from '../../../src/shared/portableAgents'

const legacyPlan = (instructions: string): AgentPlan => ({ schemaVersion: 2, name: 'Supply check', instructions })
const passage = (section: string, text: string, outcome: string | null = null, lineIds = [1]) => ({ section, text, outcome, lineIds })
function respond(value: unknown) {
  const send = vi.fn<(input: string) => void>()
  const housekeeper: Housekeeper = {
    async run<T>(task: HousekeepingTask, input: string, atSend?: () => string) {
      expect(task).toBe('organize_plan')
      const payload = atSend?.()
      expect(payload).toBe(input)
      send(payload!)
      return { value: value as T, model: 'fixture', backend: 'claude', ms: 0 }
    },
  }
  return { housekeeper, run: vi.spyOn(housekeeper, 'run'), send }
}

it('assigns passages within one paragraph, including original rule and example pairs', async () => {
  const plan = legacyPlan(
    'Find stale stock entries. Use the inventory sheet. Read the item dates. If an entry is stale, flag it. ' +
    'Input: a stale entry. Expected: a flag. Return a table. Ask before editing. Include every stale entry.',
  )
  const { housekeeper, run, send } = respond({
    passages: [
      passage('objective', 'Find stale stock entries.'),
      passage('sources', 'Use the inventory sheet.'),
      passage('steps', 'Read the item dates.'),
      passage('rules', 'If an entry is stale,', 'flag it.'),
      passage('examples', 'Input: a stale entry.', 'Expected: a flag.'),
      passage('output', 'Return a table.'),
      passage('boundaries', 'Ask before editing.'),
      passage('successCriteria', 'Include every stale entry.'),
    ],
  })
  const beforeSend = vi.fn(() => expect(send).not.toHaveBeenCalled())

  expect(await organizeInstructions(housekeeper, plan, beforeSend)).toEqual({
    schemaVersion: 3,
    name: plan.name,
    instructions: '',
    plan: {
      objective: 'Find stale stock entries.',
      sources: ['Use the inventory sheet.'],
      steps: ['Read the item dates.'],
      rules: [{ when: 'If an entry is stale,', then: 'flag it.' }],
      examples: [{ input: 'Input: a stale entry.', expected: 'Expected: a flag.' }],
      output: 'Return a table.',
      boundaries: ['Ask before editing.'],
      successCriteria: ['Include every stale entry.'],
    },
  })
  expect(run).toHaveBeenCalledOnce()
  expect(send).toHaveBeenCalledOnce()
  expect(beforeSend).toHaveBeenCalledOnce()
  expect(JSON.parse(send.mock.calls[0]![0])).toEqual({
    lines: '1| ' + plan.instructions, compact: false, hasObjective: false, exampleSlots: 8,
  })
})

it('keeps existing sections and appends passages in order without mutating the source plan', async () => {
  const plan = asStructured(legacyPlan(
    'Read the dates.\r\n\r\n  Follow the convention.\r\n\tWhich convention depends on the team.\r\n\r\n' +
    'Compare the counts. Return a table.  Include a total.',
  ))
  plan.plan.objective = 'Check stock.'
  plan.plan.steps = ['Read the counts.']
  plan.plan.output = 'Label the report.'
  const original = structuredClone(plan)
  const { housekeeper } = respond({
    passages: [
      passage('steps', 'Read the dates.'),
      passage('instructions', 'Use the team’s convention.', null, [2, 3]),
      passage('steps', 'Compare the counts.', null, [4]),
      passage('output', 'Return a table with a total.', null, [4]),
    ],
  })

  const organized = await organizeInstructions(housekeeper, plan, vi.fn())
  expect(organized).toEqual({
    ...original,
    instructions: 'Use the team’s convention.',
    plan: {
      ...original.plan,
      steps: ['Read the counts.', 'Read the dates.', 'Compare the counts.'],
      output: 'Label the report.\n\nReturn a table with a total.',
    },
  })
  expect(plan).toEqual(original)
})

it('rechecks at send and propagates a revoked authorization without sending text', async () => {
  const { housekeeper, run, send } = respond(null)
  const revoked = new Error('Fixture authorization revoked')
  const beforeSend = vi.fn(() => { throw revoked })
  await expect(organizeInstructions(housekeeper, legacyPlan('Check stock.'), beforeSend)).rejects.toBe(revoked)
  expect(run).toHaveBeenCalledOnce()
  expect(beforeSend).toHaveBeenCalledOnce()
  expect(send).not.toHaveBeenCalled()
})

it.each([
  ['omission', [1], /every instruction line/],
  ['repeated reference with a missing line', [1, 1], /every instruction line/],
  ['invented reference', [1, 2, 3], /unknown instruction/],
] as const)('rejects %s', async (_label, ids, message) => {
  const { housekeeper } = respond({ passages: [passage('objective', 'Check both entries.', null, [...ids])] })
  await expect(organizeInstructions(housekeeper, legacyPlan('Check stock.\nCheck stock.'), vi.fn())).rejects.toThrow(message)
})

it('accepts a compact rewrite with reordered source references and no copied sentences', async () => {
  const { housekeeper, send } = respond({ passages: [
    passage('objective', 'Find which items need replenishing.', null, [2]),
    passage('instructions', 'Get permission before changing any records. Do not publish.', null, [1, 3]),
  ] })
  const result = await organizeInstructions(housekeeper,
    legacyPlan('Ask before editing.\nCheck the stock.\nNever publish.'), vi.fn(), true)
  expect(JSON.parse(send.mock.calls[0]![0]).compact).toBe(true)
  expect(result.plan.objective).toContain('replenishing')
  expect(result.instructions).toContain('Do not publish')
})

it('rejects output with no sections or an attempted name change', async () => {
  const plan = legacyPlan('Check stock.')
  const unstructured = respond({ passages: [passage('instructions', plan.instructions)] })
  await expect(organizeInstructions(unstructured.housekeeper, plan, vi.fn())).rejects.toThrow(/no structured sections/)
  const renamed = respond({ name: 'Different name', passages: [passage('objective', plan.instructions)] })
  await expect(organizeInstructions(renamed.housekeeper, plan, vi.fn())).rejects.toThrow(/invalid plan sections/)
})

it('checks the generated plan against portable definition limits', async () => {
  const instructions = 'x'.repeat(12000)
  const { housekeeper } = respond({ passages: [passage('objective', instructions)] })
  await expect(organizeInstructions(housekeeper, legacyPlan(instructions), vi.fn())).rejects.toThrow(/12,000 generated characters/)
})

it('preserves blank separators and gives every nonblank line its own ID even on long lists', async () => {
  const instructions = 'Print this:\r\nAlpha\n\nBeta\n' + 'a\n'.repeat(5800)
  const { housekeeper, send } = respond(null)
  await expect(organizeInstructions(housekeeper, legacyPlan(instructions), vi.fn())).rejects.toThrow(/invalid plan/)
  const { lines } = JSON.parse(send.mock.calls[0]![0])
  expect(lines).toContain('5803| a')
  expect(lines.replace(/^\d+\| /gm, '')).toBe(instructions)
})
