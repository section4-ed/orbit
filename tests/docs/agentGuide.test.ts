// @vitest-environment node
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { expect, it } from 'vitest'

const root = resolve(__dirname, '../..')
const guide = readFileSync(resolve(root, 'AGENTS.md'), 'utf8')

it('keeps the complete root guide within half the default Codex project instruction budget', () => {
  expect(Buffer.byteLength(guide)).toBeLessThanOrEqual(16 * 1024)
})

it('keeps the required workflow, approval scope and safety rules in the root instructions', () => {
  const text = guide.replace(/\s+/g, ' ')
  for (const instruction of [
    'orbit-local.md',
    'Never edit in the main checkout',
    'Never run `git push origin main`',
    'Never commit the private publication policy',
    'check the candidate tree before merging and every outgoing snapshot and message before pushing, including retries',
    'Use a temporary Orbit home and temporary browser profiles',
    'Run real Codex checks only in temporary folders',
    'Never launch Orbit through LaunchServices in a check',
    'node scripts/worktree.mjs clean',
    'node scripts/worktree.mjs new <slug>',
    'pnpm typecheck && node --run test` in the worktree for every change',
    'Exercise the real behavior',
    'Simplify pass',
    'Correctness review',
    'without asking, unless the branch would ship a product decision Chad has not made',
    "For requested changes to this checkout, Chad's standing approval covers the local merge, " +
      'publication of the privacy-checked snapshot to the public `section4-ed/orbit` mirror, ' +
      'and removal of the merged worktree and its branch by `ship`.',
    'Respect narrower task instructions and provider decisions',
    'node scripts/worktree.mjs ship <slug>',
    'Minor and major bumps require Chad',
  ]) expect(text).toContain(instruction)
})

const tasks = [
  ['Product behavior', 'docs/using-orbit.md', 'docs/provider-support.md'],
  ['Feature ownership', 'docs/architecture.md', 'docs/architecture.md#capability-discovery'],
  ['Views', 'docs/development.md#reusing-ui'],
  ['Feature implementation', 'docs/performance-rules.md'],
  ['Service integrations', 'docs/plugins.md', 'docs/plugin-architecture.md'],
  ['Tests', 'docs/development.md'],
  ['Mirror setup', 'docs/publication.md'],
  ['Mac signing', 'docs/releases.md'],
  ['iPhone', 'tests/main/mobile/README.md#checks', 'docs/releases.md#iphone', 'tests/main/mobile/README.md#stage-for-an-archive'],
]

it('routes each task to its required instructions in the index', () => {
  const rows = guide.split('## Task index\n')[1]?.split('\n## ')[0].split('\n')
  for (const [task, ...links] of tasks) {
    const row = rows?.find(line => line.startsWith(`| ${task}`))
    for (const link of links) expect(row, task).toContain(`](${link})`)
  }
})

// The guides use inline relative links and plain, unique Markdown headings for anchors.
const guides = ['development', 'publication', 'releases', 'architecture', 'plugins', 'plugin-architecture', 'performance-rules']
for (const file of ['AGENTS.md', ...guides.map(name => `docs/${name}.md`)]) {
  it(`resolves local links and section anchors in ${file}`, () => {
    const source = resolve(root, file)
    for (const [, href] of readFileSync(source, 'utf8').matchAll(/\]\(([^)]+)\)/g)) {
      if (/^[a-z]+:/i.test(href)) continue
      const [path, anchor] = href.split('#')
      const target = path ? resolve(dirname(source), path) : source
      expect(existsSync(target), href).toBe(true)
      if (!anchor) continue
      const headings = [...readFileSync(target, 'utf8').matchAll(/^#{1,6} +(.+)$/gm)]
      expect(headings.map(([, title]) => title.trim().toLowerCase().replace(/ /g, '-')), href).toContain(anchor)
    }
  })
}
