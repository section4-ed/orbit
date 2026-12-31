import { afterEach, describe, expect, it } from 'vitest'
import { automaticChoice, delegationMessage } from '../../../src/main/sessionTools/delegation'
import { openDb } from '../../../src/main/store/db'
import { createRun } from '../../../src/main/store/runs'
import { setSetting } from '../../../src/main/store/settings'
import { DELEGATION_KEY, delegationRunKey, parseDelegation, type DelegationSettings } from '../../../src/shared/delegation'
import { MODELS_SHOWN_KEY, setDiscovered } from '../../../src/shared/models'
import { OPENROUTER_SHOWN_KEY } from '../../../src/shared/openrouter'
import { DELEGATION_OPENER, withoutDelegation } from '../../../src/shared/orbitContext'

const opus = { provider: 'claude', model: 'claude-opus-5-5' } as const
const sonnet = { provider: 'claude', model: 'claude-sonnet-5-5' } as const
const terra = { provider: 'codex', model: 'gpt-6.1-terra' } as const
const sol = { provider: 'codex', model: 'gpt-6.2-sol' } as const
const router = { provider: 'codex', model: 'openrouter/auto-code' } as const

function configure(db: ReturnType<typeof openDb>, settings: Partial<DelegationSettings> = {}) {
  setSetting(db, DELEGATION_KEY, JSON.stringify({ ...parseDelegation(null), strategy: 'balanced', ...settings }))
}

function leadRun(db: ReturnType<typeof openDb>) {
  return createRun(db, { ...opus, folder: '/workspace', instruction: 'Check the export', permissionProfile: 'auto', effort: null, status: 'running' })
}

afterEach(() => setDiscovered({}))

describe('native automatic worker choice', () => {
  it('prefers the lead provider in Balanced and Conservative, and the least costly eligible model in Economy', () => {
    using db = openDb(':memory:')
    const lead = leadRun(db)
    configure(db, { roles: { [opus.model]: ['lead', 'execute'], [sonnet.model]: ['execute'], [terra.model]: ['execute'] } })
    expect(automaticChoice(db, lead, 'execute', {})).toEqual(sonnet)
    setSetting(db, delegationRunKey(lead.id), 'conservative')
    expect(automaticChoice(db, lead, 'execute', {})).toEqual(sonnet)
    setSetting(db, delegationRunKey(lead.id), 'economy')
    expect(automaticChoice(db, lead, 'execute', {})).toEqual(terra)
    setSetting(db, delegationRunKey(lead.id), 'off')
    expect(automaticChoice(db, lead, 'execute', {})).toBeUndefined()
  })

  it('filters by role, provider, visibility and cross-provider policy', () => {
    using db = openDb(':memory:')
    const lead = leadRun(db)
    const roles: DelegationSettings['roles'] = { [opus.model]: ['lead', 'review'], [sonnet.model]: ['execute'], [sol.model]: ['execute', 'review'] }
    configure(db, { roles })
    expect(automaticChoice(db, lead, 'review', {})).toEqual(sol)
    expect(automaticChoice(db, lead, 'review', {}, 'claude')).toEqual(opus)
    expect(automaticChoice(db, lead, 'execute', {}, 'codex')).toEqual(sol)
    expect(automaticChoice(db, lead, 'execute', { providerShown: (provider) => provider !== 'codex' }, 'codex')).toBeUndefined()
    expect(automaticChoice(db, lead, 'execute', {}, 'copilot')).toBeUndefined()
    expect(automaticChoice(db, lead, 'lead', {})).toBeUndefined()
    expect(automaticChoice(db, lead, undefined, {})).toBeUndefined()
    expect(automaticChoice(db, { ...lead, origin: 'external' }, 'execute', {})).toBeUndefined()

    configure(db, { roles, crossProvider: false })
    expect(automaticChoice(db, lead, 'execute', {}, 'codex')).toBeUndefined()
    expect(automaticChoice(db, lead, 'execute', {})).toEqual(sonnet)
    setSetting(db, MODELS_SHOWN_KEY, JSON.stringify({ [sonnet.model]: false }))
    expect(automaticChoice(db, lead, 'execute', {})).toBeUndefined()
  })

  it('uses an unpriced route only when the eligible candidates have no known price', () => {
    using db = openDb(':memory:')
    const lead = leadRun(db)
    const roles: DelegationSettings['roles'] = { [opus.model]: ['lead'], [terra.model]: ['execute'], [router.model]: ['execute'] }
    configure(db, { roles })
    const available = { routerAvailable: () => true }
    expect(automaticChoice(db, lead, 'execute', available)).toEqual(terra)
    setSetting(db, MODELS_SHOWN_KEY, JSON.stringify({ [terra.model]: false }))
    expect(automaticChoice(db, lead, 'execute', available, 'codex')).toEqual(router)
    expect(automaticChoice(db, lead, 'execute', { routerAvailable: () => false })).toBeUndefined()
    setSetting(db, OPENROUTER_SHOWN_KEY, 'off')
    expect(automaticChoice(db, lead, 'execute', available)).toBeUndefined()
  })

  it('breaks equal-price ties consistently regardless of discovered order and skips retired models', () => {
    using db = openDb(':memory:')
    const lead = leadRun(db)
    const other = { provider: 'codex', model: 'gpt-6.1-sol' } as const
    const current = { id: sol.model, provider: sol.provider, label: 'Sol 6.2' }
    const older = { id: other.model, provider: other.provider, label: 'Sol 6.1' }
    configure(db, { roles: { [opus.model]: ['lead'], [sol.model]: ['execute'], [other.model]: ['execute'] } })
    setDiscovered({ codex: [current, older] })
    expect(automaticChoice(db, lead, 'execute', {})).toEqual(other)
    setDiscovered({ codex: [older, current] })
    expect(automaticChoice(db, lead, 'execute', {})).toEqual(other)
    setDiscovered({ codex: [current] })
    expect(automaticChoice(db, lead, 'execute', {})).toEqual(sol)
  })
})

it('keeps roster and limits out of short, wire-only delegation guidance', () => {
  using db = openDb(':memory:')
  const lead = leadRun(db)
  configure(db)
  const message = { text: 'Run the export checks.', images: [] }
  function guidance(run: typeof lead) {
    const prompt = delegationMessage(db, run, message, 1, {}).text
    expect(withoutDelegation(prompt)).toBe(message.text)
    const context = prompt.slice(prompt.indexOf(DELEGATION_OPENER))
    expect(context).not.toMatch(/usd|per million|concurrent|follow-ups|claude-opus|approval/i)
    return context.slice(DELEGATION_OPENER.length, context.indexOf('</orbit_context>')).trim()
  }

  const balanced = guidance(lead)
  expect(balanced.length).toBeLessThanOrEqual(300)
  expect(balanced).toContain('wait=false')
  expect(balanced).toContain('independent review')
  expect(balanced).toContain('role=execute or review')
  expect(balanced).toContain('Avoid overlapping writes')

  const child = leadRun(db)
  db.prepare("INSERT INTO delegation_workers(run_id, lead_id, seq, role) VALUES (?, ?, 1, 'execute')").run(child.id, lead.id)
  const executor = guidance(child)
  expect(executor.length).toBeLessThanOrEqual(120)
  expect(executor).toContain('Never delegate or message the lead')
  expect(executor).toContain('evidence, paths, checks and gaps')
})
