# Stack

Run `stack browser up demo` in a project to start a disposable instance,
sign in, and open Chromium. Run `stack down demo` to stop it and erase
its state.

## Install

Use `mise use npm:@momoi-labs/stack@<version>` with the version you want.
For 0.1.0, install the matching Chromium build with Playwright.

```sh
mise use npm:@momoi-labs/stack@0.1.0
npx playwright-core@1.66.0 install chromium
```

Stack needs Linux, Node.js 22.16 or later, a systemd user session and the
runners your project uses. Chromium uses `PLAYWRIGHT_BROWSERS_PATH`, which
defaults to `~/.cache/ms-playwright`. Terminal sessions need Ghostty and Bash.
Rex log windows (`--rex`) require a local `rex` CLI and server (optional).

## Agent skill

Install the [Stack skill](skills/stack/SKILL.md) to help an agent run and
debug instances or add Project contract v1 tasks to a repository.

```sh
npx skills add momoi-labs/stack
```

## Run a project

Review the project's tasks before you run them. Run `tasks` and `up` from
the project checkout, or pass `-C <dir>` / `--cwd <dir>` to target another
directory. Once an instance exists, `list` (`ps`), `open`, `browser attach`,
`terminal attach`, `rex [attach]` (`attach rex`), `logs`, `smoke` and `down`
all work from any directory. IDs start with a lowercase letter or digit and
can contain lowercase letters, digits and hyphens, up to 50 characters.

```sh
stack tasks
stack browser up demo
stack open demo
stack terminal attach demo
stack rex attach demo
stack list
stack logs -f demo
stack smoke demo
stack down demo
```

- `browser up` and `terminal up` start the instance or reuse a ready one
  from the same project directory. If the ID already belongs to another
  checkout, Stack refuses to reuse or replace it and prints that path.
  Each opens only the requested window. Closing a window closes the browser
  unit and leaves the server running. Set `STACK_HEADLESS=1` to run the
  browser without a visible window.
  Pass `--rex` (or set `STACK_REX=1` or `rex = true` in
  `~/.config/stack/config.toml`) to also open the local `stack-apps` Rex
  window during setup; pass `--no-rex` to skip it for a single run.
- `open <id>` and `browser attach <id>` (alias `attach browser <id>`) reopen
  or focus the signed-in browser window on a ready instance from any
  directory. If the browser was started with `STACK_HEADLESS=1` or its window
  is no longer present, running `open` or `browser attach` without
  `STACK_HEADLESS=1` restarts it visibly. `terminal attach <id>` (alias
  `attach terminal <id>`) opens or focuses the CLI terminal from any
  directory when `cli` was mapped at setup.
- `rex [attach] <id>` (alias `attach rex <id>`) opens or focuses the instance's
  three-pane Rex window (`commands`, `bootstrap`, `app`) in `stack-apps` from
  any directory (same panel as `stack logs --rex <id>`; accepts `-n` and
  `--log-format`).
- `list` (alias `ps`) lists stack instances from any directory with ID,
  status (`running`, `starting`, `failed`, `stopped`), active or failed units,
  live URL and project checkout path. Pass `--json` for machine-readable output.
- `logs [-f|--rex] <id>` prints, follows, or opens logs for an instance from
  any directory. Output follows the Momoi Labs structured log format
  (`--log-format pretty` by default, or `--log-format json` /
  `STACK_LOG_FORMAT=json` for flat NDJSON). By default it reads
  `$STACK_DIR/server.log` (and any project `*.log` file in `$STACK_DIR`),
  falling back to `journalctl --user -u stack-<id>-server.service`. Use
  `-f`/`--follow` to follow new lines, `-n`/`--lines <count>` to limit
  trailing lines, `--bootstrap` for setup/seed/ready lifecycle logs
  (`$STACK_DIR/bootstrap.log`), `--commands` for the attach/open/stop command
  reference (or interactive `o`/`t`/`s`/`d` control panel when combined
  with `-f` in a TTY), `--rex` to open a window named `<id>` in the local
  `stack-apps` Rex session split into interactive `commands` (top-left),
  `bootstrap` (bottom-left) and `app` (right), `--browser` or `--terminal` for
  window unit logs,
  `--role <role>` for a task log (`build`, `login`, `cli`, `smoke`, `down`,
  `serve`), or `--journal` to read the systemd unit journal directly.
