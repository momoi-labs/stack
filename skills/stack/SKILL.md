---
name: stack
description: Use when the user says "start a stack" or "create and start a stack for this project". Also use to list running stacks, inspect or follow logs, reopen a browser, check, debug, or tear down a stack with @momoi-labs/stack or to add .stack.toml and Project contract v1 tasks.
---

# Run a project with Stack

## Start or reuse an instance

1. Run `stack tasks` from the checkout root (or pass `-C <dir>` / `--cwd <dir>`).
   Compare the discovered tasks and role mappings with `.stack.toml` and
   read the task definitions. If a role is missing or ambiguous, choose a
   listed task with `--<role> runner:task` or fix the mapping in `.stack.toml`.
2. Choose an ID such as `review-42` matching `^[a-z0-9][a-z0-9-]{0,49}$`.
   `up` binds the ID to the checkout directory (or `-C <dir>`); existing-instance
   commands (`open`, `attach`, `rex`, `smoke`, `logs`, `down`) work from any
   directory using that ID.
3. Check that `serve` starts a disposable server. An explicit mapping skips
   confirmation. If Stack found `serve` by name, use `--yes` only after
   this check.
4. Run `stack browser up <id>` or `stack terminal up <id>`. For CI or agent
   runs without a visible window, use `STACK_HEADLESS=1 stack browser up <id>`.
   Both terminal commands require a `cli` mapping at setup.
   For desktop or other non-browser projects, run `stack up <id>`. It needs
   no `login` task, Playwright or Chromium. Ignore `Missing login` from
   `stack tasks` for these projects. `browser up` and `browser attach` refuse
   such an instance without a saved browser session. To open a browser later,
   run `stack down <id>` and then `stack browser up <id>`. To test on a VM or remote host,
   add `--target <name>` for a `[targets.<name>]` entry in `.stack.toml`.
5. Read the live URL from `stack list` (or `stack ps`, `--json`) or
   `$XDG_RUNTIME_DIR/stack/<id>/url`.
6. To reopen or focus a window on a ready instance from any directory (for
   example if the user closed the browser or if it was started with
   `STACK_HEADLESS=1`), run:
   - `stack open <id>` or `stack browser attach <id>` to focus or reopen a
     visible signed-in browser (automatically replaces a headless or
     windowless browser unit)
   - `stack terminal attach <id>` to reopen or focus the project CLI terminal
   - `stack rex attach <id>` (or `stack attach rex <id>` / `stack rex <id>`)
     to open or focus the three-pane Rex commands and logs panel
   - If the server is no longer running, rerun `stack browser up <id>` from the checkout (or with `-C <dir>`).
7. Run `stack smoke <id>` from any directory to check the app and saved
   session. `stack list`, `stack open <id>`, `stack browser attach <id>`,
   `stack terminal attach <id>`, `stack rex attach <id>`,
   `stack logs [-f|--rex] <id>`, `stack smoke <id>` and `stack down <id>` all
   work from any directory. When handing off a live instance to the user,
   share the URL, how to inspect logs or attach Rex (`stack rex attach <id>`)
   and the command to reopen the browser (`stack open <id>` or
   `stack browser attach <id>`).
8. When finished, run `stack down <id>` from any directory to stop the
   server, close the instance's window in `stack-apps` (ending `stack-apps`
   when its last window closes) and erase the instance. Closing a window
   leaves the server running.

## Test on a VM or remote host

Targets reach a VM or another machine over SSH. Never invent a host or a
tunnel port. Ask the user or read them from their SSH config. Do not probe
the host with `ssh` yourself. `stack up --target <name>` checks it without
forwards or shared connections.

```toml
[targets.windows]
kind = "ssh"
host = "tester@windows-vm"
tunnel-port = 18080
smoke = "just:windows-smoke"
artifacts = "out/windows"
```

With `tunnel-port`, Stack forwards the instance URL to
`127.0.0.1:<tunnel-port>` on the host through the `stack-<id>-tunnel` user
unit and stops it on `down`. Pick a port that is free on the host. The
host's `sshd` must keep `GatewayPorts` at `no` (the default) or
`clientspecified`. With `GatewayPorts yes`, the forward listens on every
interface of the host. Stack cannot check this, so ask the user when you are
unsure. Setup refuses hosts whose SSH config adds `LocalForward`,
`RemoteForward` or `DynamicForward`. Target `smoke` and `down` tasks run
locally after the project's task. Only they see `STACK_TARGET`,
`STACK_ARTIFACTS`, `STACK_TARGET_HOST` and, with a tunnel,
`STACK_TARGET_URL`. Copy screenshots and reports into `STACK_ARTIFACTS`.
Inspect `target-smoke.log` and `target-down.log` in `STACK_DIR` on failure.
If `smoke` or `up` reports a stopped tunnel, run `stack down <id>` and set
it up again.

## Inspect logs and diagnose failures

Inspect failures before restarting or tearing down. Both can erase logs.
Never print secrets from logs, the journal, `browser.json` or `cli.env` in
chat or command output. Filter locally and report only redacted findings.

