---
name: stack
description: Use when the user says "start a stack" or "create and start a stack for this project". Also use to check, debug, or tear down a stack with @momoi-labs/stack or to add .stack.toml and Project contract v1 tasks.
---

# Run a project with Stack

## Start or reuse an instance

1. Run `stack tasks` from the checkout root. Compare the discovered tasks
   and role mappings with `.stack.toml` and read the task definitions.
   If a role is missing or ambiguous, choose a listed task with
   `--<role> runner:task` or fix the mapping in `.stack.toml`.
2. Choose an ID such as `review-42` matching `^[a-z0-9][a-z0-9-]{0,49}$`.
   Keep the same checkout and ID for every command.
3. Check that `serve` starts a disposable server. An explicit mapping skips
   confirmation. If Stack found `serve` by name, use `--yes` only after
   this check.
4. Run `stack browser up <id>` or `stack terminal up <id>`. For CI or agent
   runs without a visible window, use `STACK_HEADLESS=1 stack browser up <id>`.
   Both terminal commands require a `cli` mapping at setup.
5. Read the live URL from `$XDG_RUNTIME_DIR/stack/<id>/url`. To open or
   reuse a window on a ready instance, run `stack browser attach <id>` or
   `stack terminal attach <id>`.
6. Run `stack smoke <id>` to check the app and saved session. When finished,
   run `stack down <id>` to stop the server and erase the instance. Closing
   a window leaves the server running.

## Diagnose a failure

Inspect failures before restarting or tearing down. Both can erase logs.
Never print secrets from logs, the journal, `browser.json` or `cli.env` in
chat or command output. Filter locally and report only redacted findings.

- For a failed foreground task, inspect the mode 600 file at
  `$XDG_RUNTIME_DIR/stack/<id>/<role>.log`.
- For the server, inspect `journalctl --user -u stack-<id>-server`.
  If the URL timed out, check that the server publishes it once ready.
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
   atomically to `$STACK_DIR/url`. Stop the instance on SIGTERM.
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
