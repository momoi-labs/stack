# Engineering principles

Use these principles when several implementations meet the requirements.
If two principles conflict, follow the earlier one. Keep specs in GitHub
Issues and domain terms in `GLOSSARY.md`.

## 1. Smallest viable change

Choose the smallest change that solves the problem. Keep unrelated work
in separate pull requests. Preserve existing behavior and formatting
unless the task requires a change. Defer speculative work.

## 2. Commit history tells a story

Use `my-commit` for every commit. Write a short conventional subject.
Explain the problem, the decision and its trade-offs in the body so
a reader can follow the history without reconstructing it from diffs.

## 3. Interfaces are a compatibility contract

Treat published APIs, file formats, schemas and command lines as contracts.

- Release a new major version when removing, renaming, retyping or
  changing the meaning of an existing interface.
- Release additions in a minor version. Readers must tolerate unknown fields.
- Ship a migration from the previous major version. If migration is
  impractical, support reading the previous version directly.
- New readers must support older data. Older readers need no knowledge
  of newer formats.

## 4. No silent defaults

Make costs and side effects visible before users opt in. Choose a
conservative default and document how alternatives affect performance,
storage and behavior.

## 5. Decisions are append-only

Record decisions in `docs/adr/` when the code alone cannot explain why
the team chose an approach. Keep accepted records intact. To change a
decision, write a new ADR and link the records with `supersedes` and
`superseded_by`.
