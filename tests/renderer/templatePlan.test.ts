import { expect, it } from 'vitest'
import { compilePlan, emptySections } from '../../src/shared/agentPlan'
import { parsePortableDefinition } from '../../src/shared/portableAgents'
import { templatePlan } from '../../src/renderer/agents/templatePlan'
import library from '../../src/renderer/agents/templates.json'
import { planTemplates } from '../../src/renderer/agents/workflowTemplates'

it('carries each reviewed template, synthetic example and first-report check into an independent draft', () => {
  for (const entry of library) {
    const draft = templatePlan(entry, 'Notes', entry.instructions, entry.name)
    expect(parsePortableDefinition(draft)).toEqual(draft)
    expect(draft.plan.examples.length).toBeGreaterThan(0)
    expect(draft.plan.successCriteria).toEqual([entry.review])
    expect(draft.plan.sources).toEqual(['Notes'])
    const prompt = compilePlan(draft)
    expect(draft.plan.steps.length).toBeGreaterThan(0)
    expect(draft.plan.output).toBeTruthy()
    const [task, limits] = entry.instructions.split('\n\n')
    expect(draft.plan.boundaries).toEqual(limits!.split(/(?<=\.) /))
    for (const line of task!.split(/(?<=\.) /)) {
      const condition = /^If ([^,]+), (.+)$/.exec(line)
      if (condition) expect(draft.plan.rules).toContainEqual({ when: condition[1], then: condition[2] })
      else expect(prompt).toContain(line)
    }
    draft.plan.examples[0].input = 'Changed'
    expect(templatePlan(entry, 'Notes', entry.instructions, entry.name).plan.examples[0].input).not.toBe('Changed')
    const custom = templatePlan(entry, 'Notes', 'My replacement', 'My copy')
    expect(custom.plan).toEqual({ ...emptySections(), sources: ['Notes'] })
    expect(compilePlan(custom)).toContain('My replacement')
  }
})

it.each([
  ['Personal briefing', ['at most three priorities', 'confirmed delivery']],
  ['End-of-day wrap-up', ['unfinished commitments', 'final replies waiting for review', 'I ask for a shift handoff']],
] as const)('compiles %s as an editable private review with evidence and triage questions', (name, task) => {
  const entry = planTemplates.find(entry => entry.name === name)!
  const scope = 'Fixture Account, Dec 15 America/New_York, approved notes at https://example.test/day'
  const draft = templatePlan(entry, scope, entry.instructions, entry.name)
  expect(parsePortableDefinition(draft)).toEqual(draft)
  expect(draft.instructions).toBe('')
  expect(draft.plan.sources).toEqual([scope])
  expect(draft.plan.successCriteria).toEqual([entry.review])
  const prompt = compilePlan(draft)
  for (const part of [
    ...task, 'What was left undone?', 'What cannot wait until tomorrow?', 'What can wait or be delegated overnight?',
    'direct source link', 'flag the missing link', 'only the explicitly approved sources',
    'Do not send, change records or files, schedule actions or request additional access.',
    'task or reminder creation, follow-ups, delegation and execution to me',
  ]) expect(prompt).toContain(part)

  const next = templatePlan(entry, scope, entry.instructions, entry.name)
  draft.plan.steps.push('Changed step.')
  draft.plan.rules[0]!.then = 'Changed rule.'
  expect(compilePlan(next)).toBe(prompt)
  expect(compilePlan(templatePlan(entry, scope, entry.instructions, entry.name))).toBe(prompt)

  const custom = templatePlan(entry, scope, 'Summarize decisions in one paragraph.', 'My review')
  expect(parsePortableDefinition(custom)).toEqual(custom)
  expect(custom.plan).toEqual({ ...emptySections(), sources: [scope], boundaries: next.plan.boundaries, successCriteria: [entry.review] })
  expect(compilePlan(custom)).toContain('Summarize decisions in one paragraph.')
})
