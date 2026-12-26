import { expect, it } from 'vitest'
import { compilePlan, emptySections } from '../../src/shared/agentPlan'
import { parsePortableDefinition } from '../../src/shared/portableAgents'
import { templatePlan } from '../../src/renderer/agents/templatePlan'
import library from '../../src/renderer/agents/templates.json'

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
