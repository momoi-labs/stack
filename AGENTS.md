## Agent skills

### Issue tracker

Track issues and specs in GitHub Issues. See `docs/agents/issue-tracker.md`.

### Domain docs

This repository has one domain context. See `docs/agents/domain.md`.

### Commit convention

Create commits with `my-commit` (conventional commits). The
`conventional-commits` workflow validates PR titles and commit messages.
Use rebase-and-merge.

### Releases

Include a new `.changeset/*.md` from `npx changeset` for user-facing
changes. Use `npx changeset --empty` when CI expects a changeset but
no release is needed. Leave version bumps to the `chore: release stack`
PR. Rebase and merge it to publish after CI passes on `main`. Remaining
changesets go into the next version PR.

Re-run the original Release job to retry the same commit. A new manual run
can publish from the current tip of `main`. See [release setup and recovery](docs/releases.md)
for GitHub permissions and the npm trusted publisher (`momoi-labs/stack`,
`release.yml`, no environment).
