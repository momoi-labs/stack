# Release Stack

## Add a changeset

Run `npm ci`, then `npx changeset`. Choose a patch for a fix, a minor
version for an addition or a major version for a breaking change. Describe
the change for CLI users. Include the new `.changeset/*.md` in your PR.

CI checks for a new changeset when you change `src/`, a path listed in
`files` or runtime settings such as `bin`, `engines` or dependencies.
If the change needs no release, run `npx changeset --empty` and include
that file instead. Docs, tests, CI and tooling alone need no changeset.

## Set up publishing once

1. In the [npm package settings](https://www.npmjs.com/package/@momoi-labs/stack/access),
   add GitHub Actions as a [trusted publisher](https://docs.npmjs.com/trusted-publishers/).
   Set the organization to `momoi-labs`, repository to `stack` and workflow
   filename to `release.yml`. Leave the environment blank. Under Allowed
   actions, enable direct publishing with `npm publish`.
2. In [GitHub Actions settings](https://github.com/momoi-labs/stack/settings/actions),
   enable "Allow GitHub Actions to create and approve pull requests".
   Check that organization policies allow the actions in the workflows and
   the requested write permissions for contents, pull requests, Actions and
   OIDC tokens.
3. Check branch and tag rules. Actions needs to update
   `changeset-release/main` and create `v*` tags. Keep rebase-and-merge on
   `main` and check which PR checks are required.

## Review the version PR

On pushes to `main`, Changesets collects pending releases in
`chore: release stack`. Review the changelog, package version and lockfile.
The bot runs `npm run version:packages` to update all three. Its PR needs
no new changeset.

The bot dispatches CI on `changeset-release/main`. GitHub can hold
[workflows triggered by the bot](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)
for approval. If "Validate PR title and commits" is required, a writer
must approve the pending workflows on the PR. Dispatching CI alone does
not run that check. If the check is missing, reopen the PR as a maintainer.

Rebase and merge when ready. After CI passes on each push to `main`,
Release compares the package version before and after the whole push.
If Git cannot read the previous tip, Release uses the new tip's parent.
If the version changed, it publishes the tested commit unless npm already
has that version. Any remaining changesets go into the next version PR.

npm checks the calling workflow, so `release.yml` calls CI and publishes
directly with OIDC on a GitHub-hosted runner. It uses Node 24 and checks
for npm 11.5.1 or later. No npm secret is needed.

Release waits up to a minute for npm to report the commit in `gitHead`.
It tags that commit as `vX.Y.Z` and uses the changelog entry for the
GitHub Release. Both steps run in one job because a tag pushed with
`GITHUB_TOKEN` does not start a push workflow.

## Retry a release

Re-run the failed Release job in the original run to keep the same commit.
It skips completed steps. If a tag points elsewhere, inspect the tag and
npm's `gitHead` before retrying.

A new manual run on `main` with backfill off checks the current tip against
npm. It publishes an unpublished version from that tip only when no
changesets are pending, so the changelog lists every published change.
It can finish tagging and releasing a published version only if npm's
`gitHead` matches the tip.

Release runs do not cancel each other. If two runs handle the same
version, npm or GitHub rejects the second publish, tag or release, and
that run fails. Re-run it to confirm every step is done.

If npm's `latest` is already newer, for example after a late re-run,
Release publishes the older version with the `previous` dist-tag and
does not mark its GitHub Release as latest.

## Backfill 0.1.0

In Actions, select Release, then Run workflow on `main`. Select the
backfill checkbox. Release checks the original npm commit `4e55c48` and
tarball checksum before creating the missing tag and GitHub Release.
It never publishes to npm or marks this release as latest.
