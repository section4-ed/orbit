# Publishing the Orbit mirror

Use the [change lifecycle](../AGENTS.md#lifecycle-of-a-change) for ordinary work. Run the commands
from the main checkout. The public mirror contains snapshots. Never push local `main` or its history.

## What ship publishes

`ship` locks local `main` from the final branch checks through publication. Concurrent commands wait
and recheck the branch under the lock. The lock ends when the holding process exits. Never delete
`.git/orbit-main-mutex`. The `--internal` flag adds a `Release-note: none` paragraph to both the local
merge and public commit. The [release workflow](releases.md) excludes those notes.

Each merge creates one public commit on `origin/main` with the merge's tree and the ship summary.
The author defaults to Chad's GitHub noreply address. `ORBIT_PUBLIC_AUTHOR` overrides it.

## Recover a failed publication

The next ship publishes every missing merge as a separate commit with its own summary.
To retry a failed push by hand, run

```sh
node scripts/worktree.mjs publish [--internal] "<summary>"
```

The fallback summary applies only to a commit on `main` outside a ship merge. The local ref
`refs/orbit/published` records the last published commit on local `main`. Never push or delete it.
Without that ref the script warns and looks for the public tree on the first-parent line of `main`.
A revert can make that lookup ambiguous. If no tree matches, the script reports that it publishes
the current tree as one commit with the fallback summary.

## Prepare the protected mirror

Use one matching fetch and push URL for a protected mirror. Before publishing to the official mirror,
install Gitleaks and provision `orbit-public.json` in the common Git
directory from the maintainer's private copy. Forks can opt in with their own file. Its `patterns` are case-insensitive
regular expressions for private names, paths and ticket identifiers. Its `reviewed` list contains Git blob IDs of
manually checked binary assets and JSONL recordings, and `fixtureIds` lists approved synthetic UUIDs. Review new captures and replace
real identifiers before adding entries. Never copy the policy into a commit. Ship checks the candidate tree before
merging, and publication checks every outgoing tree and message before pushing, including retries.

## Install or update the local guard

For a private mirror checkout with an existing public `origin/main`, install the local Git guard from the trusted
primary checkout:

```sh
node scripts/install-public-pre-push.mjs
```

The installer copies the hook and scanner into the common Git hooks directory so linked worktrees use the same
copies. It refuses a symlinked hooks directory, an existing pre-push hook, an Orbit hook bundle, or a configured
`core.hooksPath`. To update the hook, inspect and remove the installed `hooks/pre-push` and
`hooks/orbit-public-pre-push` entries in the common Git directory, then rerun the installer. Keep Node and Gitleaks
on the pushing process's `PATH` and the private policy in the common Git directory.

The guard accepts the publication command's single raw commit ID update to the existing `origin/main`, with one
matching fetch and push URL and a linear fast-forward from the remote's advertised tip. The remote tip must be
available locally and its history must be separate from local `main`. The guard checks each outgoing snapshot and
its commit metadata. It rejects branch sources, other destinations, ref creation and deletion, tags, merges, mixed
updates, and history rewrites. When the advertised tip is missing locally, fetch `origin` before retrying.

Git gives the hook pending ref updates. A fast-forward requested with `--force` looks the same as an ordinary
fast-forward. Install only after bootstrapping the public branch. The guard is local to this clone and can be
bypassed by `git push --no-verify` or a hook-path override. Existing public history and the coverage of the private
policy and Gitleaks rules still require maintainer review.
