# Releasing Orbit

Orbit ships as a signed, notarized Mac app (`com.jinkxed.orbit`, config in `electron-builder.yml`) that updates
itself from `section4-ed/orbit`'s own GitHub Releases (`publish` in `electron-builder.yml`).

## iPhone

The iPhone app and widget live under `native/ios/`. Keep experimental hosts and test fixtures under
`tests/main/mobile/`. Check both targets with `tests/scripts/mobileStage.test.ts`.
The iPhone companion releases separately through App Store Connect. Use the maintainer’s iOS release workflow
and the [iPhone archive guide](../tests/main/mobile/README.md#stage-for-an-archive) when preparing an iOS release.
The automatic release tick below ships the Mac app only.

## Mac versions and release notes

Use `pnpm release [patch|minor|major]` for a manual release. The default is patch. Minor and major bumps
require Chad's direction. The command checks that the trees of `origin/main` and local `main` match, then
starts `.github/workflows/release.yml` on the repository named by the origin URL. Forks release to themselves.

1. When a runner becomes available, it checks out the current tip of the remote main branch. The workflow
   increments the highest `vX.Y.Z` tag by the requested bump, or uses the version in `package.json` for a first release.
2. It stamps the build, signs, notarizes and verifies both the signature and notarization. It publishes the
   DMG, ZIP, blockmap and `latest-mac.yml` on GitHub, creating the tag on the commit it built. Only the tag
   records the version. No release commit is needed.
3. The repository and runner logs are public. Hosted runners are free here. Keep secrets out of build output.

### Release history

GitHub and Orbit use `scripts/changeNotes.mjs` to collect public ship summaries since the previous published
release. Exclude docs-only and `--internal` ships. The fallback is “Behind-the-scenes fixes and improvements.”
To inspect an earlier release, run `git fetch --tags origin` followed by `node scripts/release-notes.mjs <tag>`.

Before packaging, `scripts/release-history.mjs <version> <commit>` writes `out/release-notes.json` for the
bell and Settings > Release notes. It dates earlier releases by UTC publication day and the current one by
build day. For older summaries published before validation, use the public commit SHA in
`scripts/release-note-rewrites.json` to replace a summary or omit it with `null`. Never change a published commit.

## Failed and dry runs

The queue holds one running and one pending release. Failed, cancelled, replaced or unscheduled runs that
publish nothing consume no version and leave no tag. Skip orphan tags from the old tag-first workflow.
See the workflow header for details.

- The next tick handles a missed patch. A patch run exits before building an already released head.
- Rerun an authorized minor or major release manually if it published nothing.
- Without signing secrets, a real release fails before building. Use `dry_run` to build an unsigned DMG
  and ZIP of `main` or the branch or tag in `ref`. Dry runs have a separate queue.

## Automatic patch releases

Publication to `origin/main` triggers `.github/workflows/release-tick.yml`. The Release workflow's last job
also starts a tick, which waits for that release to finish. The tick handles patches without asking Chad.
Check eligibility from any checkout with `node scripts/release-version.mjs due`. It prints the eligible head
without starting a release. All of the following must hold.

- No release is running or queued.
- The remote main head is unreleased, with a change outside Markdown and `docs/` since the last release.
- Fewer than three runs of this head have failed in a build step.

Merges during a release go out together in the next one. If GitHub ends a run after about 15 minutes
without a macOS runner, the next tick retries it. Cancelling a run manually starts no tick. The next push
can restart releases. Do not rely on the ten-minute schedule, which has never fired here.

If a change remains unreleased half an hour after ship, inspect the tick and Release runs with
`gh run list -R section4-ed/orbit`. After three build failures on one head, ship a fix to advance `main`
or run `pnpm release`.

## Signing and renewal

- The Developer ID certificate lives only in the workflow's secrets: no keychain holds a signing identity, and local
  builds (`pnpm package:local`) are ad hoc. `node scripts/release-secrets.mjs` turns Apple's certificate, the private
  key in `~/.orbit-signing` (owner-only) and the App Store Connect API key into those secrets on origin's repo (or
  `--repo owner/name`), then deletes the key.
  Renewal starts from a new key and CSR, uploaded to Apple for a new certificate:

  ```sh
  openssl genrsa -out ~/.orbit-signing/developer-id.key 2048
  openssl req -new -key ~/.orbit-signing/developer-id.key -out ~/.orbit-signing/developer-id.csr -subj "/emailAddress=<apple id>/CN=Chad Upton/C=US"
  ```
- A release build must sign (`forceCodeSigning`), and needs macOS 26 (the speech helper's floor).
