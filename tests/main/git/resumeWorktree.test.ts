// @vitest-environment node
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { respondToBlocker } from '../../../src/main/blockerResponse'
import { macOSBlocks } from '../../../src/main/folderGrant'
import { probeGit } from '../../../src/main/git/probe'
import { dbPath } from '../../../src/main/paths'
import { FakeAdapter } from '../../../src/main/providers/fake'
import { openDb } from '../../../src/main/store/db'
import { markGitGone, writeGitProgress } from '../../../src/main/store/gitProgress'
import { readReplyDraft, saveReplyDraft } from '../../../src/main/store/replyDrafts'
import { getRun, listChildRuns, openDeliveryMessage } from '../../../src/main/store/runs'
import { addBlocker, clearBlocker, sessionBlockers } from '../../../src/main/store/sessionBlockers'
import { RunSupervisor } from '../../../src/main/supervisor'
import { launchDirectory } from '../../../src/main/tickets/policy'
import type { Run } from '../../../src/shared/types'
import { msg } from '../helpers'
import { git, repoTemplate, tempRepo } from './repo'

await repoTemplate('feat')
let root: string
let repo: string
let folder: string
let db: DatabaseSync
let codex: FakeAdapter
let sup: RunSupervisor

beforeEach(async () => {
  ;({ root, repo } = await tempRepo('orbit-resume-', 'feat'))
  folder = join(repo, '.claude', 'worktrees', 'sample')
  await git(repo, 'worktree', 'add', '-q', folder, 'feat')
  vi.stubEnv('ORBIT_HOME', join(root, 'data'))
  db = openDb(dbPath())
  codex = new FakeAdapter('codex')
  sup = new RunSupervisor(db, { codex, claude: new FakeAdapter('claude'), dot: new FakeAdapter('dot'),
    gemini: new FakeAdapter('gemini'), copilot: new FakeAdapter('copilot') }, () => {})
})

