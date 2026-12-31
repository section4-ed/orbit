import { lstatSync, realpathSync } from 'node:fs'
import { readFile, realpath } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Run } from '../../shared/types'
import { directoryIdentity } from '../paths'
import { isProtectedFolder } from '../protectedPaths'
import { registeredWorktree } from '../sessionTools/worktree'
import { storedGit } from '../store/gitProgress'
import { stmt } from '../store/sqlite'
import { launchDirectory } from '../tickets/policy'
import { ceilingAbove, configEnv, filterDrivers, filtersOff, git } from './cli'
import { forgetGitPointersIn } from './pointer'
import { mergedThrough } from './probe'
import { inWorktreeTurn } from './worktreeTurn'

// Separate from tracker_run_folders. A replacement can resume a conversation but
// must never become the directory that authorized a project grant.
interface Checkout {
  repository: string
  branch: string
  directory: string
}

export function worktreeRoot(folder: string): string | undefined {
  const root = dirname(dirname(dirname(folder)))
  if (join(root, '.claude', 'worktrees', basename(folder)) === folder) return root
}

function remember(db: DatabaseSync, id: string, checkout: Checkout, previous: string | null = null) {
  stmt(db, 'INSERT OR REPLACE INTO run_worktrees (run_id, repository, branch, directory, previous) VALUES (?, ?, ?, ?, ?)')
    .run(id, checkout.repository, checkout.branch, checkout.directory, previous)
}

export const unverifiedWorktree = (folder: string) =>
  new Error(`Orbit could not verify the worktree at ${folder}. Restore the original linked checkout there without overwriting existing work, then try again.`)

// The directory can survive removal of its .git file. Recheck the registration at
// dispatch too, including an adapter that already has the thread open.
function registration(file: string) {
  const info = lstatSync(file, { bigint: true })
  if (!info.isFile()) throw unverifiedWorktree(dirname(file))
  return `${info.dev}:${info.ino}:${info.ctimeNs}`
}

/** Read only checkout metadata. Never start Git on launch or on an unchanged reply. */
async function checkoutAt(root: string, folder: string) {
  const common = join(root, '.git')
  const pointer = join(folder, '.git')
  const stamp = registration(pointer)
  const tree = await registeredWorktree(root, folder)
  if (!tree || tree.commonDir !== common || await realpath(tree.gitDir) !== tree.gitDir) throw unverifiedWorktree(folder)
  const metadata = ['gitdir', 'commondir', 'HEAD'].map(file => join(tree.gitDir, file))
  const stamps = metadata.map(registration)
  const head = (await readFile(join(tree.gitDir, 'HEAD'), 'utf8')).trim()
  const branch = /^ref: refs\/heads\/(.+)$/.exec(head)?.[1] ?? ''
  const repository = directoryIdentity(common)
  const directory = directoryIdentity(folder)
  if ((!branch && !sha.test(head)) || !repository || !directory) throw unverifiedWorktree(folder)
  const verify = () => {
    if (registration(pointer) !== stamp || metadata.some((file, i) => registration(file) !== stamps[i]) ||
      directoryIdentity(common) !== repository ||
      realpathSync.native(folder) !== folder || directoryIdentity(folder) !== directory) throw unverifiedWorktree(folder)
  }
  verify()
  return { repository, branch, directory, verify }
}

export async function launchWorktree(root: string, folder: string) {
  // An unrecognized layout must not prevent an ordinary launch.
  return realpath(root).then(project => checkoutAt(project, folder)).catch(() => undefined)
}

export function recordWorktree(db: DatabaseSync, id: string, checkout: Checkout | undefined, directory: string) {
  if (checkout?.directory === directory) remember(db, id, checkout)
  else stmt(db, 'DELETE FROM run_worktrees WHERE run_id = ?').run(id)
}

const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

/** Only recreate the exact, absent linked checkout. Never switch an existing
 * branch, force an add or remove anything after a failed add. */
