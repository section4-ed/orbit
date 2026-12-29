import { expect, it } from 'vitest'
import { compilePlan, emptySections } from '../../src/shared/agentPlan'
import { parsePortableDefinition } from '../../src/shared/portableAgents'
import { templatePlan } from '../../src/renderer/agents/templatePlan'
import library from '../../src/shared/templates.json'
import { planTemplates } from '../../src/shared/workflowTemplates'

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

it('compiles Provider Watch with a dated baseline, evidence and read-only boundaries', () => {
  const template = planTemplates.find(entry => entry.name === 'Provider Watch')!
  const scope = 'Fixture CLI model access, https://example.test/releases, first check Dec 1–3'
  const draft = templatePlan(template, scope, template.instructions, 'My provider watch')
  expect(parsePortableDefinition(draft)).toEqual(draft)
  expect(draft.plan.sources).toEqual([scope])
  const prompt = compilePlan(draft)
  for (const part of [
    'last completed check in this managed conversation', 'first-check date range in scope or the past seven days',
    'omit previously reported changes unless there is a material new development', 'label coverage as partial',
    'verified cutoff for each source', 'If nothing material changed, say so for the sources you verified.',
    'Provider availability does not establish what is installed locally', 'Leave out routine local update reminders',
    'private report in this conversation', 'direct official source link', 'only approved official sources and existing read access',
    'Do not inspect local installations, run commands, install or update software, change settings or files, create tickets, send messages',
  ]) expect(prompt).toContain(part)

  const custom = templatePlan(template, 'Fixture Chat pricing', 'Focus on changes to paid plans.', 'My pricing watch')
  expect(custom.plan.sources).toEqual(['Fixture Chat pricing'])
  expect(custom.plan.boundaries).toEqual(draft.plan.boundaries)
  expect(compilePlan(custom)).toContain('Focus on changes to paid plans.')
  custom.plan.boundaries.pop()
  expect(templatePlan(template, scope, template.instructions, template.name).plan.boundaries).toEqual(draft.plan.boundaries)
})
