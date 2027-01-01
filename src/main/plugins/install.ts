import { hasOutdatedPluginGrants, type PluginSource } from '../../shared/plugins/manifest'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { gt } from 'semver'
import { type InstalledPlugin, type PluginPreview, type PluginTrustMode, type PluginTrustStatus, needsUpdateApproval, pluginKey, samePluginSource } from '../../shared/plugins/install'
import { serialByKey } from '../serial'
import { installationRevision, carryPluginApproval, type PluginInstallation, type PluginStore, type VerifiedBundle } from '../store/plugins'
import { readPluginArchive } from './archive'
import { GitHubPlugins, type GitHubRelease } from './github'
import { listInstallations, recoverInstallations, releaseInfo, rollbackRelease, verifyStored, withRelease } from './lifecycle'
import { approvalStatus, pluginPermissionsChanged, forgetApproval, restoreApproval, sealApproval, verifySignedApproval } from './repositoryTrust'

const repositoryTrust = { approvalStatus, forgetApproval, restoreApproval, sealApproval, verifySignedApproval }
type InstallationSnapshot = { row: PluginInstallation | undefined; revision: number }

type Preview = {
  display: PluginPreview
  download?: { gitHub: GitHubRelease; archive: Buffer }
  bundle: VerifiedBundle
  expires: number
  prior: InstallationSnapshot
}

type Review = { controller: AbortController; current: () => boolean; preview?: Preview }
const REVIEW_TIME_MS = 5 * 60_000
const REQUEST_TIME_MS = 25_000

export class PluginInstaller {
  private reviews = new WeakMap<object, Review>()
  private readonly queue = serialByKey<void>()
  private recovered?: Promise<void>

  constructor(
    private readonly store: PluginStore,
    private readonly github: GitHubPlugins,
    private readonly changed: (source: PluginSource) => void,
    private readonly trust = repositoryTrust,
  ) {}

  ready() {
    return this.recovered ??= recoverInstallations(this.store).then(async () => {
      for (const row of this.store.list()) await this.restore(row, () => true)
    })
  }

  private async restore(row: PluginInstallation, current: () => boolean) {
    if (row.approval?.kind !== 'local') return
    const id = pluginKey(row.active.source)
    const prior = this.snapshot(id, row)
    const seal = await this.trust.restoreApproval(this.store.db, row)
    this.checkCurrent(current)
    this.verifySnapshot(id, prior)
    if (!seal) return
    const upgraded = { ...row, approval: { ...row.approval, seal } }
    try {
      this.save(upgraded, row)
    } catch {
      // The transaction rolled back. Keep the verified decision in memory
      // and retry the migration next startup without blocking other plugins.
      return
    }
    await this.trust.restoreApproval(this.store.db, upgraded)
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    return this.queue(undefined, async () => {
      await this.ready()
      return work()
    })
  }

  async list(keys?: readonly string[]): Promise<InstalledPlugin[]> {
    await this.ready()
    return this.displays(keys)
  }

  cancel(context: object): void {
    this.reviews.get(context)?.controller.abort()
    this.reviews.delete(context)
  }

  private get(id: string): PluginInstallation | undefined {
    return this.store.get(id)
  }

  private require(id: string): PluginInstallation {
    const existing = this.get(id)
    if (!existing) throw new Error('Plugin is not installed')
    return existing
  }

  private snapshot(id: string, row = this.get(id)): InstallationSnapshot {
    return { row, revision: installationRevision(this.store.db, id) }
  }

  private verifySnapshot(id: string, prior: InstallationSnapshot): void {
    if (installationRevision(this.store.db, id) !== prior.revision || !isDeepStrictEqual(this.get(id), prior.row)) {
      throw new Error('The installation changed. Review the plugin again')
    }
  }

  private displayTrust(bundle: VerifiedBundle, prior?: PluginInstallation): PluginTrustStatus | undefined {
    if (!bundle.manifest.grants) return undefined
    if (!prior) return { status: 'required', changes: [] }
    const candidate = carryPluginApproval(withRelease(prior, bundle), prior)
    if (!isDeepStrictEqual(prior.active.manifest.grants, bundle.manifest.grants) && candidate.approval?.kind === 'revoked') {
      return { status: 'revoked', changes: [pluginPermissionsChanged] }
    }
    return this.trust.approvalStatus(this.store.db, candidate)
  }

