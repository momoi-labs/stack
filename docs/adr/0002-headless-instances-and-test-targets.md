---
status: accepted
date: 2026-12-28
supersedes: []
superseded_by: null
tags: [cli, contract, targets]
---

# Add headless instances, SSH test targets and a managed reverse tunnel to Project contract v1

Desktop projects need the disposable server from Project contract v1. They
also need to run their tests locally, in a Windows VM and on a Mac, without
a browser session. The VMs we test on today are reached over SSH, so SSH is
the one transport Stack supports. We extend contract v1 additively in a
minor release. Every existing command, flag, task role and `.stack.toml`
field keeps its meaning, and instance markers written by 0.1 still load.

## Decision

- `stack up <id>` starts an instance without a window. It runs `build`,
  `serve`, and `cli` when mapped. It runs `login` only when it is mapped
  explicitly, so `up` never needs Playwright or Chromium. The marker records
  `mode = "headless"`. `stack smoke` reads `browser.json` and scans for
  session secrets only when the instance has one. Markers without `mode`
  keep the browser behavior. `browser up` and `browser attach` refuse a
  running headless instance without `browser.json` and tell the user to run
  `stack down <id>` and then `stack browser up <id>`. `stack tasks` keeps
  its 0.1 behavior and still reports a missing `login`, which headless
  projects can ignore.
- `--target <name>` on `up`, `browser up` or `terminal up` selects
  `[targets.<name>]` from `.stack.toml`. Stack never selects a target
  without this flag. An instance has at most one target, and the target
  is fixed at setup. `smoke` and `down` read it from the marker and reject
  `--target`.
- Target fields: `kind` (required, only `"ssh"`), `host` (required, passed
  to `ssh` after `--`, without a leading `-`, whitespace or control
  characters), `tunnel-port` (optional, 1 to 65535), `smoke` and
  `down` (optional `runner:task`), and `artifacts` (optional path,
  relative to the project root). Stack has no defaults for any of them.
  SSH users, keys, ports and options belong in the user's SSH config.
  Readers ignore unknown fields.
- With `tunnel-port`, setup starts a reverse tunnel after `serve` writes
  `$STACK_DIR/url` and the host check passes. The user unit
  `stack-<id>-tunnel.service` runs `ssh -f -N -o BatchMode=yes
  -o ConnectTimeout=10 -o ExitOnForwardFailure=yes -o ControlMaster=no
  -o ControlPath=none -o ControlPersist=no -o ForwardAgent=no
  -o ForwardX11=no -o ServerAliveInterval=15 -o ServerAliveCountMax=3
  -R 127.0.0.1:<tunnel-port>:<local>:<port> -- <host>` with
  `Type=forking`. `ssh -f` forks only after the forward is established,
  so `systemd-run` returns only once the tunnel works, and it fails when
  the port is taken or the connection fails. The control options keep the
  forward inside the unit instead of handing it to a shared
  `ControlMaster`. The keepalive options stop the unit within about 45
  seconds after the host stops answering, so `smoke` reports the dead
  tunnel instead of hanging. A `.test`-style hostname forwards to `127.0.0.1`, as
  the browser maps it. The marker records the target and the tunnel URL,
  so `smoke` and `down` never depend on `$STACK_DIR/url`.
- Target tasks run locally after the instance's own task, for both `smoke`
  and `down`. Only target tasks get `STACK_TARGET`, `STACK_ARTIFACTS`,
  `STACK_TARGET_HOST`, and with a tunnel `STACK_TARGET_URL`: the instance
  URL with host `127.0.0.1` and port `tunnel-port`. Stack sets them in the
  task's environment and removes inherited values from every other task.
  Every unit Stack starts sets `UnsetEnvironment` for the four variables,
  so the server, windows and tunnel never inherit them.
  `STACK_ARTIFACTS` is the configured `artifacts` directory, which
  survives `down`. Without it, Stack uses `$STACK_DIR/artifacts/<name>`,
  which `down` deletes. Logs go to `target-smoke.log` and
  `target-down.log`.

## Safety invariants