export async function resumeWorktree(db: DatabaseSync, run: Run, project: string, current: string | undefined,
  signal: AbortSignal, check: () => void): Promise<(Checkout & { verify(): void; restored?: string | undefined }) | undefined> {
  const { id, folder } = run
  const known = stmt(db, 'SELECT repository, branch, directory FROM run_worktrees WHERE run_id = ?').get(id) as Checkout | undefined
  const original = known?.directory ?? launchDirectory(db, id)
  const unchanged = current && current === original
  const last = known && unchanged ? null : storedGit(db, folder)
  if (!known && unchanged && last?.toplevel !== folder) return
  const root = await realpath(project)
  const common = join(root, '.git')
  const name = basename(folder)
  const target = join(root, '.claude', 'worktrees', name)
  const branch = known?.branch ?? last?.branch
  const repository = directoryIdentity(common)
  const checkPaths = () => {
    if (!repository || (known && known.repository !== repository) || directoryIdentity(common) !== repository ||
      realpathSync.native(dirname(folder)) !== dirname(target) || realpathSync.native(common) !== common) throw unverifiedWorktree(folder)
  }
  checkPaths()
  if (unchanged) {
    const checkout = await checkoutAt(root, target)
    if (checkout.directory !== current || checkout.repository !== repository) throw unverifiedWorktree(folder)
    return checkout
  }

  if (!run.nativeRef || run.origin !== 'orbit' || !branch || !repository || isProtectedFolder([name])) throw unverifiedWorktree(folder)
  return inWorktreeTurn(common, async () => {
    checkPaths()
    const entry = lstatSync(target, { throwIfNoEntry: false })
    const existing = entry && directoryIdentity(target)
    if (entry && !existing) throw unverifiedWorktree(folder)
    // A sibling could have finished the add while we waited, or committed more
    // work since. Only accept that exact pair of directory identities.
    if (original && existing && stmt(db, `SELECT 1 FROM run_worktrees
        WHERE previous = ? AND directory = ? AND repository = ? AND branch = ? LIMIT 1`)
      .get(original, existing, repository, branch)) {
      const checkout = await checkoutAt(root, target)
      if (checkout.directory !== existing || checkout.repository !== repository || checkout.branch !== branch) throw unverifiedWorktree(folder)
      check()
      remember(db, id, checkout, original)
      return checkout
    }

    // A poller's merged label can refer to a remote branch. Require the actual local
    // base to contain the saved commit. A missing branch or a path alone proves nothing.
    if (existing !== current || !last || last.toplevel !== target || last.commonDir !== common || last.branch !== branch ||
      !last.headSha || !sha.test(last.headSha) || !last.base || branch === last.base) throw unverifiedWorktree(folder)
    const { headSha, base } = last
    const options = { signal, timeout: 0, env: { ...ceilingAbove(root), GIT_NO_REPLACE_OBJECTS: '1' } }
    const ref = 'refs/heads/' + base
    const [top, gitDir, shared, tip] = (await git(root,
      ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir', '--verify', ref + '^{commit}'], options)).split('\n')
    if (top !== root || gitDir !== common || shared !== common || !tip || !sha.test(tip)) throw unverifiedWorktree(folder)
    await git(root, ['merge-base', '--is-ancestor', headSha, tip], options)
    const missing = !existing
    if (missing) {
      if (last.changed || last.state === 'uncommitted' || !await mergedThrough(root, headSha, { ref, sha: tip }, options)) throw unverifiedWorktree(folder)
      check()
      checkPaths()
      if (lstatSync(target, { throwIfNoEntry: false })) throw unverifiedWorktree(folder)
      // Only the new checkout sees branch-conditional filter configuration.
      // Register it first, then populate the empty index with those filters disabled.
      await git(root, ['worktree', 'add', '--quiet', '--no-checkout', '-b', branch, '--', target, tip], options)
      forgetGitPointersIn(target)
    }
    // A matching branch name alone is insufficient if someone reused the path.
    const checkout = await checkoutAt(root, target)
    if (checkout.repository !== repository || checkout.branch !== branch || (existing && checkout.directory !== existing)) throw unverifiedWorktree(folder)
    const local = { ...options, env: { ...options.env, ...ceilingAbove(target) } }
    const [tree, repo, actual] = (await git(target,
      ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--verify', 'HEAD^{commit}'], local)).split('\n')
    if (tree !== target || repo !== common || !actual || !sha.test(actual)) throw unverifiedWorktree(folder)
    if (actual !== tip) {
      if (missing) throw unverifiedWorktree(folder)
      await git(root, ['merge-base', '--is-ancestor', headSha, actual], options)
      await git(root, ['merge-base', '--is-ancestor', actual, tip], options)
    }
    const drivers = await filterDrivers(target, local)
    const safe = { ...local, env: { ...local.env, ...configEnv(filtersOff(drivers)) } }
    check()
    checkPaths()
    checkout.verify()
    if (missing) {
      await git(target, ['read-tree', '-m', '-u', tip], safe)
    } else if (await git(target, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=dirty'], safe)) {
      throw unverifiedWorktree(folder)
    }
    check()
    checkout.verify()
    remember(db, id, checkout, original)
    return { ...checkout, restored: missing ? `Restored ${branch} from local ${base} at ${tip.slice(0, 8)}. Only committed changes on that base are included.` : undefined }
  })
}