  private beginReview(context: object, current: () => boolean): Review {
    this.cancel(context)
    const review = { controller: new AbortController(), current }
    this.reviews.set(context, review)
    return review
  }

  private issueReview(review: Review, bundle: VerifiedBundle, prior: InstallationSnapshot, action: PluginPreview['action'], download?: Preview['download']): PluginPreview {
    const trust = this.displayTrust(bundle, prior.row)
    const display = {
      ...releaseInfo(bundle), account: download?.gitHub.account?.login, token: randomUUID(), action,
      ...(trust && { trust }),
    }
    review.preview = { display, download, bundle, expires: Date.now() + REVIEW_TIME_MS, prior }
    return display
  }

  private action(bundle: VerifiedBundle, prior: PluginInstallation | undefined): PluginPreview['action'] {
    if (!prior) {
      // A repository transfer cannot bypass publisher checks by presenting an existing plugin as new.
      if (this.store.list().some(({ active }) => active.source.repositoryId === bundle.source.repositoryId &&
          active.source.pluginId === bundle.source.pluginId)) {
        throw new Error('Plugin ID or publisher conflicts with an existing installation')
      }
      return 'install'
    }
    if (!samePluginSource(bundle.source, prior.active.source)) throw new Error('Plugin ID or publisher conflicts with an existing installation')
    if (bundle.manifest.version === prior.active.manifest.version) {
      if (bundle.digest !== prior.active.digest) throw new Error('The published bytes changed at the installed version')
      return 'installed'
    }
    if (!gt(bundle.manifest.version, prior.active.manifest.version)) throw new Error('An update must use a newer plugin version')
    return 'update'
  }

  async inspect(context: object, url: unknown, updateId?: string, current = () => true, useCli = false): Promise<PluginPreview> {
    const review = this.beginReview(context, current)
    const signal = AbortSignal.any([review.controller.signal, AbortSignal.timeout(REQUEST_TIME_MS)])
    try {
      await this.ready()
      signal.throwIfAborted()
      const release = await this.github.inspect(url, signal, useCli ? 'private' : 'public')
      const archive = await this.github.download(release, signal)
      const { manifest, details, preview } = await readPluginArchive(archive, release.tag)
      signal.throwIfAborted()
      if (!review.current()) throw new Error('The plugin settings window changed')
      const bundle: VerifiedBundle = {
        source: { repositoryId: release.repositoryId, ownerId: release.ownerId, pluginId: manifest.id },
        publisher: release.publisher, repository: release.repository, url: release.url,
        manifest, tag: release.tag, digest: release.digest,
        ...(details && { details }), privateRelease: !!release.account,
      }
      const key = pluginKey(bundle.source)
      if (updateId !== undefined && updateId !== key) {
        if (!updateId.endsWith(':' + manifest.id)) throw new Error('Choose a release for the plugin being updated')
        throw new Error('Plugin ID or publisher conflicts with an existing installation')
      }
      const prior = this.snapshot(key, updateId === undefined ? this.get(key) : this.require(key))
      return { ...this.issueReview(review, bundle, prior, this.action(bundle, prior.row), { gitHub: release, archive }), preview }
    } catch (error) {
      if (this.reviews.get(context) === review) this.cancel(context)
      throw error
    }
  }

  async reviewInstalled(context: object, id: string, current: () => boolean): Promise<PluginPreview> {
    const review = this.beginReview(context, current)
    try {
      await this.ready()
      const row = this.require(id)
      if (!row.active.manifest.grants) throw new Error('This plugin does not request additional access')
      const prior = this.snapshot(id, row)
      await verifyStored(this.store, row.active)
      review.controller.signal.throwIfAborted()
      this.checkCurrent(current)
      this.verifySnapshot(id, prior)
      return this.issueReview(review, row.active, prior, 'review')
    } catch (error) {
      if (this.reviews.get(context) === review) this.cancel(context)
      throw error
    }
  }