- `smoke` works from any directory, checking the saved session and running
  the project's headless check in the recorded checkout.
  It scans the units' journal and process arguments for saved session secrets.
  It skips cookie and localStorage values shorter than 16 characters.
- `down` works from any directory using the recorded instance metadata in
  `$STACK_DIR/.stack`. It stops the windows and server, removes labeled Docker
  resources, runs the optional cleanup task in the recorded checkout, deletes
  the private directory, and finally closes the instance's window in the
  `stack-apps` Rex session (ending `stack-apps` when its last window closes).
  If the original checkout was already removed, `down` still stops units,
  removes labeled Docker resources, closes the Rex window and deletes the
  private directory (skipping a mapped `down` task with a warning).
  It retries Docker cleanup for up to 10 seconds while labeled resources
  remain.

Only one setup can run per ID. If setup stopped halfway or the server
died, run `up` again to discard the old instance and start over.

## User configuration

Optional user preferences live in `$STACK_CONFIG` (if set to an absolute path),
`$XDG_CONFIG_HOME/stack/config.toml`, or `~/.config/stack/config.toml`.
Defaults are conservative: Rex integration is off unless you opt in.

```toml
rex = true
log-format = "pretty"
```

- `rex`: open the local `stack-apps` Rex window automatically during `up`
  (skipped when `STACK_HEADLESS=1` unless `--rex` or `STACK_REX=1` is set;
  falls back cleanly if local Rex is unavailable). Precedence:
  `--rex` / `--no-rex` > `STACK_REX` > `config.toml` > `false`.
- `log-format`: default log format for `stack logs` (`"pretty"` or `"json"`).
  Precedence: `--log-format` > `STACK_LOG_FORMAT` > `config.toml` > `"pretty"`.

## Run without a browser

Desktop and other non-browser projects use `stack up <id>`. It runs `build`,
`serve` and the mapped `cli` task, but no window. It runs `login` only if
you map it explicitly, so it needs neither Playwright nor Chromium. `smoke`
checks the saved browser session only when `login` created one.
`stack tasks` still reports `Missing login` for a project without one. A
headless project can ignore it. `browser up` and `browser attach` refuse an
instance started with `stack up` without a saved browser session. Run
`stack down <id>` first.

```sh
stack up demo --yes
stack smoke demo
stack down demo
```

## Test on a remote host

Add a target to `.stack.toml` and pass `--target <name>` to `up`,
`browser up` or `terminal up`. Stack never picks a target without the flag
and has no defaults for its fields. The instance keeps the target until
`stack down`. See [ADR 0002](docs/adr/0002-headless-instances-and-test-targets.md).

```toml
[targets.windows]
kind = "ssh"
host = "tester@windows-vm"
tunnel-port = 18080
smoke = "just:windows-smoke"
down = "just:windows-cleanup"
artifacts = "out/windows"

[targets.mac]
kind = "ssh"
host = "mac-mini"
smoke = "just:mac-smoke"
```

- `kind = "ssh"` is the only target kind. `host` is required and goes to
  `ssh` as given. It cannot start with `-` or contain whitespace or
  control characters. Configure keys, users, ports and host aliases in your SSH
  config. Setup fails unless `ssh -o BatchMode=yes -o ConnectTimeout=10
  -o ClearAllForwardings=yes -o ControlMaster=no -o ControlPath=none
  -o ControlPersist=no -o ForwardAgent=no -o ForwardX11=no -- <host> exit`
  succeeds. These options keep your SSH config from opening forwards or
  leaving a control master running during the check.
- `tunnel-port` is optional. With it, `up` forwards the instance URL to
  `127.0.0.1:<tunnel-port>` on the host after `serve` writes the URL. Stack
  runs `ssh -f -N -o BatchMode=yes -o ConnectTimeout=10
  -o ExitOnForwardFailure=yes -o ControlMaster=no -o ControlPath=none
  -o ControlPersist=no -o ForwardAgent=no -o ForwardX11=no
  -o ServerAliveInterval=15 -o ServerAliveCountMax=3
  -R 127.0.0.1:<tunnel-port>:<local host>:<local port> -- <host>` as the
  `stack-<id>-tunnel` user unit and waits until the forward is up. The
  tunnel never shares a connection with an SSH `ControlMaster`, so stopping
  the unit closes the forward. It stops about 45 seconds after the host
  stops answering. Setup fails and
  tears down the instance if the port is taken on the host, the connection
  fails, or your SSH config adds `LocalForward`, `RemoteForward` or
  `DynamicForward` for the host, because the tunnel would open them too.
  Stack checks this with `ssh -G` and the tunnel's own flags, so `Match`
  blocks such as `Match sessiontype none` count, and it also fails if the
  config drops Stack's forward, for example with `ClearAllForwardings yes`.
  `stack smoke` and `stack up` on a running instance fail if the tunnel has
  stopped, and `stack down` stops it.
