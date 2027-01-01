import { createRef, useRef } from 'react'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { AgentTemplates, type TemplatePosition } from '../../src/renderer/agents/AgentTemplates'
import { useManagedAgents } from '../../src/renderer/agents/ManagedAgents'
import type { ManagedBridge } from '../../src/shared/agentBridge'
import { innovationWorkflow } from '../../src/shared/innovationWorkflow'
import type { AgentDraft, PortableBridge } from '../../src/shared/portableAgents'
import type { OrbitBridge } from '../../src/shared/types'

const workflowName = 'Customer feedback → Product innovation'
const roleNames = ['Evidence Scout', 'Technical Investigator', 'Product Strategist', 'Prototype Builder', 'Independent Reviewer']

it('keeps existing agent discovery available without a workflow setup action', () => {
  render(<AgentTemplates choose={vi.fn()} manage={vi.fn()} drafts={[]} schedules={{}} loading={false}
    editing={false} calendar={false} scroll={createRef()} position={{ current: undefined }} />)

  expect(screen.getByRole('button', { name: /Customer feedback patterns.*Install/ })).toBeVisible()
  expect(screen.queryByText(workflowName)).toBeNull()
})

it('finds a workflow by role, installs only a scoped draft, and passes ordered role names to setup', async () => {
  const fixture = (id: string, name: string, templateKey?: string): AgentDraft => ({
    id, revision: 1, updatedAt: '', templateKey, definition: { schemaVersion: 2, name, instructions: 'Fixture plan' },
  })
  const drafts: AgentDraft[] = [
    fixture('same-name', 'Evidence Scout'),
    fixture('wrong-key', 'Technical Investigator', 'innovation-workflow:technical investigator'),
    fixture('renamed', 'Roadmap assessment', 'innovation-workflow:Product Strategist'),
    { ...fixture('imported', 'Prototype Builder', 'innovation-workflow:Prototype Builder'), imported: true },
    fixture('reviewer-one', 'Independent Reviewer', 'innovation-workflow:Independent Reviewer'),
    fixture('reviewer-two', 'Second review', 'innovation-workflow:Independent Reviewer'),
  ]
  const configure = vi.fn()
  const schedule = vi.fn()
  const runNow = vi.fn()
  const managed: ManagedBridge = {
    configure, schedule, runNow, conversation: vi.fn(), requestAgain: vi.fn(), answer: vi.fn(),
    state: vi.fn(async () => ({ binding: null, models: [], timeZone: 'UTC', nextAt: null, runId: null, busy: false,
      canRun: false, status: null, history: [], lastAttempt: null, lastAt: null, error: null })),
    chooseFolder: vi.fn(), reviewFolder: vi.fn(), investigate: vi.fn(), resetSession: vi.fn(),
  }
  let onChange: Parameters<OrbitBridge['onChange']>[0] | undefined
  const save = vi.fn<PortableBridge['save']>(async (definition, _, __, templateKey) => {
    const draft = { id: 'scout', revision: 1, definition, updatedAt: '', templateKey }
    drafts.push(draft)
    onChange?.({ kind: 'portable' })
    return draft
  })
  const list = vi.fn(async () => ({ drafts: [...drafts], problems: [], model: null }))
  const bridge: Pick<OrbitBridge, 'portable' | 'onChange'> = {
    portable: { list, save, history: vi.fn(), saveImpact: vi.fn(), archive: vi.fn(), generate: vi.fn(), preview: vi.fn(),
      testPlan: vi.fn(), exportFile: vi.fn(), importFile: vi.fn(), openHost: vi.fn(), managed },
    onChange: cb => { onChange = cb; return () => { if (onChange === cb) onChange = undefined } },
  }
  const onWorkflow = vi.fn()
  const openRun = vi.fn()

  function Templates() {
    const scroll = useRef<HTMLDivElement>(null)
    const position = useRef<TemplatePosition>()
    const exit = useRef<(after?: () => void) => void>(null)
    const { list, loading, editor, chooseTemplate, edit } = useManagedAgents(bridge, openRun, undefined, exit)
    return <div ref={scroll}>
      {editor}
      <AgentTemplates choose={chooseTemplate} manage={edit} drafts={list.drafts} schedules={list.localSchedules}
        loading={loading} calendar={false} editing={!!editor} scroll={scroll} position={position} onWorkflow={onWorkflow} />
    </div>
  }

  render(<Templates />)
  const search = await screen.findByRole('searchbox', { name: 'Search templates' })
  fireEvent.change(search, { target: { value: 'independent reviewer' } })
  const workflows = within(screen.getByRole('region', { name: 'Workflows' }))
  const disclosure = workflows.getByRole('button', { name: /Customer feedback.*View workflow/ })
  expect(disclosure).toHaveAttribute('aria-expanded', 'false')
  fireEvent.click(disclosure)
  expect(disclosure).toHaveAttribute('aria-expanded', 'true')
  const roles = within(workflows.getByRole('list', { name: 'Workflow roles in order' }))
  const roleItems = roles.getAllByRole('listitem')
  expect(roleItems).toHaveLength(roleNames.length)
  for (const [index, name] of roleNames.entries()) expect(within(roleItems[index]).getByText(name)).toBeVisible()
  expect(within(roleItems[0]).getByText('Role name already in use')).toBeVisible()
  expect(roles.getByRole('button', { name: 'Draft agent for Technical Investigator' })).toBeVisible()
  expect(roles.queryByRole('button', { name: 'Draft agent for Product Strategist' })).toBeNull()
  expect(within(roleItems[2]).getByText('Drafted as Roadmap assessment')).toBeVisible()
  expect(roles.getByRole('button', { name: 'Draft agent for Prototype Builder' })).toBeVisible()
  expect(roles.queryByRole('button', { name: 'Draft agent for Independent Reviewer' })).toBeNull()
  expect(within(roleItems[4]).getByText('Ambiguous template matches')).toBeVisible()
  for (const label of ['Approve', 'Decline']) expect(workflows.getByText(label)).toBeVisible()
  for (const label of ['Pursue', 'Defer']) expect(workflows.queryByText(label)).toBeNull()
  const decision = workflows.getByText('Your decision after review').parentElement!
  expect(within(decision).getByText(/^Not now sets the run aside until you decide\./)).toBeVisible()
  expect(decision).not.toHaveTextContent(/trial/i)
  expect(save).not.toHaveBeenCalled()
  expect(onWorkflow).not.toHaveBeenCalled()
  expect(list).toHaveBeenCalledTimes(1)

  fireEvent.click(roles.getByRole('button', { name: 'Draft agent for Evidence Scout' }))
  expect(screen.getByLabelText('Name')).toHaveValue('Evidence Scout')
  const install = screen.getByRole('button', { name: 'Install as draft' })
  expect(install).toBeDisabled()
  const scope = 'Fixture workspace #product-feedback, May fixture call notes only'
  fireEvent.change(screen.getByLabelText('Sources and scope'), { target: { value: scope } })
  fireEvent.click(install)
  fireEvent.click(await screen.findByRole('button', { name: 'Close' }))
  expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    schemaVersion: 3, name: 'Evidence Scout', plan: expect.objectContaining({ sources: [scope] }),
    instructions: expect.stringContaining('Write an evidence report for Technical Investigator'),
  }), undefined, undefined, 'innovation-workflow:Evidence Scout')
  const [definition] = save.mock.calls[0]
  expect(definition.instructions).toContain('Use existing access')
  expect(definition.instructions).toContain('omit credentials, personal identifiers and raw messages or transcripts')
  expect(definition.instructions).toContain('Do not send messages, contact customers, change tickets or shared files')

  expect(screen.getByRole('searchbox')).toHaveValue('independent reviewer')
  expect(screen.getByRole('button', { name: /Customer feedback.*Hide workflow/ })).toHaveFocus()
  expect(screen.queryByRole('button', { name: 'Draft agent for Evidence Scout' })).toBeNull()
  const scout = within(screen.getByRole('list', { name: 'Workflow roles in order' })).getAllByRole('listitem')[0]
  expect(within(scout).getByText('Agent exists')).toBeVisible()
  expect(within(scout).getByText('Ambiguous agent name')).toBeVisible()
  const setup = screen.getByRole('button', { name: 'Continue to workflow setup' })
  fireEvent.click(setup)
  expect(onWorkflow).toHaveBeenCalledExactlyOnceWith(workflowName, roleNames)
  expect(configure).not.toHaveBeenCalled()
  expect(schedule).not.toHaveBeenCalled()
  expect(runNow).not.toHaveBeenCalled()
  expect(openRun).not.toHaveBeenCalled()
})

it.each(roleNames)('carries the scoped evidence trail through %s', name => {
  const index = roleNames.indexOf(name)
  const { key, template } = innovationWorkflow.roles[index]
  expect(key).toBe(`innovation-workflow:${name}`)
  expect(template.name).toBe(name)
  if (index > 0) {
    expect(template.scope).toContain(`approved ${roleNames[index - 1]} handoff`)
    expect(template.instructions).toContain(`Use the ${roleNames[index - 1]}`)
  }
  if (index < roleNames.length - 1) expect(template.instructions).toContain(roleNames[index + 1])
  else expect(template.instructions).toContain('Write a decision brief for the human owner that retains the evidence trail')
  expect(template.instructions).toContain('Carry forward scoped evidence, counterexamples, unresolved gaps and approved references from the preceding report')
  expect(template.instructions).toContain('Keep the original source with each claim and distinguish earlier evidence from what you verified at this step')
  expect(template.instructions).toContain('Retain only details and references approved for this workflow handoff')
})
