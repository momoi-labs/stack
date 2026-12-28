# @momoi-labs/stack

## 0.3.0

### Minor Changes

- 1a76a92: Close persistent Chromium contexts when their last page closes, focus or reopen browser windows on `open` and `browser attach`, add `stack rex attach <id>` (with `stack rex <id>` and `stack attach rex|browser|terminal <id>`), allow `stack smoke <id>` from any directory, report the conflicting checkout path on `up`, warn on `down` when a mapped cleanup task is skipped because the checkout was removed, and add `-C` / `--cwd <dir>` for `up` and `tasks`.
- c17e9d7: Add `stack up <id>` for headless instances without a browser, and `--target <name>` to run smoke and cleanup tasks on a remote host over SSH, optionally with a Stack-managed reverse tunnel (`tunnel-port`) that exposes the instance URL on the host.

## 0.2.0

### Minor Changes

- d70df0c: Add `stack list` (`stack ps`), `stack open <id>` (and cross-directory `browser`/`terminal attach`, automatically upgrading headless browsers to visible), and `stack logs [-f|--bootstrap|--commands|--rex] [--log-format pretty|json] <id>` working from any directory; emit Momoi Labs structured logs (`pretty` by default, `json` supported); organize local Rex windows under `stack-apps` with an interactive Vite-style control deck and opt-in `up` integration via `--rex`, `STACK_REX`, or `~/.config/stack/config.toml`.

## 0.1.0

- Start a disposable project, sign in and open a browser or terminal.
- Run the project's smoke check and remove the instance with `stack down`.