- Stack asks the host for its loopback address, but the host's `sshd`
  decides where the forward listens. Keep `GatewayPorts` at `no` (the
  default) or `clientspecified` on the host. With `GatewayPorts yes`, `sshd`
  listens on every interface and exposes the instance to the host's
  network. Stack does not check this setting, because reading the
  effective value may need privileges on the host.
- `stack smoke` runs the project's `smoke` task first, then the target's.
  `stack down` runs the project's `down` task first, then the target's.
  Target tasks run locally and reach the host themselves, for example with
  `ssh`. Only target tasks see `STACK_TARGET`, `STACK_ARTIFACTS`,
  `STACK_TARGET_HOST` and, with `tunnel-port`, `STACK_TARGET_URL`, the
  instance URL as seen from the host. Without `tunnel-port`, the URL is only
  on local loopback.
- Copy screenshots and reports into `STACK_ARTIFACTS`. Without `artifacts`,
  that is `$STACK_DIR/artifacts/<name>`, which `down` deletes. A configured
  path is relative to the project root and is kept.
- Failed target cleanup keeps `target-down.log` and the marker. Retry
  `stack down <id>`.

## Choose tasks

`stack tasks` lists local just recipes, mise tasks and literal targets from
the main Makefile. It skips includes and pattern rules without running Make.
If mise reports an untrusted file, review it before running `mise trust`.
Stack looks for `serve`, `login` and `smoke` by name. A missing required task
or ambiguous name stops setup and prints the tasks found for each runner.
`stack up` needs no `login`, but `stack tasks` checks every required role
and still reports `Missing login`.

Stack runs `build`, `cli` and `down` only if you map them explicitly at setup.
Even with `--yes`, Stack skips unmapped optional tasks. Check that your
`down` task removes only the disposable instance before you map it.

Map any role with `--<role> runner:task`. Flags override the project's
`.stack.toml`. Both take precedence over an exact name match.

```sh
stack browser up demo --serve mise:preview --login just:sign-in --down mise:cleanup
```

To reuse those choices, put them in `.stack.toml` at the project root.

```toml
serve = "mise:preview"
login = "just:sign-in"
smoke = "make:check-session"
down = "mise:cleanup"
```

When Stack finds `serve` by name, it asks `run <runner>:<task> as serve? [y/N]`
and offers to save the mapping. Without a TTY, pass an explicit mapping or
use `--yes` after checking that the task starts a disposable server.

By default, the server has 15 seconds to write `$STACK_DIR/url`. Set
`url-timeout = 60` in `.stack.toml` to allow a minute. Override it for one
run with `--url-timeout <seconds>`. Use a positive number. If the server
misses the deadline, Stack stops the unit and lists the available tasks.

## Project contract v1

Every task receives these environment variables.

| Variable | Value |
| --- | --- |
| `STACK_ID` | Instance ID |
| `STACK_DIR` | Private directory at `$XDG_RUNTIME_DIR/stack/<id>`, mode 700 |
| `STACK_HOME` | `$STACK_DIR/home`, the terminal's home directory |
| `STACK_LOGIN_HELPER` | Absolute path to the packaged Node.js helper |

Keep files small. The runtime directory usually lives in memory. Pass
secrets on stdin or store them in mode 600 files under `STACK_DIR`. Keep
them out of arguments, environment variables, output and shell history.

If a foreground task fails, Stack prints the role, runner and task, exit
code or signal, and log path. It saves stdout and stderr in
`$STACK_DIR/<role>.log` with mode 600. The log can contain secrets.
After a failed setup, Stack stops the server and keeps the setup log
until you run `stack down <id>` or start a new instance with the same ID.

