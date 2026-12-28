---
"@momoi-labs/stack": minor
---

Close persistent Chromium contexts when their last page closes, focus or reopen browser windows on `open` and `browser attach`, add `stack rex attach <id>` (with `stack rex <id>` and `stack attach rex|browser|terminal <id>`), allow `stack smoke <id>` from any directory, report the conflicting checkout path on `up`, warn on `down` when a mapped cleanup task is skipped because the checkout was removed, and add `-C` / `--cwd <dir>` for `up` and `tasks`.
