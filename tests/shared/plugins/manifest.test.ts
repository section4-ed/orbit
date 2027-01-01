import { describe, expect, it } from 'vitest'
import sample from '../../../examples/session-shortcut/manifest.json'
import { ORBIT_PLUGIN_API_VERSION, parseManifest, PROJECT_GRANTS } from '../../../src/shared/plugins/manifest'
import { connector } from '../../main/plugins/sampleConnector'

const parse = (input: unknown) => parseManifest(input, ORBIT_PLUGIN_API_VERSION)

describe('plugin manifests', () => {
  it('accepts the standalone example and returns independent values', () => {
    const result = parse(sample)
    expect(result).toEqual(sample)
    expect(result.contributes.tabs[0]).not.toBe(sample.contributes.tabs[0])
  })

  it('accepts a compatible range and a nested local view', () => {
    const manifest = { ...sample, orbitApi: '>=0.0.1 <0.1.0', view: 'assets/views/main.js' }
    expect(parse(manifest)).toEqual(manifest)
  })

  it('accepts the exact provider-read tuple', () => {
    const grants = ['sessions.cardData', 'sessions.interactive', 'connectors.read:provider-reads']
    expect(parse({ ...sample, connector, grants })).toMatchObject({ grants, connector })
  })

  it('accepts only the canonical subsets and their matching profiles', () => {
    const [cards, actions, reads] = PROJECT_GRANTS
    for (const grants of [[cards], [cards, actions], [reads], [cards, reads], [...PROJECT_GRANTS]]) {
      const declaration = { ...sample, grants, ...(grants.includes(reads) && { connector }) }
      expect(parse(declaration)).toEqual(declaration)
      const mismatch = grants.includes(reads) ? { ...sample, grants } : { ...sample, grants, connector }
      expect(() => parse(mismatch)).toThrow('Unsupported plugin grants')
    }
    for (const grants of [[], [actions], [actions, reads], [cards, cards], [reads, cards]]) {
      expect(() => parse({ ...sample, grants, ...(grants.includes(reads) && { connector }) })).toThrow('Unsupported plugin grants')
    }
  })

  it.each([
    ['incomplete', PROJECT_GRANTS.slice(0, 2)],
    ['reordered', [...PROJECT_GRANTS].reverse()],
    ['combined', [...PROJECT_GRANTS, 'connectors.read:codex-reads']],
    ['Codex-only', ['sessions.cardData', 'sessions.interactive', 'connectors.read:codex-reads']],
    ['unrecognized read grant', [...PROJECT_GRANTS.slice(0, 2), 'connectors.read:unknown']],
    ['serialized stand-in', { toJSON: () => PROJECT_GRANTS }],
  ])('rejects %s connector grants', (_label, grants) => {
    expect(() => parse({ ...sample, connector, grants })).toThrow('Unsupported plugin grants')
  })

  it.each([
    ['non-object', null],
    ['unknown grant', { ...sample, grants: ['session.read'] }],
    ['missing view', { ...sample, view: undefined }],
    ['invalid source ID', { ...sample, id: 'Session Shortcut' }],
    ['control in display name', { ...sample, name: 'Session\u202eshortcut' }],
    ['unreleased stable API', { ...sample, orbitApi: '^1.0.0' }],
    ['incompatible range', { ...sample, orbitApi: '^2.0.0' }],
    ['invalid range', { ...sample, orbitApi: 'version one' }],
    ['blank range', { ...sample, orbitApi: ' ' }],
    ['prerelease version', { ...sample, version: '1.0.0-beta.1' }],
    ['noncanonical version', { ...sample, version: '01.0.0' }],
    ['absolute path', { ...sample, view: '/view.js' }],
    ['parent path', { ...sample, view: 'other/../view.js' }],
    ['query string', { ...sample, view: 'view.js?url' }],
    ['extra contribution', { ...sample, contributes: { ...sample.contributes, worker: {} } }],
    ['missing tab', { ...sample, contributes: { ...sample.contributes, tabs: [] } }],
    ['second action', {
      ...sample,
      contributes: { ...sample.contributes, 'home.sessionActions': [{ id: 'open', label: 'Open' }, { id: 'close', label: 'Close' }] }
    }],
    ['duplicate ID', { ...sample, contributes: { ...sample.contributes, tabs: [{ id: 'open', label: 'Open' }] } }],
    ['undeclared entry point', {
      ...sample,
      contributes: { ...sample.contributes, tabs: [{ ...sample.contributes.tabs[0], view: 'different.js' }] }
    }]
  ])('rejects %s', (_label, manifest) => {
    expect(() => parse(manifest)).toThrow()
  })
})