Stack captures stdout and stderr of the `server`, `browser` and `terminal`
systemd units into mode 600 files at `$STACK_DIR/server.log`,
`$STACK_DIR/browser.log` and `$STACK_DIR/terminal.log`, and records setup,
startup/seed and lifecycle events in flat Momoi Labs NDJSON in mode 600
`$STACK_DIR/bootstrap.log`, keeping output out of `journalctl` and deleting it
on `stack down <id>`. Server output written before `$STACK_DIR/url` is
published (such as migrations and seed steps) is automatically mirrored into
`$STACK_DIR/bootstrap.log`. Projects whose `serve` task spawns detached
processes or redirects its own server output should append to
`$STACK_DIR/server.log` with mode 600 (and may also append structured NDJSON
events to `$STACK_DIR/bootstrap.log`). `stack logs` recognizes flat Momoi Labs
NDJSON (`timestamp`, `level`, `target`, `message`, `service.name`, OTel fields),
rendering it in compact `pretty` mode by default or passing/wrapping it as
NDJSON with `--log-format json`. For compatibility with existing projects,
`stack logs <id>` also discovers other regular `*.log` files directly under
`$STACK_DIR`, and falls back to `journalctl --user -u stack-<id>-server.service`
when no server log file exists. Service and bootstrap logs can contain secrets,
just like `<role>.log`.

If the `down` task fails, Stack keeps only the logs, the `.stack` marker and
`rex.json` (when present) in `STACK_DIR`. It deletes `STACK_HOME`, `url` and
`cli.env`, so the `down` task must not depend on them. Run `stack down <id>`
to retry. If it keeps failing, fix the task and retry, or delete the directory
shown in the error to free the ID.

1. `build` runs in the foreground before the server starts. Use it for
   work that might exceed the server deadline.
2. `serve` chooses free ports and binds only to loopback. Use separate
   processes, data and volumes for each ID. Once the app accepts requests,
   write its HTTP or HTTPS URL to a temporary file and rename it to
   `$STACK_DIR/url`. Stop the instance on SIGTERM.
3. `login` signs in headlessly through the real UI. Create a disposable
   user through the app or generate a fresh password for a seeded account.
   Save the session with the helper below.
4. `cli` writes mode 600 CLI config under `STACK_HOME` and literal
   `KEY=VALUE` lines to `$STACK_DIR/cli.env`. Include a JSON argument array
   such as `STACK_CLI_FIRST=["example","list"]`. Ghostty runs that command
   before opening a shell. Stack marks setup ready after login and CLI setup.
5. `smoke` restores the saved session headlessly. Exit nonzero if the app
   or the session fails.
6. `down` removes project resources left after a crash. It must tolerate
   repeated calls.

Stack manages `stack-<id>-server`, `stack-<id>-browser`,
`stack-<id>-terminal` and `stack-<id>-tunnel` as systemd user units. Label every Docker container,
named volume and network with `stack.id=$STACK_ID`. Avoid bind mounts into
`STACK_DIR`. After a reboot, `stack down <id>` can still remove resources
by exact label value, even if the runtime directory is gone.

## Browser session

Load the helper with `const { open, save, read } = require(process.env.STACK_LOGIN_HELPER)`.
Call `const { page, context } = await open({ url })`. Sign in on that page,
then call `await save(page)` on the page the user should see. In `smoke`,
call `await open(read())` to restore the session. Close each context in a
`finally` block.

The helper writes `$STACK_DIR/browser.json` atomically with mode 600.
Version 1 has four fields.

| Field | Value |
| --- | --- |
| `version` | `1` |
| `url` | Page to open after sign-in |
| `state` | Playwright `context.storageState({ credentials: true })` |
| `caFile` | Optional absolute path to a CA certificate inside `STACK_DIR` |

Use a loopback IP or a hostname with letters, digits, dots and hyphens.
For both headless login and the visible browser, Chromium maps names like
`console.demo.test` to `127.0.0.1` without a DNS record. Chromium restores
the saved state in a profile for that instance.

For a private CA, install `certutil` and
pass `caFile` to both `open({ url, caFile })` and `save(page, { caFile })`.
Only the instance's Chromium profile trusts that CA.

## Contribute

Run `npx changeset` for user-facing changes. See the
[release guide](docs/releases.md) for exceptions, the version PR and
how to retry a release.
