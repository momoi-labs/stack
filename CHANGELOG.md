# @momoi-labs/stack

## 0.2.0

### Minor Changes

- d70df0c: Add `stack list` (`stack ps`), `stack open <id>` (and cross-directory `browser`/`terminal attach`, automatically upgrading headless browsers to visible), and `stack logs [-f|--bootstrap|--commands|--rex] [--log-format pretty|json] <id>` working from any directory; emit Momoi Labs structured logs (`pretty` by default, `json` supported); organize local Rex windows under `stack-apps` with an interactive Vite-style control deck and opt-in `up` integration via `--rex`, `STACK_REX`, or `~/.config/stack/config.toml`.

## 0.1.0

- Start a disposable project, sign in and open a browser or terminal.
- Run the project's smoke check and remove the instance with `stack down`.