  confirm(context: object, token: string, current: () => boolean, mode?: PluginTrustMode): Promise<InstalledPlugin[]> {
    const review = this.reviews.get(context)
    const preview = review?.preview
    if (!review || !preview || preview.display.token !== token || preview.expires <= Date.now() || preview.display.action === 'installed') {
      return Promise.reject(new Error('Review the release again before confirming'))
    }
    // Claim the token synchronously before queuing. Cancel still aborts the recheck.
    delete review.preview
    const signal = AbortSignal.any([review.controller.signal, AbortSignal.timeout(REQUEST_TIME_MS)])
    return this.exclusive(async () => {
      const { bundle, download, prior } = preview
      const { action } = preview.display
      const id = pluginKey(bundle.source)
      const requiresApproval = !!bundle.manifest.grants && (action === 'install' || action === 'review')
      const approvesUpdate = mode !== undefined && action === 'update' && !!bundle.manifest.grants
        && needsUpdateApproval(preview.display.trust)
      const approves = requiresApproval || approvesUpdate
      if (approves ? mode !== 'local' && mode !== 'signed' : mode !== undefined) {
        throw new Error(approves ? 'Choose a plugin approval method' : 'Unexpected plugin approval method')
      }
      const verifyReview = () => {
        signal.throwIfAborted()
        if (!current() || !review.current() || preview.expires <= Date.now()) throw new Error('The plugin review expired')
        this.verifySnapshot(id, prior)
        if (action === 'update' && !isDeepStrictEqual(preview.display.trust, this.displayTrust(bundle, prior.row))) {
          throw new Error('Plugin approval changed. Review the release again')
        }
      }
      verifyReview()
      const seal = mode === 'local' ? await this.trust.sealApproval(bundle) : undefined
      verifyReview()
      let next: PluginInstallation
      if (download) {
        if (this.action(bundle, prior.row) !== action) throw new Error('The installation changed. Review the release again')
        await this.verifyRelease(download.gitHub, signal)
        verifyReview()
        this.store.stage(bundle.digest, download.archive)
        next = withRelease(prior.row, bundle)
      } else {
        await verifyStored(this.store, bundle)
        next = this.require(id)
      }
      if (mode === 'signed') {
        this.trust.verifySignedApproval(bundle)
        next = { ...next, approval: { kind: 'signed' } }
      } else if (seal !== undefined) {
        next = { ...next, approval: { kind: 'local', seal } }
      }
      // Review evidence, including the released archive and the host's bundled policy, lives only in this process.
      verifyReview()
      this.save(next, prior.row)
      if (mode === 'local') await this.trust.restoreApproval(this.store.db, next)
      return this.afterChange(bundle.source)
    }).finally(() => {
      if (this.reviews.get(context) === review) this.cancel(context)
    })
  }

  private async verifyRelease(expected: GitHubRelease, signal: AbortSignal): Promise<void> {
    const release = await this.github.inspect(expected.url, signal, expected.account)
    if (release.releaseId !== expected.releaseId || release.repositoryId !== expected.repositoryId || release.ownerId !== expected.ownerId ||
        release.tag !== expected.tag || release.assetId !== expected.assetId ||
        release.digest !== expected.digest || release.size !== expected.size ||
        release.publisher !== expected.publisher || release.repository !== expected.repository) {
      throw new Error('The GitHub release changed. Review the release again')
    }
  }

  private checkCurrent(current: () => boolean): void {
    if (!current()) throw new Error('The plugin settings window changed')
  }

  private save(next: PluginInstallation, prior?: PluginInstallation): void {
    const { approval } = this.store.save(next)
    if (prior?.approval?.kind === 'local' &&
        (approval?.kind !== 'local' || approval.seal !== prior.approval.seal)) {
      this.trust.forgetApproval(this.store.db, prior)
    }
  }