afterEach(() => {
  db.close()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

async function start(parent?: Run) {
  const run = await sup.startRun('codex', msg('Prepare a sample'), { folder, ...(parent && { parentRef: 'codex:' + parent.nativeRef }) })
  codex.emit(run.id, { type: 'turn.completed' })
  return run
}

async function remove(merged = true) {
  writeGitProgress(db, folder, (await probeGit(folder))!)
  if (merged) await git(repo, 'merge', '-q', '--no-ff', 'feat', '-m', 'Merge sample')
  await git(repo, 'worktree', 'remove', folder)
  await git(repo, 'branch', '-D', 'feat')
  markGitGone(db, folder, merged)
}

const request = (run: Run) => {
  addBlocker(db, run.id, { blocker: 'Review', action: 'Choose a color', ticket: '' })
  return sessionBlockers(db, run.id)[0]!.id
}

const reply = (run: Run, id: string) => respondToBlocker({
  db, supervisor: sup, home: root, sources: [], folderChecks: macOSBlocks(async () => {}),
}, run.id, id, run.nativeRef!, { kind: 'reply', text: 'Blue' }, vi.fn())

it('restores one checkout for concurrent parent and child replies and never relaunches their threads', async () => {
  const parent = await start()
  const child = await start(parent)
  const draft = saveReplyDraft(db, child, 'empty', 'Different idea')
  const id = request(child)
  await remove()
  writeFileSync(join(repo, 'README'), 'Local changes')
  const trace = join(root, 'trace')
  vi.stubEnv('GIT_TRACE', trace)
  const [, response] = await Promise.all([sup.continueRun(parent.id, msg('Review again')), reply(child, id)])
  expect(response).toEqual({ sent: true })
  for (const run of [parent, child]) {
    expect(getRun(db, run.id)).toMatchObject({ folder, nativeRef: run.nativeRef })
    expect(codex.callsOf('resume').filter(c => c.cfg.runId === run.id)).toMatchObject([{ cfg: { folder, nativeRef: run.nativeRef } }])
    expect(codex.callsOf('send').filter(c => c.runId === run.id)).toHaveLength(1)
    expect(launchDirectory(db, run.id)).toBeNull()
  }
  expect(listChildRuns(db, 'codex:' + parent.nativeRef).map(c => c.id)).toEqual([child.id])
  expect(codex.callsOf('start')).toHaveLength(2)
  expect(readReplyDraft(db, child)).toEqual(draft)
  expect(sessionBlockers(db, child.id)).toEqual([])
  expect(readFileSync(join(folder, 'README'), 'utf8')).toBe('README')
  expect(readFileSync(join(repo, 'README'), 'utf8')).toBe('Local changes')
  expect(await git(folder, 'branch', '--show-current')).toBe('feat')
  expect(await git(folder, 'rev-parse', 'HEAD')).toBe(await git(repo, 'rev-parse', 'main'))
  expect(readFileSync(trace, 'utf8').match(/built-in: git worktree add/g)).toHaveLength(1)
})

it('keeps a failed reply and retries it once after verification, without reviving dismissed attention', async () => {
  const run = await start()
  const id = request(run)
  await remove()
  db.prepare('DELETE FROM run_worktrees').run() // session from before checkout identities were saved
  const progress = db.prepare('SELECT head_sha FROM git_progress').get()!
  db.prepare('UPDATE git_progress SET head_sha = NULL').run()
  expect(await reply(run, id)).toMatchObject({ sent: false, error: expect.stringContaining('Restore') })
  expect(clearBlocker(db, run.id, id)).toBe(true)
  const draft = saveReplyDraft(db, run, 'empty', 'Review again')
  await sup.continueRun(run.id, { ...msg(draft.text), draftRevision: draft.revision })
  const saved = openDeliveryMessage(db, run.id)!
  expect(saved.event).toMatchObject({ savedForRetry: true, text: draft.text })
  expect(codex.callsOf('resume')).toHaveLength(0)
  expect(existsSync(folder)).toBe(false)
  const newer = saveReplyDraft(db, run, draft.revision, 'Unrelated edit')
  db.prepare('UPDATE git_progress SET head_sha = ?').run(progress.head_sha!)
  const retry = () => sup.resolveDelivery(run.id, 'resend', saved.seq)
  expect(await Promise.all([retry(), retry()])).toEqual([{ ok: true }, { ok: false }])
  expect(await retry()).toEqual({ ok: false })
  expect(readReplyDraft(db, run)).toEqual(newer)
  expect(codex.callsOf('send')).toMatchObject([{ runId: run.id, text: draft.text }])
  expect(openDeliveryMessage(db, run.id)).toBeNull()
  expect(sessionBlockers(db, run.id)).toEqual([])
})

it.each(['unmerged', 'replacement repo', 'symlink', 'occupied', 'branch collision'])('withholds the reply for %s', async problem => {
  const run = await start()
  await remove(problem !== 'unmerged')
  if (problem === 'replacement repo') {
    renameSync(repo, repo + '-old')
    cpSync(repo + '-old', repo, { recursive: true })
  }
  if (problem === 'symlink') symlinkSync(repo, folder)
  if (problem === 'occupied') mkdirSync(folder)
  if (problem === 'branch collision') await git(repo, 'branch', 'feat', 'main')
  await sup.continueRun(run.id, msg('Check'))
  expect(codex.callsOf('send')).toHaveLength(0)
  expect(getRun(db, run.id)?.error).toContain('Restore')
  expect(openDeliveryMessage(db, run.id)?.message?.text).toBe('Check')
  expect(existsSync(folder)).toBe(problem === 'symlink' || problem === 'occupied')
})

it('checks the recovered directory at dispatch even when a live adapter skipped beforeResume', async () => {
  const run = await start()
  await remove()
  codex.beforeResume = () => {
    renameSync(folder, folder + '-old')
    mkdirSync(folder)
  }
  await sup.continueRun(run.id, msg('Check'))
  expect(codex.callsOf('send')).toHaveLength(0)
  expect(openDeliveryMessage(db, run.id)?.event.savedForRetry).toBe(true)
})

it('never runs a checkout filter, even when only a smudge command is configured', async () => {
  const run = await start()
  await remove()
  const marker = join(root, 'ran')
  writeFileSync(join(repo, '.git', 'info', 'attributes'), 'README filter=demo\n')
  const config = join(root, 'branch.config')
  await git(repo, 'config', '--file', config, 'filter.demo.smudge', `touch "${marker}" && cat`)
  await git(repo, 'config', 'includeIf.onbranch:feat.path', config)
  await sup.continueRun(run.id, msg('Check'))
  expect(existsSync(marker)).toBe(false)
  expect(codex.callsOf('send')).toHaveLength(1)
})

it('starts no Git command on ordinary replies and refuses a lost registration before writing', async () => {
  const trace = join(root, 'trace')
  vi.stubEnv('GIT_TRACE', trace)
  const run = await start()
  await sup.continueRun(run.id, msg('First'))
  codex.emit(run.id, { type: 'turn.completed' })
  codex.beforeResume = () => rmSync(join(folder, '.git'))
  await sup.continueRun(run.id, msg('Second'))
  await sup.continueRun(run.id, msg('Third'))
  expect(codex.callsOf('send')).toMatchObject([{ text: 'First' }])
  expect(codex.callsOf('resume')).toHaveLength(2)
  expect(existsSync(trace)).toBe(false)
})

it('checks the delivery guard before creating a replacement', async () => {
  const run = await start()
  await remove()
  const guard = Object.assign(() => {}, { beforeResume: () => { throw new Error('Request withdrawn') } })
  await expect(sup.continueRun(run.id, msg('Review'), guard)).rejects.toThrow('Request withdrawn')
  expect(existsSync(folder)).toBe(false)
  expect(codex.callsOf('send')).toHaveLength(0)
})

it('does not adopt another checkout that reused the branch name for new commits', async () => {
  const run = await start()
  await remove()
  await git(repo, 'worktree', 'add', '-b', 'feat', folder, 'main')
  await git(folder, 'commit', '--allow-empty', '-m', 'Independent work')
  await sup.continueRun(run.id, msg('Check'))
  expect(codex.callsOf('send')).toHaveLength(0)
  expect(await git(folder, 'log', '-1', '--format=%s')).toBe('Independent work')
})

it('lets a sibling use the exact recovered checkout after the first session commits new work', async () => {
  const parent = await start()
  const child = await start(parent)
  await remove()
  await sup.continueRun(parent.id, msg('Continue'))
  await git(folder, 'commit', '--allow-empty', '-m', 'Next change')
  writeGitProgress(db, folder, (await probeGit(folder))!)
  await sup.continueRun(child.id, msg('Review'))
  expect(codex.callsOf('send')).toMatchObject([{ runId: parent.id }, { runId: child.id }])
  expect(launchDirectory(db, child.id)).toBeNull()
})

it('leaves an intact worktree usable after detaching HEAD', async () => {
  const run = await start()
  await git(folder, 'switch', '--detach', 'HEAD')
  await sup.continueRun(run.id, msg('Check'))
  expect(codex.callsOf('send')).toHaveLength(1)
})

it('leaves edits in a manually replaced checkout untouched', async () => {
  const run = await start()
  await remove()
  await git(repo, 'worktree', 'add', '-b', 'feat', folder, 'main')
  writeFileSync(join(folder, 'README'), 'Independent edit')
  await sup.continueRun(run.id, msg('Check'))
  expect(codex.callsOf('send')).toHaveLength(0)
  expect(readFileSync(join(folder, 'README'), 'utf8')).toBe('Independent edit')
  await git(folder, 'restore', 'README')
  await sup.continueRun(run.id, msg('Follow up'))
  expect(codex.callsOf('send')).toMatchObject([{ text: 'Follow up' }])
  expect(openDeliveryMessage(db, run.id)?.message?.text).toBe('Check')
})
