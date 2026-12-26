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

## Agent skill

Install the [Stack skill](skills/stack/SKILL.md) to help an agent run and
debug instances or add Project contract v1 tasks to a repository.

```sh
npx skills add momoi-labs/stack
```

## Run a project

Review the project's tasks before you run them. Use the same checkout and
ID for each command. IDs start with a lowercase letter or digit and can
contain lowercase letters, digits and hyphens, up to 50 characters.

```sh
stack tasks
stack browser up demo
stack terminal attach demo
stack smoke demo
stack down demo
```

- `browser up` and `terminal up` start the instance or reuse a ready one.
  Each opens only the requested window. Closing a window leaves the server
  running. Set `STACK_HEADLESS=1` to run the browser without a visible window.
- `browser attach` and `terminal attach` open or reuse a window on a ready
  instance. Both terminal commands require a `cli` mapping at setup.
- `smoke` checks the saved session and runs the project's headless check.
  It scans the units' journal and process arguments for saved session secrets.
  It skips cookie and localStorage values shorter than 16 characters.
- `down` stops the windows and server, removes labeled Docker resources,
  runs the optional cleanup task and deletes the private directory.
  It retries Docker cleanup for up to 10 seconds while labeled resources remain.

Only one setup can run per ID. If setup stopped halfway or the server
died, run `up` again to discard the old instance and start over.

## Choose tasks

`stack tasks` lists local just recipes, mise tasks and literal targets from
the main Makefile. It skips includes and pattern rules without running Make.
If mise reports an untrusted file, review it before running `mise trust`.
Stack looks for `serve`, `login` and `smoke` by name. A missing required task
or ambiguous name stops setup and prints the tasks found for each runner.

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

If the `down` task fails, Stack keeps only the logs and the `.stack`
marker in `STACK_DIR`. It deletes `STACK_HOME`, `url` and `cli.env`, so the
`down` task must not depend on them. Run `stack down <id>` to retry. If it
keeps failing, fix the task and retry, or delete the directory shown in the
error to free the ID.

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

Stack manages `stack-<id>-server`, `stack-<id>-browser` and
`stack-<id>-terminal` as systemd user units. Label every Docker container,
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
