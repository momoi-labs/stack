---
status: accepted
date: 2026-12-15
supersedes: []
superseded_by: null
tags: [cli, distribution]
---

# Ship Stack as a Node.js package on npm

We chose TypeScript on Node.js over Rust because the login helper uses
Playwright's Node.js API and we distribute the CLI through npm. We use the
`@momoi-labs` scope for the package `@momoi-labs/stack` and keep `stack` as
the binary name for now.

> **Append-only:** never edit an accepted ADR. To change a decision, write a
> new ADR and link it to the old one via `supersedes` / `superseded_by`.
