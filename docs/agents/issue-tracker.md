# GitHub Issues

Track issues and specs in GitHub Issues. Use `gh repo view --json nameWithOwner`
to verify that the target is `momoi-labs/stack` before filing an issue.

- Create an issue with `gh issue create --title "..." --body "..."`.
- Read a ticket with `gh issue view <number> --json number,title,body,labels,comments`.
- List open issues with `gh issue list --state open`.
- Link a child with `gh issue edit <parent> --add-sub-issue <child>`.
- Record a dependency with `gh issue edit <child> --add-blocked-by <blocker>`.
- Check open blockers with `gh api repos/{owner}/{repo}/issues/<number> --jq .issue_dependencies_summary.blocked_by`.
- Comment with `gh issue comment <number> --body "..."`.
- Change labels with `gh issue edit <number> --add-label "..."` or `--remove-label "..."`.
- Explain the resolution before running `gh issue close <number>`.

**PRs as a request surface: no.** Track feature requests as issues.

## Wayfinder

Use one issue with the `wayfinder:map` label per map. Link tickets as
sub-issues and label each by type. Pick the first open, unassigned ticket
with no open blockers. Claim it with `gh issue edit <number> --add-assignee @me`.
After closing it, link the resolution in the map's decision history.
