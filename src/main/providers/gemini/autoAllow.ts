import { lstat, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isRecord } from '../../../shared/guards'
import { isInside, realHome } from '../../paths'
import { belowWorktree, inDataRoot, isProtected, isProtectedFolder } from '../../protectedPaths'

/**
 * The edit tools agy offers over ACP that `auto` may allow in-band, with every raw-input key each one sends and what
 * it holds (as recorded in tests/fixtures/gemini): `path` names the file and is checked; `text` is file content and
 * `flag` a boolean, neither of which names a file. Any other tool, a key not listed, or a value of another type asks.
 */
const AUTO_EDIT_TOOLS: Record<string, Record<string, 'path' | 'text' | 'flag'>> = {
  write_file: { Path: 'path', Content: 'text', Overwrite: 'flag' },
  edit_file: { Path: 'path', Target: 'text', Replacement: 'text' },
}

const INSTRUCTION_FILES = new Set(['agents.md', 'claude.md', 'gemini.md'])
const isInstructionFile = (path: string): boolean => INSTRUCTION_FILES.has(basename(path).toLowerCase())

type Json = Record<string, unknown>
const asJson = (v: unknown): Json | null => (isRecord(v) ? v : null)

/**
 * Every file a permission request's tool call names, when it is a known edit tool sending only its known keys: the raw
 * input's path, each diff's path and each location's path. Null when any of that does not hold, so the request asks.
 */
function editPaths(call: unknown): string[] | null {
  const c = asJson(call)
  const schema = c && typeof c['name'] === 'string' ? AUTO_EDIT_TOOLS[c['name']] : undefined
  const input = asJson(c?.['rawInput'])
  if (!c || !schema || !input) return null
  // agy sends the input twice; which one it runs is its business, so they must agree.
  if ('args' in c && !isDeepStrictEqual(c['args'], input)) return null
  const paths: unknown[] = []
  for (const [key, value] of Object.entries(input)) {
    const holds = schema[key]
    if (holds === 'path') paths.push(value)
    else if (holds === 'text' ? typeof value !== 'string' : holds !== 'flag' || typeof value !== 'boolean') return null
  }
  if (!paths.length) return null
  const content = c['content'] ?? []
  const locations = c['locations'] ?? []
  if (!Array.isArray(content) || !Array.isArray(locations)) return null
  for (const item of content) if (asJson(item)?.['type'] === 'diff') paths.push(asJson(item)!['path'])
  for (const item of locations) paths.push(asJson(item)?.['path'])
  return paths.every((p): p is string => typeof p === 'string') ? paths : null
}

/**
 * Where a path really is, every symlink resolved: the path itself when it exists, else its nearest existing ancestor's
 * real path with the rest appended (a new file, perhaps in folders not made yet). Null when that cannot be known: a
 * relative path, or an entry that exists but does not resolve (a dangling link could point anywhere).
 */
async function realLocation(path: string): Promise<string | null> {
  if (!isAbsolute(path)) return null
  let at = resolve(path)
  const rest: string[] = []
  for (;;) {
    try {
      return join(await realpath(at), ...rest)
    } catch {
      // Only a missing entry is looked past.
      const missing = await lstat(at).then(
        () => false,
        (err: NodeJS.ErrnoException) => err.code === 'ENOENT',
      )
      if (!missing) return null
    }
    const parent = dirname(at)
    if (parent === at) return null
    rest.unshift(basename(at))
    at = parent
  }
}

/** A path relative to the run folder, split into segments; null when it is not inside it. */
function inside(root: string, path: string): string[] | null {
  const rel = relative(root, path)
  return rel && isInside(root, path) ? rel.split(sep) : null
}

/**
 * Home is too broad, and a protected folder cannot grant access to its own contents. Named worktrees still count as
 * workspaces, using the same exception as the extra-folder and side-session checks.
 */
function protectedRoot(path: string, home: string): boolean {
  return path === home || isProtectedFolder(belowWorktree(path.split(sep).filter(Boolean)))
}

/**
 * Whether Orbit may allow an ACP edit request in-band under Auto. The main folder must be eligible and every named
 * file must be in an eligible run folder after symlink resolution (agy can use /tmp and /private/tmp for one file).
 * Protected config, hooks and instruction files ask by their written or real paths, as do edits to Orbit's data root.
 */
export async function autoAllowsEdit(folders: readonly string[], call: unknown): Promise<boolean> {
  const paths = editPaths(call)
  // A `..` is taken out by text before symlinks are resolved, but the file system follows a link before its `..`: such
  // a path can name a file other than the one checked, so it asks.
  if (!paths || paths.some((p) => p.split(sep).includes('..'))) return false
  const [home, resolvedRoots] = await Promise.all([
    realHome(),
    Promise.all(folders.map(async (folder) => ({ folder: resolve(folder), real: await realpath(folder).catch(() => null) }))),
  ])
  const roots = resolvedRoots.map((root) => ({
    ...root,
    needsApproval: protectedRoot(root.folder, home) || (root.real !== null && protectedRoot(root.real, home)),
  }))
  const main = roots[0]
  if (main?.needsApproval || (main?.real && inDataRoot(main.real))) return false

  // One file usually comes three times (raw input, diff, location): each distinct path is resolved once, all at once.
  const unique = [...new Set(paths)]
  const reals = await Promise.all(unique.map(realLocation))
  return unique.every((path, i) => {
    const real = reals[i] ?? null
    if (real === null || isInstructionFile(path) || isInstructionFile(real) || inDataRoot(real)) return false
    const at = roots.some((r) => {
      const segments = r.real === null || r.needsApproval ? null : inside(r.real, real)
      return segments !== null && !isProtected(segments)
    })
    const written = resolve(path)
    return at && roots.every((r) => {
      // A path written through a protected folder name still asks, even if another root grants access to its target.
      const given = inside(r.folder, written)
      if (given && r.needsApproval) return false
      const segments = given ?? (r.real === null ? null : inside(r.real, written))
      return !segments || !isProtected(segments)
    })
  })
}