- For app/server logs, run `stack logs <id>` or `stack logs -f <id>` (add
  `-n <count>` to limit lines, `--log-format pretty|json` or
  `STACK_LOG_FORMAT=json` for flat NDJSON, or `--journal` to read systemd
  journal lines directly). `pretty` is the default and formats Momoi Labs
  structured JSON logs as compact single lines. Stack captures server
  stdout/stderr in mode 600 `$XDG_RUNTIME_DIR/stack/<id>/server.log` (out of
  `journalctl`) and also discovers project `*.log` files in `$STACK_DIR`.
- For bootstrap and setup lifecycle logs (`build`, server start/seed output,
  ready URL, `login`, `cli`, `smoke` and window events), run
  `stack logs --bootstrap <id>` or `stack logs --bootstrap -f <id>`
  (stored as flat NDJSON in mode 600 `$XDG_RUNTIME_DIR/stack/<id>/bootstrap.log`).
- For a split view in the local `stack-apps` Rex session (one window per
  instance labeled `<id>`, split into an interactive `commands` deck on
  top-left with `o` open browser / `t` terminal / `s` smoke / `d` stop,
  `bootstrap` on bottom-left, and `app` logs on the right), run
  `stack rex attach <id>` (or `stack attach rex <id>`, `stack rex <id>`, or
  `stack logs --rex <id>`; add `-n <count>` or `--log-format json` if
  desired). Users can also opt in on `up` with `--rex`, `STACK_REX=1`, or
  `rex = true` in `~/.config/stack/config.toml` (or `$STACK_CONFIG`; off by
  default, skipped under `STACK_HEADLESS=1`, and overridable with `--no-rex`).
  Use `stack logs --commands <id>` for a non-interactive command reference.
  `stack down <id>` closes that instance's window (and removes `stack-apps`
  when the last window closes).
- For window unit logs, run `stack logs --browser <id>` or
  `stack logs --terminal <id>`.
- For a failed foreground task, run `stack logs --role <role> <id>` or
  inspect the mode 600 file at `$XDG_RUNTIME_DIR/stack/<id>/<role>.log`.
- If the URL timed out, check that the server publishes `$STACK_DIR/url`
  once ready.
- If setup stopped halfway or the server died, rerun `up` with the same
  ID to discard the incomplete instance and start fresh.
- If cleanup failed, fix the task and retry `stack down <id>`.

## Adopt Project contract v1

Run `stack tasks` to find local just recipes, mise tasks and literal Make
targets. Add any missing tasks. Create `.stack.toml` at the checkout root
using the project's task names. This example uses just recipes.

```toml
serve = "just:preview"
login = "just:sign-in"
smoke = "just:check-session"
```

Map `build`, `cli` and `down` explicitly only when needed. If startup needs
more than 15 seconds, set a positive timeout such as `url-timeout = 60`.

Isolate processes and data by `STACK_ID`. Label every Docker container,
volume and network with `stack.id=$STACK_ID`. Avoid bind mounts into
`STACK_DIR`. Keep disposable credentials in mode 600 files under `STACK_DIR`.
Keep secrets out of arguments, environment variables, output and logs.

1. **build** runs before the server starts. Move slow build steps here.
2. **serve** binds only to loopback on free ports. Use the same hostname
   throughout login and smoke so cookies work. Switching from `localhost`
   to `127.0.0.1` changes the origin. Once the app accepts requests, write
   the HTTP or HTTPS URL to a temporary file in `STACK_DIR` and rename it
   atomically to `$STACK_DIR/url`. Stop the instance on SIGTERM. Stack
   captures `serve` stdout and stderr into mode 600 `$STACK_DIR/server.log`
   (out of `journalctl`) and mirrors startup output written before
   `$STACK_DIR/url` appears into `$STACK_DIR/bootstrap.log`. If `serve`
   redirects its own logs, append to `$STACK_DIR/server.log` with mode 600.
   Emitting flat Momoi Labs NDJSON (`timestamp`, `level`, `target`, `message`,
   `service.name`) renders cleanly in both `pretty` and `json` modes.
3. **login** loads the Node.js helper with
   `const { open, save, read } = require(process.env.STACK_LOGIN_HELPER)`.
   Read the URL from `$STACK_DIR/url`. Call
   `const { page, context } = await open({ url })`, sign in through the
   real UI with a disposable account and call `await save(page)` on the
   landing page. Close the context in a `finally` block.
4. **cli** writes mode 600 config under `STACK_HOME`, the terminal's home.
   Write literal `KEY=VALUE` lines to `$STACK_DIR/cli.env`. Include a JSON
   argument array such as `STACK_CLI_FIRST=["example","list"]`.
5. **smoke** uses the same helper to restore the session with
   `await open(read())`. Check a signed-in page headlessly and exit nonzero
   if the app or session fails. Close the context in a `finally` block.
6. **down** removes only this instance's remaining resources. Make it safe
   to repeat after a crash or failed cleanup, even when `STACK_HOME`, `url`
   and `cli.env` are gone.

Run `stack tasks` again to verify the mappings. Test a fresh ID with
`stack browser up <id>`, `stack smoke <id>` and `stack down <id>`.