  async revokeTrust(id: string, current: () => boolean): Promise<InstalledPlugin[]> {
    // Revocation can commit while a confirmation or Keychain restore is awaiting I/O.
    await this.ready()
    const row = this.require(id)
    this.checkCurrent(current)
    if (!row.active.manifest.grants && !row.approval) throw new Error('This plugin does not request additional access')
    this.save({ ...row, approval: { kind: 'revoked' } }, row)
    return this.afterChange(row.active.source, false)
  }

  retryTrust(id: string, current: () => boolean): Promise<InstalledPlugin[]> {
    return this.exclusive(async () => {
      const row = this.require(id)
      const prior = this.snapshot(id, row)
      this.checkCurrent(current)
      if (row.approval?.kind !== 'local') throw new Error('There is no saved local approval to retry')
      await verifyStored(this.store, row.active)
      this.checkCurrent(current)
      this.verifySnapshot(id, prior)
      await this.restore(row, current)
      return this.afterChange(row.active.source, false)
    })
  }

  setEnabled(id: string, enabled: boolean, current: () => boolean) {
    return this.exclusive(async () => {
      const row = this.require(id)
      const prior = this.snapshot(id, row)
      if (enabled) await verifyStored(this.store, row.active)
      this.checkCurrent(current)
      this.verifySnapshot(id, prior)
      this.store.save({ ...row, enabled, working: enabled || row.working })
      return this.afterChange(row.active.source, false)
    })
  }

  rollback(id: string, current: () => boolean) {
    return this.exclusive(async () => {
      const row = this.require(id)
      if (!row.previous || !samePluginSource(row.active.source, row.previous.source)) throw new Error('No verified rollback is available')
      const prior = this.snapshot(id, row)
      await verifyStored(this.store, row.previous)
      this.checkCurrent(current)
      this.verifySnapshot(id, prior)
      // One rollback target. An incompatible or dormant candidate does not become a working fallback.
      const next = rollbackRelease(row, row.previous)
      this.save(next, row)
      // After commit the decision belongs to the installation, independent of the requesting window.
      if (row.approval?.kind === 'required') await this.restore(next, () => true)
      return this.afterChange(row.active.source)
    })
  }

  remove(id: string, current: () => boolean, retain?: boolean) {
    return this.exclusive(async () => {
      const row = this.require(id)
      this.checkCurrent(current)
      if (retain === undefined && this.store.hasSavedConnectorData(row.active.source)) {
        throw new Error('Choose whether to keep or erase saved connector data. Reopen Plugins and try again.')
      }
      this.store.remove(id, retain)
      this.trust.forgetApproval(this.store.db, row)
      return this.afterChange(row.active.source)
    })
  }

  async preview(id: string, version: string) {
    await this.ready()
    const row = this.require(id)
    if (row.active.manifest.version !== version || !row.active.details?.preview ||
        hasOutdatedPluginGrants(row.active.manifest.grants)) return
    const { preview } = await verifyStored(this.store, row.active)
    if (this.get(id)?.active.digest === row.active.digest) return preview
  }

  async view(id: string) {
    await this.ready()
    const row = this.require(id)
    if (!row.enabled) throw new Error('Plugin is disabled')
    const prior = this.snapshot(id, row)
    const view = await verifyStored(this.store, row.active)
    this.verifySnapshot(id, prior)
    if (view.projects) {
      const { status } = this.trust.approvalStatus(this.store.db, row)
      if (status !== 'local' && status !== 'signed') throw new Error('Review plugin access in Plugins before opening this plugin')
    }
    return view
  }

  private displays(keys?: readonly string[]): InstalledPlugin[] {
    return listInstallations(this.store, row => this.trust.approvalStatus(this.store.db, row), keys)
  }

  private afterChange(source: PluginSource, archivesChanged = true): InstalledPlugin[] {
    try {
      this.changed(source)
    } catch (error) {
      console.warn('[plugins] could not notify views of the installation change', error)
    }
    try {
      if (archivesChanged) this.store.collect()
    } catch (error) {
      console.warn('[plugins] could not collect retired archives', error)
    }
    return this.displays([pluginKey(source)])
  }
}