- Setup checks the host with `ssh -o BatchMode=yes -o ConnectTimeout=10
  -o ClearAllForwardings=yes -o ControlMaster=no -o ControlPath=none
  -o ControlPersist=no -o ForwardAgent=no -o ForwardX11=no -- <host> exit`
  before it records the target. These options keep the user's SSH config,
  including `Match` blocks, `RemoteForward` and `ControlPersist`, from
  opening a forward or leaving a control master running outside Stack's
  units. `down` and failed setups run the `down` task of a
  recorded target only.
- The tunnel requests the host's loopback, `127.0.0.1:<tunnel-port>`, and
  Stack never forwards to a non-loopback local address, because
  `$STACK_DIR/url` must be local. The host's `sshd` decides the bind
  address, so the host must keep `GatewayPorts no` (the default) or
  `clientspecified`. With `GatewayPorts yes`, `sshd` listens on every
  interface. Stack documents this requirement and does not check it.
- Before the tunnel starts, setup runs `ssh -G` with the tunnel's full
  argv in a transient unit with the tunnel's environment, so `Match` blocks
  such as `Match sessiontype none` evaluate as they will for the tunnel.
  It requires exactly one `remoteforward`, equal to Stack's own, and no
  `localforward` or `dynamicforward`. It refuses a config that adds
  forwards and one that drops Stack's forward, for example with
  `ClearAllForwardings yes`. The check covers these three forwarding
  options only. It does not inspect `Tunnel` or `PermitLocalCommand`.
- A failed tunnel start fails setup, which stops every unit and deletes
  the instance. `stack smoke` and `up` on a running instance refuse to
  continue when the tunnel unit has stopped, even without a target `smoke`
  task. `stack down` stops the tunnel with the other units even when the
  marker is gone, and `up` refuses an ID whose tunnel unit still exists.
- If `.stack` is missing but `$STACK_DIR` exists, `stack down` stops the
  units, removes labeled Docker resources, keeps the directory and fails
  with a message that names it.
- If target cleanup fails, Stack keeps the marker and the log so
  `stack down <id>` can retry with the same environment. This matches the
  `down` task.
- Secret hygiene follows contract v1. Stack passes no credentials to
  targets. The tunnel argv holds only ports and the host, its output goes
  to `/dev/null`, and `stack smoke` scans its journal and argv with the
  other units. The tunnel unit gets `SSH_AUTH_SOCK`, a socket path, so
  agent keys work as they do for the host check. Tasks keep keys and
  passwords in mode 600 files and use `BatchMode`, never arguments,
  environment variables or logs.
- CI tests targets and the tunnel with a fake `ssh` on `PATH` under the real
  `systemd --user` and never contacts a host.

## Considered options

- **A new contract version.** Rejected: every change is additive, and
  principle 3 asks for a minor release.
- **A `libvirt` target that reverts a VM to a snapshot.** Deferred until we
  test on a real libvirt host. The Windows VM we use runs in a container
  without libvirt, and shipping an untested hypervisor driver that can
  discard VM state breaks principle 1.
- **SSH options and identity fields in `.stack.toml`.** Rejected for now:
  the SSH config already covers them without a second place to look.
- **Restarting a dropped tunnel.** Rejected: a silent restart hides flaky
  test runs. `smoke` reports the stopped tunnel instead.
- **`ClearAllForwardings=yes` on the tunnel.** Rejected: OpenSSH also
  clears the `-R` given on the command line (`ssh -G` shows no
  `remoteforward`), so the tunnel would forward nothing. The `ssh -G`
  check above covers forwardings from the SSH config instead.
- **Checking the listener on the host.** Rejected: listing sockets differs
  across Linux, macOS, Windows and the default Windows OpenSSH shell, and
  reading `sshd_config` can need root. A check that only works on some
  hosts would suggest a guarantee Stack cannot give.
- **Target tasks running `ssh -R` themselves.** Still possible, but each
  project would have to manage and clean up its own background process.
- **Stack-managed screenshots.** Deferred: they depend on the guest, and
  target tasks can copy them to `STACK_ARTIFACTS`.

> **Append-only:** never edit an accepted ADR. To change a decision, write a
> new ADR and link it to the old one via `supersedes` / `superseded_by`.
