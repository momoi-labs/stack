---
"@momoi-labs/stack": minor
---

Add `stack list` (`stack ps`), `stack open <id>` (and cross-directory `browser`/`terminal attach`, automatically upgrading headless browsers to visible), and `stack logs [-f|--bootstrap|--commands|--rex] [--log-format pretty|json] <id>` working from any directory; emit Momoi Labs structured logs (`pretty` by default, `json` supported); organize local Rex windows under `stack-apps` with an interactive Vite-style control deck and opt-in `up` integration via `--rex`, `STACK_REX`, or `~/.config/stack/config.toml`.
