import { expect, it, vi } from 'vitest'
import { compilePlan, emptySections } from '../../src/shared/agentPlan'
import { parsePortableDefinition, REVIEWER, type AgentDraft } from '../../src/shared/portableAgents'
import { calendarTemplate } from '../../src/shared/calendarAgent'
import { canFillRole, innovationWorkflow, roleDraft } from '../../src/shared/innovationWorkflow'
import { draftTemplates, templateDraft, templatePlan } from '../../src/shared/templatePlan'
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

it('offers sessions each bundled template under its gallery key and leaves out the Calendar Agent', () => {
  expect([...draftTemplates.keys()]).toEqual([
    ...library.map(entry => entry.name), ...planTemplates.map(entry => entry.name), ...innovationWorkflow.roles.map(role => role.key),
  ])
  expect(draftTemplates.size).toBe(19)
  expect(draftTemplates.has(calendarTemplate.name)).toBe(false)
  for (const { key, template } of innovationWorkflow.roles) expect(draftTemplates.get(key)).toBe(template)
})

it('fills a template draft with the caller’s sources and only the values the caller gives', () => {
  const quiet = draftTemplates.get('Quiet deals')!
  const follow = draftTemplates.get('Focus follow-up')!
  const untouched = templatePlan(quiet, 'Pipeline notes', quiet.instructions, 'My deals')
  expect(untouched.plan.steps.length).toBeGreaterThan(0)
  expect(untouched.plan.objective).toBe(quiet.summary)

  // Sources are trimmed and joined into the one entry the editor saves. Blank entries drop out.
  expect(templateDraft(quiet, 'My deals', '', { sources: [' Pipeline notes ', '  ', 'Fixture tracker'] }).plan.sources)
    .toEqual(['Pipeline notes\nFixture tracker'])
  for (const sections of [{}, { sources: [] }, { sources: [' ', ''] }])
    expect(() => templateDraft(quiet, 'My deals', 'Skip closed deals.', sections))
      .toThrow('List the approved sources and scope in plan.sources. ' + quiet.scope)

  // Blank instructions and empty sections keep the template's.
  expect(templateDraft(quiet, 'My deals', ' \n', { ...emptySections(), sources: ['Pipeline notes'], output: '  ' })).toEqual(untouched)
  expect(templateDraft(follow, 'Friday handoff', '', { sources: ['Fixture notes'] }))
    .toEqual(templatePlan(follow, 'Fixture notes', follow.instructions, 'Friday handoff'))

  // A library template keeps its sections and takes the text as additional instructions.
  const edited = templateDraft(quiet, 'My deals', 'Skip closed deals.', {
    sources: ['Pipeline notes'], output: 'Three lines.', steps: ['Read the pipeline.'], rules: [],
  })
  expect(edited).toEqual({
    ...untouched, instructions: 'Skip closed deals.', plan: { ...untouched.plan, output: 'Three lines.', steps: ['Read the pipeline.'] },
  })
  expect(parsePortableDefinition(edited)).toEqual(edited)

  // Every other template keeps its reviewed text, boundaries and check. Instructions follow the text.
  for (const template of [...planTemplates, ...innovationWorkflow.roles.map(role => role.template)]) {
    const kept = templatePlan(template, 'Fixture notes', template.instructions, 'Mine')
    expect(kept.plan.successCriteria, template.name).toEqual([template.review])
    const added = templateDraft(template, 'Mine', ' Weigh enterprise accounts first. ', { ...emptySections(), sources: ['Fixture notes'] })
    expect(added, template.name).toEqual({
      ...kept,
      instructions: kept.instructions ? kept.instructions + '\n\nAdditional instructions:\n\nWeigh enterprise accounts first.' : 'Weigh enterprise accounts first.',
    })
    expect(parsePortableDefinition(added)).toEqual(added)
    const prompt = compilePlan(added)
    for (const part of [...kept.plan.boundaries, ...kept.plan.steps, kept.instructions, 'Weigh enterprise accounts first.'])
      expect(prompt, template.name).toContain(part)
    for (const section of [{ objective: 'Other.' }, { boundaries: ['Write anywhere.'] }, { successCriteria: ['Always pass.'] }, { rules: [{ when: 'a', then: 'b' }] }])
      expect(() => templateDraft(template, 'Mine', '', { sources: ['Fixture notes'], ...section }), template.name)
        .toThrow('This template’s sections are fixed. Leave them empty and put extra guidance in instructions.')
  }
  // A role keeps its handoff contract and limits in the text itself.
  const scout = innovationWorkflow.roles[0]!.template
  const role = templateDraft(scout, scout.name, 'Weigh enterprise accounts first.', { sources: ['Fixture workspace'] })
  expect(role.instructions.startsWith(scout.instructions + '\n\nAdditional instructions:')).toBe(true)
  expect(role.instructions).toContain('Include an Evidence carried forward section')
  // Each draft is independent of the template and of the next draft.
  edited.plan.steps.push('Changed after saving.')
  expect(templateDraft(quiet, 'My deals', '', { sources: ['Pipeline notes'] })).toEqual(untouched)
})

it('finds the draft that holds a workflow role by the rule Templates uses', () => {
  const [scout, investigator] = innovationWorkflow.roles
  const draft = (id: string, templateKey: string | undefined, over: Partial<AgentDraft> = {}): AgentDraft => ({
    id, revision: 1, updatedAt: '', definition: templatePlan(scout!.template, 'Fixture workspace', scout!.template.instructions, id),
    ...(templateKey && { templateKey }), ...over,
  })
  const imported = draft('imported', scout!.key, { imported: true })
  const first = draft('first-format', scout!.key, { definition: REVIEWER })
  const newest = draft('newest', scout!.key)
  const older = draft('older', scout!.key)
  expect([imported, first, newest].map(canFillRole)).toEqual([false, false, true])
  // The list is newest first. An imported copy, a first-format draft and a draft with no key never hold a role.
  expect(roleDraft(() => [imported, first, draft('unkeyed', undefined), newest, older], scout!.key)).toBe(newest)
  expect(roleDraft(() => [imported, first, draft('unkeyed', undefined)], scout!.key)).toBeUndefined()
  expect(roleDraft(() => [newest], investigator!.key)).toBeUndefined()
  // Only a workflow role takes one draft. Any other template can be drafted again, without reading the drafts.
  const read = vi.fn(() => [draft('deals', 'Quiet deals')])
  expect(roleDraft(read, 'Quiet deals')).toBeUndefined()
  expect(read).not.toHaveBeenCalled()
})
