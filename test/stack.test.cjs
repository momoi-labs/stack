const assert = require('node:assert/strict')
const { execFileSync, spawn, spawnSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } = require('node:fs')
const { basename, join } = require('node:path')
const { test } = require('node:test')

function project(t) {
  const cwd = mkdtempSync(join(__dirname, 'project-'))
  const id = 'stack-project-' + randomUUID()
  const dir = join(process.env.XDG_RUNTIME_DIR, 'stack', id)
  const env = { ...process.env, STACK_HEADLESS: '1', TMPDIR: cwd,
    STACK_CONFIG: cwd + '/user-config.toml',
    MISE_STATE_DIR: cwd + '/state', MISE_CONFIG_DIR: cwd + '/config',
    MISE_CACHE_DIR: cwd + '/cache', MISE_DATA_DIR: cwd + '/data' }
  delete env.MISE_TRUSTED_CONFIG_PATHS
  delete env.STACK_REX
  delete env.STACK_LOG_FORMAT
  const write = (file, text) => writeFileSync(join(cwd, file), text)
  const run = (...args) => spawnSync(process.execPath, [join(__dirname, '../dist/cli.js'), ...args], { cwd, env, encoding: 'utf8' })
  function ok(...args) {
    const result = run(...args)
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  function fails(...args) {
    const result = run(...args)
    assert.equal(result.status, 1, result.stdout)
    return result.stderr
  }
  function trust() {
    execFileSync('mise', ['trust'], { cwd, env, stdio: 'pipe' })
  }
  function active(name) {
    return spawnSync('systemctl', ['--user', 'is-active', '--quiet', 'stack-' + id + '-' + name]).status === 0
  }
  t.after(() => {
    if (existsSync(dir)) ok('down', id)
    rmSync(cwd, { recursive: true, force: true })
  })
  return { cwd, id, dir, env, write, run, ok, fails, trust, active }
}

test('prints usage on stdout for both help flags outside a project', t => {
  const p = project(t)
  for (const flag of ['--help', '-h']) {
    const help = p.ok(flag)
    assert.match(help, /^Usage: stack /)
    for (const role of ['serve', 'login', 'smoke', 'build', 'cli', 'down']) {
      assert(help.includes(`--${role} runner:task`))
    }
    assert.match(help, /open <id>/)
    assert.match(help, /rex \[attach\] <id>/)
    assert.match(help, /list \| ps\b/)
    assert.match(help, /logs \[-f\|--rex\] <id>/)
    assert.match(help, /-C, --cwd <dir>/)
    assert.match(help, /--yes\b/)
    assert.match(help, /--url-timeout <seconds>/)
    assert.match(help, /--target <name>/)
    assert.match(help, /^  up <id> /m)
    assert.match(help, /--json\b/)
    assert.match(help, /-f, --follow\b/)
    assert.match(help, /-n, --lines <count>/)
    assert.match(help, /--bootstrap\b/)
    assert.match(help, /--commands\b/)
    assert.match(help, /--log-format <pretty\|json>/)
    assert.match(help, /--rex\b/)
    assert.match(help, /--no-rex\b/)
    assert.match(help, /config\.toml/)
    assert.match(help, /--role <role>/)
    assert.match(help, /--journal\b/)
  }
})

test('lists local tasks, rejects untrusted mise and reports every runner on a missing role', t => {
  const p = project(t)
  p.write('justfile', 'login:\n    true\n')
  p.write('mise.toml', '[tasks.serve]\nrun = "true"\n')
  p.write('Makefile', 'lint: check\n\ttrue\ncheck:\n\ttrue\n')
  assert.match(p.fails('tasks'), /run mise trust/)
  p.trust()
  const error = p.fails('tasks')
  assert.match(error, /Missing smoke/)
  assert.match(error, /just: login/)
  assert.match(error, /mise: serve/)
  assert.match(error, /make: check, lint/)
  p.write('Makefile', '.PHONY: smoke\nsmoke:\n\ttrue\n')
  assert.match(p.ok('tasks'), /serve -> mise:serve\nlogin -> just:login\nsmoke -> make:smoke/)
})

test('discovers Make targets without evaluating shell expressions or rebuilding includes', t => {
  const p = project(t)
  p.write('Makefile', 'X := $(shell touch parsed)\ninclude gen.mk\n' +
    'gen.mk:\n\ttouch gen.mk remade\nserve login smoke:\n\ttrue\n')
  assert.match(p.ok('tasks'), /make: gen.mk, login, serve, smoke\n/)
  assert.match(p.fails('browser', 'attach', p.id), /Instance not ready/)
  assert(!existsSync(p.cwd + '/parsed'))
  assert(!existsSync(p.cwd + '/remade'))
})

test('rejects ambiguity and resolves explicit mappings, with flags first', t => {
  const p = project(t)
  p.write('justfile', 'serve:\n    true\nauth:\n    true\n')
  p.write('Makefile', 'serve login smoke start:\n\ttrue\n')
  assert.match(p.fails('tasks'), /Ambiguous serve: just:serve, make:serve/)
  p.write('.stack.toml', 'serve = "make:start"\nlogin = "just:auth"\n')
  assert.match(p.ok('tasks'), /serve -> make:start\nlogin -> just:auth/)
  assert.match(p.ok('tasks', '--serve', 'just:serve'), /serve -> just:serve/)
  assert.match(p.fails('tasks', '--serve', 'mise:missing'), /Missing serve/)
})

test('ignores optional task names without an explicit mapping, even with --yes', t => {
  const p = project(t)
  copyFileSync(join(__dirname, 'fixtures/app.cjs'), p.cwd + '/app.cjs')
  p.write('Makefile', 'serve login smoke:\n\tnode app.cjs $@\nbuild cli down:\n\ttouch unexpected\n')
  p.write('justfile', 'down:\n    touch unexpected\n')
  const tasks = p.ok('tasks')
  assert.match(tasks, /build, cli, down require explicit mappings/)
  assert.doesNotMatch(tasks, /^(build|cli|down) ->/m)
  assert.match(p.fails('terminal', 'up', p.id, '--yes'), /has no CLI.*map one with --cli runner:task/)
  p.ok('browser', 'up', p.id, '--yes')
  p.ok('down', p.id)
  assert(!existsSync(p.cwd + '/unexpected'))
})

test('refuses attach, unknown IDs, missing CLI and unconfirmed serve before setup', t => {
  const p = project(t)
  p.write('Makefile', 'serve login smoke:\n\ttouch called\n')
  assert.match(p.fails('browser', 'attach', p.id), /Instance not ready/)
  for (const action of ['up', 'attach']) {
    assert.match(p.fails('terminal', action, p.id).trim(), new RegExp(basename(p.cwd) + ' has no CLI$'))
  }
  assert.match(p.fails('browser', 'up', '../escape'), /instance ID/)
  assert.match(p.fails('browser', 'up', p.id), /without a TTY.*--yes/)
  assert(!existsSync(p.cwd + '/called'))
  assert(!existsSync(p.dir))
  assert(!p.active('server'))
})

test('a mapped server that never writes url times out and stops', t => {
  const p = project(t)
  p.write('Makefile', 'start:\n\ttouch called\n\tsleep 60\nlogin smoke:\n\ttrue\n')
  p.write('.stack.toml', 'url-timeout = 2\n')
  const started = Date.now()
  const error = p.fails('browser', 'up', p.id, '--serve', 'make:start', '--url-timeout', '1')
  assert(Date.now() - started >= 1000)
  assert.match(error, /did not write \$STACK_DIR\/url within 1 second\n/)
  assert.match(error, /make: login, smoke, start/)
  assert(existsSync(p.cwd + '/called'))
  assert(!p.active('server'))
  assert(!existsSync(p.dir))
})

test('uses the project URL timeout and rejects invalid values', t => {
  const p = project(t)
  p.write('Makefile', 'serve:\n\tsleep 60\nlogin smoke:\n\ttrue\n')
  p.write('.stack.toml', 'url-timeout = 0.5\n')
  assert.match(p.fails('browser', 'up', p.id, '--yes'), /within 0\.5 seconds/)
  assert.match(p.fails('tasks', '--url-timeout', '0'), /url-timeout must be a positive number/)
  p.write('.stack.toml', 'url-timeout = "slow"\n')
  assert.match(p.fails('tasks'), /url-timeout must be a positive number/)
})

test('reports a failed task while a background process still holds stderr', t => {
  const p = project(t)
  p.write('Makefile', 'serve login smoke:\n\ttrue\nbuild:\n\t(sleep 5 &); echo "build stopped" >&2; exit 1\n')
  const started = Date.now()
  const error = p.fails('browser', 'up', p.id, '--yes', '--build', 'make:build')
  assert(Date.now() - started < 3000)
  assert.equal(error, `stack: build (make:build) failed with exit code 2; output: ${p.dir}/build.log\n`)
  assert.match(readFileSync(p.dir + '/build.log', 'utf8'), /^build stopped$/m)
})

test('keeps failed login output private until down', t => {
  const p = project(t)
  copyFileSync(join(__dirname, 'fixtures/app.cjs'), p.cwd + '/app.cjs')
  p.write('Makefile', 'serve:\n\tnode app.cjs serve\nauth:\n\tnode login.cjs\nsmoke:\n\ttrue\n')
  p.write('login.cjs', `
    const { readFileSync, symlinkSync, writeFileSync } = require('node:fs')
    const { STACK_DIR } = process.env
    symlinkSync(process.cwd() + '/outside', STACK_DIR + '/login.log')
    writeFileSync(STACK_DIR + '/passphrase', 'four short test words')
    const passphrase = readFileSync(STACK_DIR + '/passphrase', 'utf8')
    console.log('attempt', passphrase)
    console.error('rejected', passphrase)
    process.exitCode = 1
  `)
  const result = p.run('browser', 'up', p.id, '--yes', '--login', 'make:auth')
  const log = p.dir + '/login.log'
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, `stack: login (make:auth) failed with exit code 2; output: ${log}\n`)
  assert(!existsSync(p.cwd + '/outside'))
  assert.equal(statSync(p.dir).mode & 0o777, 0o700)
  assert.equal(statSync(log).mode & 0o777, 0o600)
  const output = readFileSync(log, 'utf8')
  assert.match(output, /attempt four short test words/)
  assert.match(output, /rejected four short test words/)
  assert(!p.active('server'))
  p.ok('down', p.id)
  assert(!existsSync(p.dir))
})

test('failed down keeps the logs and marker for retry and reports the setup error first', t => {
  const p = project(t)
  copyFileSync(join(__dirname, 'fixtures/app.cjs'), p.cwd + '/app.cjs')
  p.write('Makefile', 'serve login smoke:\n\tnode app.cjs $@\n' +
    'cli:\n\tmkdir -p "$$STACK_DIR/chromium/profile"\n\texit 1\nbad:\n\texit 3\n')
  try {
    const error = p.fails('browser', 'up', p.id, '--yes', '--cli', 'make:cli', '--down', 'make:bad')
    assert.deepEqual(readdirSync(p.dir).sort(), ['.stack', 'cli.log', 'down.log'])
    assert(!p.active('server'))
    assert.equal(error, `stack: cli (make:cli) failed with exit code 2; output: ${p.dir}/cli.log\n` +
      `down (make:bad) failed with exit code 2; output: ${p.dir}/down.log\n`)
    const retry = p.fails('down', p.id)
    assert(retry.includes(`Fix the task or remove ${p.dir}`))
    assert.deepEqual(readdirSync(p.dir).sort(), ['.stack', 'down.log'])
  } finally {
    p.write('Makefile', 'bad:\n\ttouch retried\n')
  }
  p.ok('down', p.id)
  assert(existsSync(p.cwd + '/retried'))
  assert(!existsSync(p.dir))
})

test('headless browser signs in, reuses the instance, restores the session and cleans up', t => {
  const p = project(t)
  copyFileSync(join(__dirname, 'fixtures/app.cjs'), p.cwd + '/app.cjs')
  p.write('mise.toml', '[tasks.serve]\nrun = "node app.cjs serve"\n')
  p.trust()
  p.write('justfile', 'login:\n    node app.cjs login\n')
  p.write('Makefile', '.PHONY: build cli smoke down\nbuild cli smoke down:\n\tnode app.cjs $@\nfail:\n\tfalse\n')
  p.write('.stack.toml', 'build = "make:build"\ncli = "make:cli"\n')
  assert.match(p.ok('browser', 'up', p.id, '--yes', '--down', 'make:down'), /browser ready/)
  assert(p.active('server'))
  assert(p.active('browser'))
  assert(!p.active('terminal'))
  assert(existsSync(p.dir + '/ready'))
  assert.equal(statSync(p.dir).mode & 0o777, 0o700)
  assert.equal(statSync(p.dir + '/browser.json').mode & 0o777, 0o600)
  const saved = JSON.parse(readFileSync(p.dir + '/browser.json', 'utf8'))
  assert.equal(saved.version, 1)
  assert(saved.state.cookies.some(cookie => cookie.name === 'session'))
  assert.equal(readFileSync(p.cwd + '/visits', 'utf8'), 'account\naccount\n')
  assert.match(p.ok('browser', 'attach', p.id), /already running/)
  assert.match(p.ok('smoke', p.id), /journal secret matches: 0\nargv secret matches: 0\nsmoke passed/)
  assert.equal(readFileSync(p.cwd + '/visits', 'utf8'), 'account\naccount\naccount\n')
  assert(p.fails('smoke', p.id, '--smoke', 'make:fail').includes(
    `${p.dir}/smoke.log (read the log before "stack down ${p.id}" removes it)`
  ))
  p.ok('down', p.id)
  p.ok('down', p.id)
  assert(!p.active('server'))
  assert(!p.active('browser'))
  assert(!existsSync(p.dir))
  assert.equal(readFileSync(p.cwd + '/called', 'utf8'), 'build\nserve\nlogin\ncli\nsmoke\ndown\n')
})

test('rejects resolver wildcards and rule separators in browser hostnames', () => {
  const { hostFor } = require('../dist/helper')
  for (const host of ['*', 'a,b']) {
    assert.throws(() => hostFor('http://' + host + ':1/'), /Expected a local HTTP or HTTPS URL/)
  }
  assert.equal(hostFor('http://[::1]:1/'), '::1')
})

test('maps a .test hostname to loopback for login and the persistent browser', t => {
  const p = project(t)
  const host = 'console.' + p.id + '.test'
  copyFileSync(join(__dirname, 'fixtures/app.cjs'), p.cwd + '/app.cjs')
  p.write('Makefile', `serve:\n\tnode app.cjs serve ${host}\nlogin smoke:\n\tnode app.cjs $@\n`)
  p.ok('browser', 'up', p.id, '--yes')
  const saved = JSON.parse(readFileSync(p.dir + '/browser.json', 'utf8'))
  assert.equal(new URL(saved.url).hostname, host)
  assert.equal(readFileSync(p.cwd + '/visits', 'utf8'), 'account\naccount\n')
})

function fakeTool(p, name, script) {
  p.write(name, '#!/bin/sh\n' + script)
  chmodSync(join(p.cwd, name), 0o700)
  p.env.PATH = p.cwd + ':' + p.env.PATH
}

test('up runs a headless instance without login or Chromium and smoke skips the browser session', t => {
  const p = project(t)
  copyFileSync(join(__dirname, 'fixtures/app.cjs'), p.cwd + '/app.cjs')
  p.write('check.cjs', `fetch(require('node:fs').readFileSync(process.env.STACK_DIR + '/url', 'utf8'))
    .then(response => process.exit(response.status === 200 ? 0 : 1))`)
  p.write('Makefile', 'serve:\n\tnode app.cjs serve\nsmoke:\n\tnode check.cjs\n')
  p.env.PLAYWRIGHT_BROWSERS_PATH = p.cwd + '/no-browsers'
  assert.match(p.fails('browser', 'up', p.id, '--yes'), /Missing login/)
  assert.match(p.ok('up', p.id, '--yes'), new RegExp('^ready ' + p.id + '\\n$'))
  assert(p.active('server'))
  assert(!p.active('browser'))
  assert(!existsSync(p.dir + '/browser.json'))
  assert.match(p.ok('up', p.id), /already running/)
  for (const action of ['up', 'attach']) {
    assert.equal(p.fails('browser', action, p.id), `stack: Instance ${p.id} is headless (started with stack up) ` +
      `and has no browser session. Run stack down ${p.id}, then stack browser up ${p.id}\n`)
  }
  p.write('.stack.toml', 'serve = [\n')
  assert.match(p.fails('tasks'), /Invalid \.stack\.toml/)
  assert.equal(p.fails('browser', 'attach', p.id), `stack: Instance ${p.id} is headless (started with stack up) ` +
    `and has no browser session. Run stack down ${p.id}, then stack browser up ${p.id}\n`)
  rmSync(p.cwd + '/.stack.toml')
  assert(!p.active('browser'))
  assert.equal(p.ok('smoke', p.id), 'smoke passed\n')
  assert.match(p.fails('smoke', p.id, '--target', 'win'), /^stack: Usage/)
  p.ok('down', p.id)
  assert(!p.active('server'))
  assert(!existsSync(p.dir))
  assert(!existsSync(p.cwd + '/no-browsers'))
})

test('rejects target kinds other than ssh, a missing host and invalid tunnel ports', t => {
  const p = project(t)
  p.write('Makefile', 'serve login smoke:\n\ttrue\n')
  assert.match(p.fails('tasks', '--target', 'mac'), /Missing \[targets.mac\]/)
  p.write('.stack.toml', '[targets.win]\nkind = "libvirt"\nhost = "win"\n')
  assert.match(p.fails('tasks', '--target', 'win'), /targets.win.kind must be "ssh"/)
  p.write('.stack.toml', '[targets.win]\nkind = "ssh"\n')
  assert.match(p.fails('tasks', '--target', 'win'), /targets.win.host must be a non-empty string/)
  p.write('.stack.toml', '[targets.win]\nkind = "ssh"\nhost = "-oProxyCommand=x"\n')
  assert.match(p.fails('tasks', '--target', 'win'), /targets.win.host must be a non-empty string/)
  for (const port of ['0', '65536', '1.5', '"8080"']) {
    p.write('.stack.toml', `[targets.win]\nkind = "ssh"\nhost = "win"\ntunnel-port = ${port}\n`)
    assert.match(p.fails('tasks', '--target', 'win'), /targets.win.tunnel-port must be a port number from 1 to 65535/)
  }
  for (const host of ['user@win vm', 'win\\tvm', 'win\\nvm', 'win\\u007F']) {
    p.write('.stack.toml', `[targets.win]\nkind = "ssh"\nhost = "${host}"\n`)
    assert.match(p.fails('tasks', '--target', 'win'), /targets.win.host must not contain whitespace or control characters/)
  }
  p.write('.stack.toml', '[targets.win]\nkind = "ssh"\nhost = ""\n')
  assert.match(p.fails('tasks', '--target', 'win'), /targets.win.host must be a non-empty string/)
  p.write('.stack.toml', '[targets.win]\nkind = "ssh"\nhost = "win"\ntunnel-port = 18080\n')
  p.ok('tasks', '--target', 'win')
})

test('runs the tunnel without connection sharing, agent or X11 forwarding', () => {
  const { tunnelCommand } = require('../dist/targets')
  assert.deepEqual(tunnelCommand('user@win', 18080, 'http://127.0.0.1:4321'), ['ssh', '-f', '-N',
    '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ControlPersist=no',
    '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
    '-R', '127.0.0.1:18080:127.0.0.1:4321', '--', 'user@win'])
})

test('checks the host without forwardings, connection sharing, agent or X11 forwarding', () => {
  const { checkCommand } = require('../dist/targets')
  assert.deepEqual(checkCommand('user@win'), ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10',
    '-o', 'ClearAllForwardings=yes', '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ControlPersist=no',
    '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '--', 'user@win', 'exit'])
})

test('maps the instance URL to a loopback reverse forward on the target', () => {
  const { tunnelSpec } = require('../dist/targets')
  assert.deepEqual(tunnelSpec('http://127.0.0.1:4321', 18080), { forward: '127.0.0.1:18080:127.0.0.1:4321',
    config: '[127.0.0.1]:18080 [127.0.0.1]:4321', url: 'http://127.0.0.1:18080/' })
  assert.deepEqual(tunnelSpec('https://console.demo.test/app?x=1', 8443), { forward: '127.0.0.1:8443:127.0.0.1:443',
    config: '[127.0.0.1]:8443 [127.0.0.1]:443', url: 'https://127.0.0.1:8443/app?x=1' })
  assert.deepEqual(tunnelSpec('http://[::1]:5000', 80),
    { forward: '127.0.0.1:80:[::1]:5000', config: '[127.0.0.1]:80 [::1]:5000', url: 'http://127.0.0.1/' })
  assert.throws(() => tunnelSpec('http://10.0.0.5:80', 18080), /Expected a local HTTP or HTTPS URL/)
})

test('reads the SSH config with the exact tunnel flags, including -N for Match sessiontype none', () => {
  const { configCommand, tunnelCommand } = require('../dist/targets')
  const [ssh, ...args] = tunnelCommand('user@win', 18080, 'http://[::1]:4321')
  assert.deepEqual(configCommand('user@win', 18080, 'http://[::1]:4321'), [ssh, '-G', ...args])
  assert(args.includes('-N'))
  assert.deepEqual(args.slice(-4), ['-R', '127.0.0.1:18080:[::1]:4321', '--', 'user@win'])
})

test('accepts only the tunnel forward in the effective SSH config', () => {
  const { checkForwardings } = require('../dist/targets')
  const config = (...lines) => ['user tester', 'hostname win', 'clearallforwardings no', 'sessiontype none', ...lines,
    'forwardagent no', ''].join('\n')
  const v4 = '[127.0.0.1]:18080 [127.0.0.1]:4321'
  const v6 = '[127.0.0.1]:18080 [::1]:5000'
  checkForwardings('win', config('remoteforward ' + v4), v4)
  checkForwardings('win', config('remoteforward ' + v6), v6)
  assert.throws(() => checkForwardings('win', config().replace('clearallforwardings no', 'clearallforwardings yes'), v4),
    /Your SSH config drops the tunnel's RemoteForward for win, for example with ClearAllForwardings/)
  assert.throws(() => checkForwardings('win', config('localforward 5432 [127.0.0.1]:5432', 'remoteforward ' + v4), v4),
    /^Error: Your SSH config adds localforward for win\. Remove them/)
  assert.throws(() => checkForwardings('win', config('dynamicforward 1080', 'remoteforward ' + v4), v4),
    /adds dynamicforward for win/)
  assert.throws(() => checkForwardings('win', config('remoteforward ' + v4, 'remoteforward [127.0.0.1]:2222 [127.0.0.1]:22'), v4),
    /adds remoteforward for win/)
  assert.throws(() => checkForwardings('win', config('remoteforward ' + v6), v4), /adds remoteforward for win/)
  assert.throws(() => checkForwardings('win', config('remoteforward ' + v4, 'remoteforward ' + v4), v4), /adds remoteforward for win/)
  assert.throws(() => checkForwardings('win', config('localforward 1 [127.0.0.1]:1', 'dynamicforward 2'), v4),
    /adds localforward, dynamicforward for win/)
})

function fakeSsh(p) {
  const log = p.cwd + '/ssh.log'
  fakeTool(p, 'ssh', `[ -e "${log}.fail" ] && exit 255
echo "$*" >> "${log}"
case " $* " in
  *" -G "*)
    echo "user tester"
    [ -e "${log}.forward" ] && echo "localforward [127.0.0.1]:5432 [127.0.0.1]:5432"
    [ -e "${log}.clear" ] && exit 0
    while [ $# -gt 0 ]; do [ "$1" = -R ] && fwd=$2; shift; done
    rest=\${fwd#127.0.0.1:}
    addr=\${fwd%:*}
    addr=\${addr#127.0.0.1:*:}
    addr=\${addr#\\[}
    echo "remoteforward [127.0.0.1]:\${rest%%:*} [\${addr%]}]:\${fwd##*:}"
    ;;
  *" -f "*)
    [ -e "${log}.busy" ] && { echo "Error: remote port forwarding failed" >&2; exit 255; }
    sleep 600 </dev/null >/dev/null 2>&1 &
    ;;
esac
exit 0
`)
  return log
}

test('an SSH target checks the host, runs its smoke task against the instance and cleans up on down', t => {
  const p = project(t)
  copyFileSync(join(__dirname, 'fixtures/app.cjs'), p.cwd + '/app.cjs')
  const log = fakeSsh(p)
  p.write('Makefile', 'serve:\n\tnode app.cjs serve\nsmoke:\n\ttrue\n' +
    'mac-smoke:\n\tssh -- "$$STACK_TARGET_HOST" run-tests "$$(cat "$$STACK_DIR/url")" "$${STACK_TARGET_URL-none}"\n' +
    '\techo ok > "$$STACK_ARTIFACTS/result.txt"\n' +
    'mac-down:\n\tssh -- "$$STACK_TARGET_HOST" cleanup "$$STACK_ID"\n')
  p.write('.stack.toml', '[targets.mac]\nkind = "ssh"\nhost = "mac-mini"\nsmoke = "make:mac-smoke"\ndown = "make:mac-down"\n')
  p.env.STACK_TARGET_URL = 'http://stale.test/'
  writeFileSync(log + '.fail', '')
  assert.match(p.fails('up', p.id, '--yes', '--target', 'mac'), /Could not reach mac-mini over SSH/)
  assert(!existsSync(p.dir))
  assert(!existsSync(log))
  assert(!p.active('server'))
  rmSync(log + '.fail')
  assert.match(p.ok('up', p.id, '--yes', '--target', 'mac'), new RegExp('^ready ' + p.id + '\\n$'))
  assert(!p.active('tunnel'))
  assert.match(p.fails('up', p.id, '--target', 'other'), /before changing the target/)
  const url = readFileSync(p.dir + '/url', 'utf8')
  assert.equal(p.ok('smoke', p.id), 'smoke passed\n')
  assert.equal(readFileSync(p.dir + '/artifacts/mac/result.txt', 'utf8'), 'ok\n')
  p.ok('down', p.id)
  assert.equal(readFileSync(log, 'utf8'),
    `-o BatchMode=yes -o ConnectTimeout=10 -o ClearAllForwardings=yes -o ControlMaster=no -o ControlPath=none -o ControlPersist=no -o ForwardAgent=no -o ForwardX11=no -- mac-mini exit\n-- mac-mini run-tests ${url} none\n-- mac-mini cleanup ${p.id}\n`)
  assert(!existsSync(p.dir))
  p.ok('down', p.id)
})

test('an SSH target with tunnel-port forwards the instance to the host and stops the tunnel on down', t => {
  const p = project(t)
  copyFileSync(join(__dirname, 'fixtures/app.cjs'), p.cwd + '/app.cjs')
  const log = fakeSsh(p)
  p.write('Makefile', 'serve:\n\tnode app.cjs serve\nsmoke:\n\ttrue\n' +
    'win-smoke:\n\tprintf "%s" "$$STACK_TARGET_URL" > "$$STACK_ARTIFACTS/url.txt"\n' +
    'win-down:\n\tprintf "%s" "$$STACK_TARGET_URL" > "$$STACK_ARTIFACTS/down.txt"\n')
  p.write('.stack.toml', '[targets.win]\nkind = "ssh"\nhost = "user@win"\ntunnel-port = 18080\n' +
    'smoke = "make:win-smoke"\ndown = "make:win-down"\nartifacts = "out"\n')
  const output = p.ok('up', p.id, '--yes', '--target', 'win')
  assert.equal(output, `forwarding http://127.0.0.1:18080/ on user@win\nready ${p.id}\n`)
  assert(p.active('server'))
  assert(p.active('tunnel'))
  const port = new URL(readFileSync(p.dir + '/url', 'utf8')).port
  const tunnel = '-f -N -o BatchMode=yes -o ConnectTimeout=10 -o ExitOnForwardFailure=yes ' +
    '-o ControlMaster=no -o ControlPath=none -o ControlPersist=no -o ForwardAgent=no -o ForwardX11=no ' +
    `-o ServerAliveInterval=15 -o ServerAliveCountMax=3 -R 127.0.0.1:18080:127.0.0.1:${port} -- user@win\n`
  assert.equal(readFileSync(log, 'utf8'), `-G ${tunnel}-o BatchMode=yes -o ConnectTimeout=10 -o ClearAllForwardings=yes -o ControlMaster=no -o ControlPath=none -o ControlPersist=no -o ForwardAgent=no -o ForwardX11=no -- user@win exit\n${tunnel}`)
  assert.equal(JSON.parse(readFileSync(p.dir + '/.stack', 'utf8')).targetUrl, 'http://127.0.0.1:18080/')
  const unit = execFileSync('systemctl', ['--user', 'show', '-p', 'Description,Type', `stack-${p.id}-tunnel.service`], { encoding: 'utf8' })
  assert.match(unit, new RegExp(`Description=stack stack-${p.id}-tunnel.service`))
  assert.match(unit, /Type=forking/)
  const unset = execFileSync('systemctl', ['--user', 'show', '-p', 'UnsetEnvironment', '--value', `stack-${p.id}-server.service`],
    { encoding: 'utf8' }).trim().split(' ')
  for (const key of ['STACK_TARGET', 'STACK_TARGET_HOST', 'STACK_TARGET_URL', 'STACK_ARTIFACTS']) assert(unset.includes(key), key)
  assert.equal(p.ok('smoke', p.id), 'smoke passed\n')
  assert.equal(readFileSync(p.cwd + '/out/url.txt', 'utf8'), 'http://127.0.0.1:18080/')
  execFileSync('systemctl', ['--user', 'stop', `stack-${p.id}-tunnel.service`])
  assert.match(p.fails('smoke', p.id), new RegExp(`SSH tunnel stopped\\. Run stack down ${p.id}`))
  p.ok('down', p.id)
  assert(!p.active('tunnel'))
  assert(!p.active('server'))
  assert(!existsSync(p.dir))
  assert.equal(readFileSync(p.cwd + '/out/down.txt', 'utf8'), 'http://127.0.0.1:18080/')
})

test('a failed tunnel tears down the instance and down stops a running tunnel even without the marker', t => {
  const p = project(t)
  copyFileSync(join(__dirname, 'fixtures/app.cjs'), p.cwd + '/app.cjs')
  const log = fakeSsh(p)
  p.write('Makefile', 'serve:\n\tnode app.cjs serve\nsmoke:\n\ttrue\nwin-down:\n\ttouch target-down\n')
  p.write('.stack.toml', '[targets.win]\nkind = "ssh"\nhost = "win"\ntunnel-port = 18080\ndown = "make:win-down"\nartifacts = "out"\n')
  writeFileSync(log + '.busy', '')
  assert.equal(p.fails('up', p.id, '--yes', '--target', 'win'),
    'stack: Could not forward port 18080 on win over SSH. Check that the host is reachable and the port is free there\n')
  assert(!p.active('tunnel'))
  assert(!p.active('server'))
  assert(!existsSync(p.dir))
  assert(existsSync(p.cwd + '/target-down'))
  rmSync(log + '.busy')
  rmSync(p.cwd + '/out', { recursive: true })
  writeFileSync(log + '.forward', '')
  assert.match(p.fails('up', p.id, '--yes', '--target', 'win'),
    /Your SSH config adds localforward for win\. Remove them or use another host alias for the tunnel/)
  assert(!p.active('server'))
  assert(!existsSync(p.dir))
  rmSync(log + '.forward')
  writeFileSync(log + '.clear', '')
  assert.match(p.fails('up', p.id, '--yes', '--target', 'win'),
    /Your SSH config drops the tunnel's RemoteForward for win/)
  assert(!p.active('server'))
  assert(!existsSync(p.dir))
  rmSync(log + '.clear')
  writeFileSync(log + '.fail', '')
  assert.match(p.fails('up', p.id, '--yes', '--target', 'win'), /Could not read the SSH config for win/)
  rmSync(log + '.fail')
  assert(!existsSync(p.cwd + '/out'))
  p.ok('up', p.id, '--yes', '--target', 'win')
  assert(p.active('tunnel'))
  rmSync(p.dir, { recursive: true, force: true })
  assert.match(p.fails('up', p.id, '--yes'), /Instance already has resources/)
  p.ok('down', p.id)
  assert(!p.active('tunnel'))
  assert(!p.active('server'))
})

test('up and smoke refuse an instance whose tunnel stopped, even without a target smoke task', t => {
  const p = project(t)
  copyFileSync(join(__dirname, 'fixtures/app.cjs'), p.cwd + '/app.cjs')
  fakeSsh(p)
  p.write('Makefile', 'serve:\n\tnode app.cjs serve\nsmoke:\n\ttouch smoked\n')
  p.write('.stack.toml', '[targets.win]\nkind = "ssh"\nhost = "win"\ntunnel-port = 18080\n')
  p.ok('up', p.id, '--yes', '--target', 'win')
  assert.match(p.ok('up', p.id), /already running/)
  execFileSync('systemctl', ['--user', 'stop', `stack-${p.id}-tunnel.service`])
  const stopped = new RegExp(`SSH tunnel stopped\\. Run stack down ${p.id} and set it up again`)
  assert.match(p.fails('up', p.id), stopped)
  assert.match(p.fails('smoke', p.id), stopped)
  assert(!existsSync(p.cwd + '/smoked'))
  assert(p.active('server'))
  assert(existsSync(p.dir + '/ready'))
})

test('target tasks get the target variables only in their own environment and down runs them after the project task', t => {
  const p = project(t)
  copyFileSync(join(__dirname, 'fixtures/app.cjs'), p.cwd + '/app.cjs')
  const log = fakeSsh(p)
  const record = name => `\techo "${name} $\${STACK_TARGET-none} $\${STACK_TARGET_URL-none} $\${STACK_ARTIFACTS-none}" >> calls\n`
  p.write('Makefile', 'serve:\n\tnode app.cjs serve\nsmoke:\n' + record('smoke') + 'bye:\n' + record('down') +
    'win-down:\n' + record('target-down'))
  p.write('.stack.toml', '[targets.win]\nkind = "ssh"\nhost = "win"\ntunnel-port = 18080\ndown = "make:win-down"\nartifacts = "out"\n')
  writeFileSync(log + '.busy', '')
  p.fails('up', p.id, '--yes', '--target', 'win', '--down', 'make:bye')
  assert.equal(readFileSync(p.cwd + '/calls', 'utf8'),
    `down none none none\ntarget-down win http://127.0.0.1:18080/ ${p.cwd}/out\n`)
  rmSync(log + '.busy')
  writeFileSync(p.cwd + '/calls', '')
  p.ok('up', p.id, '--yes', '--target', 'win', '--down', 'make:bye')
  p.ok('smoke', p.id)
  p.ok('down', p.id)
  assert.equal(readFileSync(p.cwd + '/calls', 'utf8'),
    `smoke none none none\ndown none none none\ntarget-down win http://127.0.0.1:18080/ ${p.cwd}/out\n`)
})

test('a failed target down keeps the tunnel URL in the marker for the retry', t => {
  const p = project(t)
  copyFileSync(join(__dirname, 'fixtures/app.cjs'), p.cwd + '/app.cjs')
  fakeSsh(p)
  p.write('Makefile', 'serve:\n\tnode app.cjs serve\nsmoke:\n\ttrue\nwin-down:\n\texit 1\n')
  p.write('.stack.toml', '[targets.win]\nkind = "ssh"\nhost = "win"\ntunnel-port = 18080\ndown = "make:win-down"\n')
  p.ok('up', p.id, '--yes', '--target', 'win')
  try {
    assert.match(p.fails('down', p.id), /target-down \(make:win-down\) failed/)
    assert.deepEqual(readdirSync(p.dir).sort(), ['.stack', 'target-down.log'])
    assert(!p.active('tunnel'))
  } finally {
    p.write('Makefile', 'win-down:\n\tprintf "%s" "$$STACK_TARGET_URL" > retried\n')
  }
  p.ok('down', p.id)
  assert.equal(readFileSync(p.cwd + '/retried', 'utf8'), 'http://127.0.0.1:18080/')
  assert(!existsSync(p.dir))
})

test('loads a 0.1 marker without mode, target or optional mappings', t => {
  const p = project(t)
  copyFileSync(join(__dirname, 'fixtures/app.cjs'), p.cwd + '/app.cjs')
  p.write('Makefile', 'serve:\n\tnode app.cjs serve\nsmoke:\n\ttrue\nbye:\n\ttouch ran-down\n')
  p.ok('up', p.id, '--yes', '--down', 'make:bye')
  const marker = JSON.parse(readFileSync(p.dir + '/.stack', 'utf8'))
  assert.equal(marker.mode, 'headless')
  writeFileSync(p.dir + '/.stack', JSON.stringify({ id: marker.id, dir: marker.dir, root: marker.root, tasks: marker.tasks }))
  assert.match(p.fails('smoke', p.id), /Missing login/)
  p.ok('down', p.id)
  assert(!existsSync(p.cwd + '/ran-down'))
  assert(!existsSync(p.dir))
})

test('down without a down task deletes the instance when the project root became a file', t => {
  const p = project(t)
  const root = p.cwd + '/app'
  mkdirSync(root)
  copyFileSync(join(__dirname, 'fixtures/app.cjs'), root + '/app.cjs')
  writeFileSync(root + '/Makefile', 'serve:\n\tnode app.cjs serve\nsmoke:\n\ttrue\n')
  const up = spawnSync(process.execPath, [join(__dirname, '../dist/cli.js'), 'up', p.id, '--yes'], { cwd: root, env: p.env, encoding: 'utf8' })
  assert.equal(up.status, 0, up.stderr)
  writeFileSync(p.dir + '/secret', 'token', { mode: 0o600 })
  rmSync(root, { recursive: true })
  writeFileSync(root, '')
  p.ok('down', p.id)
  assert(!p.active('server'))
  assert(!existsSync(p.dir))
})

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: 'pipe' }).trim()

function dockerProject(t) {
  if (spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0) {
    return t.skip('Docker CLI or daemon unavailable')
  }
  const p = project(t)
  addDockerResources(t, p)
  return p
}

function addDockerResources(t, p) {
  const label = 'stack.id=' + p.id
  const image = docker('image', 'ls', '-q', 'alpine').split('\n')[0] || 'alpine:3.23'
  t.after(() => {
    spawnSync('docker', ['container', 'rm', '-f', p.id])
    spawnSync('docker', ['volume', 'rm', p.id])
    spawnSync('docker', ['network', 'rm', p.id])
  })
  docker('network', 'create', '--internal', '--ipv4=false', '--ipv6', '--label', label, p.id)
  docker('volume', 'create', '--label', label, p.id)
  docker('create', '--label', label, '--name', p.id, '--network', p.id, '-v', p.id + ':/data', image, 'true')
}

function checkDockerCleanup(p) {
  p.ok('down', p.id)
  for (const kind of ['container', 'network', 'volume']) {
    assert.equal(docker(kind, 'ls', kind === 'container' ? '-aq' : '-q', '--filter', 'label=stack.id=' + p.id), '')
  }
}

test('down removes only Docker resources with the exact instance label, even after state loss', t => {
  const p = dockerProject(t)
  if (!p) return
  const other = p.id + '-other'
  t.after(() => spawnSync('docker', ['volume', 'rm', other]))
  docker('volume', 'create', '--label', 'stack.id=' + other, other)
  checkDockerCleanup(p)
  assert.equal(docker('volume', 'ls', '-q', '--filter', 'label=stack.id=' + other), other)
})

test('down retries while a Docker container still holds its volume', t => {
  const p = dockerProject(t)
  if (!p) return
  p.write('docker', `#!/bin/sh
if [ "$1 $2" = "container rm" ]; then
  rm "$0"
  exit 1
fi
PATH=\${PATH#*:} exec docker "$@"
`)
  chmodSync(p.cwd + '/docker', 0o700)
  p.env.PATH = p.cwd + ':' + p.env.PATH
  checkDockerCleanup(p)
  assert(!existsSync(p.cwd + '/docker'))
})

test('list, ps, and down work from any directory outside a project checkout', t => {
  const { formatInstances } = require('../dist/instance')
  assert.equal(formatInstances([]), 'No stack instances')

  const p = project(t)
  const elsewhere = mkdtempSync(join(__dirname, 'elsewhere-'))
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }))
  const runElsewhere = (...args) => spawnSync(process.execPath, [join(__dirname, '../dist/cli.js'), ...args], {
    cwd: elsewhere, env: p.env, encoding: 'utf8'
  })

  copyFileSync(join(__dirname, 'fixtures/app.cjs'), p.cwd + '/app.cjs')
  p.write('Makefile', '.PHONY: serve login smoke down\nserve login smoke down:\n\t@node app.cjs $@\n')
  p.write('.stack.toml', 'down = "make:down"\n')
  p.ok('browser', 'up', p.id, '--yes')

  const url = readFileSync(p.dir + '/url', 'utf8').trim()
  const listResult = runElsewhere('list')
  assert.equal(listResult.status, 0, listResult.stderr)
  assert.match(listResult.stdout, /^ID\s+STATUS\s+UNITS\s+URL\s+PROJECT$/m)
  const row = listResult.stdout.split('\n').find(line => line.startsWith(p.id + ' '))
  assert(row, `expected row for ${p.id} in:\n${listResult.stdout}`)
  assert(row.includes('running'))
  assert(row.includes('server,browser'))
  assert(row.includes(url))
  assert(row.includes(p.cwd))

  const psJson = runElsewhere('ps', '--json')
  assert.equal(psJson.status, 0, psJson.stderr)
  const items = JSON.parse(psJson.stdout)
  const entry = items.find(item => item.id === p.id)
  assert.deepEqual(entry, {
    id: p.id,
    status: 'running',
    units: { server: 'active', browser: 'active' },
    url,
    root: p.cwd,
    dir: p.dir
  })

  const downResult = runElsewhere('down', p.id)
  assert.equal(downResult.status, 0, downResult.stderr)
  assert(!p.active('server'))
  assert(!p.active('browser'))
  assert(!existsSync(p.dir))
  assert.equal(readFileSync(p.cwd + '/called', 'utf8'), 'serve\nlogin\ndown\n')

  const afterList = JSON.parse(runElsewhere('list', '--json').stdout)
  assert(!afterList.some(item => item.id === p.id))
})

test('list reports failed instances and down still cleans up after checkout removal', t => {
  const p = project(t)
  const elsewhere = mkdtempSync(join(__dirname, 'elsewhere-'))
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }))
  const runElsewhere = (...args) => spawnSync(process.execPath, [join(__dirname, '../dist/cli.js'), ...args], {
    cwd: elsewhere, env: p.env, encoding: 'utf8'
  })

  copyFileSync(join(__dirname, 'fixtures/app.cjs'), p.cwd + '/app.cjs')
  p.write('Makefile', 'serve:\n\t@node app.cjs serve\nlogin:\n\t@echo login-boom >&2; exit 1\nsmoke:\n\t@true\n')
  p.fails('browser', 'up', p.id, '--yes')

  const failedList = JSON.parse(runElsewhere('list', '--json').stdout)
  const failedEntry = failedList.find(item => item.id === p.id)
  assert.equal(failedEntry.status, 'failed')
  assert.equal(failedEntry.root, p.cwd)
  assert.deepEqual(failedEntry.units, {})

  const roleLog = runElsewhere('logs', '--role', 'login', p.id)
  assert.equal(roleLog.status, 0, roleLog.stderr)
  assert.match(roleLog.stdout, /login-boom/)

  rmSync(p.cwd, { recursive: true, force: true })
  const downResult = runElsewhere('down', p.id)
  assert.equal(downResult.status, 0, downResult.stderr)
  assert(!existsSync(p.dir))
})

test('logs captures private server output without journal leaks, supports follow, custom logs, selectors, and journal fallback', async t => {
  const p = project(t)
  const elsewhere = mkdtempSync(join(__dirname, 'elsewhere-'))
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }))
  const runElsewhere = (...args) => spawnSync(process.execPath, [join(__dirname, '../dist/cli.js'), ...args], {
    cwd: elsewhere, env: p.env, encoding: 'utf8'
  })

  copyFileSync(join(__dirname, 'fixtures/app.cjs'), p.cwd + '/app.cjs')
  p.write('server.cjs', `
    const { readFileSync } = require('node:fs')
    require('./app.cjs')
    setTimeout(() => {
      const secret = readFileSync(process.env.STACK_DIR + '/password', 'utf8')
      console.log('boot-line-1')
      console.error('boot-line-2 ' + secret)
    }, 50)
  `)
  p.write('Makefile', '.PHONY: serve login smoke fail\nserve:\n\t@node server.cjs serve\nlogin smoke:\n\t@node app.cjs $@\nfail:\n\t@echo smoke-failed >&2; exit 1\n')
  p.ok('browser', 'up', p.id, '--yes')

  assert.equal(statSync(p.dir + '/server.log').mode & 0o777, 0o600)
  assert.equal(statSync(p.dir + '/browser.log').mode & 0o777, 0o600)
  assert.match(p.ok('smoke', p.id), /journal secret matches: 0\nargv secret matches: 0\nsmoke passed/)

  const secret = readFileSync(p.dir + '/password', 'utf8')
  const serverLogs = runElsewhere('logs', p.id)
  assert.equal(serverLogs.status, 0, serverLogs.stderr)
  assert.match(serverLogs.stdout, /boot-line-1/)
  assert(serverLogs.stdout.includes('boot-line-2 ' + secret))

  const tailed = runElsewhere('logs', '-n', '1', p.id)
  assert.equal(tailed.status, 0, tailed.stderr)
  assert.equal(tailed.stdout.trim(), 'boot-line-2 ' + secret)

  const roleServe = runElsewhere('logs', '--role', 'serve', '-n', '1', p.id)
  assert.equal(roleServe.status, 0, roleServe.stderr)
  assert.equal(roleServe.stdout.trim(), 'boot-line-2 ' + secret)

  const journalLogs = runElsewhere('logs', '--journal', p.id)
  assert.equal(journalLogs.status, 0, journalLogs.stderr)
  assert(!journalLogs.stdout.includes(secret))
  assert.match(journalLogs.stdout, /Started .*stack-/)

  const browserLogs = runElsewhere('logs', '--browser', p.id)
  assert.equal(browserLogs.status, 0, browserLogs.stderr)

  p.fails('smoke', p.id, '--smoke', 'make:fail')
  const smokeLog = runElsewhere('logs', '--role', 'smoke', p.id)
  assert.equal(smokeLog.status, 0, smokeLog.stderr)
  assert.match(smokeLog.stdout, /smoke-failed/)

  const follower = spawn(process.execPath, [join(__dirname, '../dist/cli.js'), 'logs', '-f', '-n', '0', p.id], {
    cwd: elsewhere, env: p.env, stdio: ['ignore', 'pipe', 'pipe']
  })
  let followedOut = ''
  let followedErr = ''
  follower.stdout.on('data', chunk => { followedOut += chunk })
  follower.stderr.on('data', chunk => { followedErr += chunk })
  await new Promise(resolve => setTimeout(resolve, 250))
  appendFileSync(p.dir + '/server.log', 'live-followed-line\n')
  const exit = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      follower.kill('SIGKILL')
      reject(new Error('Timed out waiting for followed log line'))
    }, 5000)
    follower.stdout.on('data', () => {
      if (followedOut.includes('live-followed-line')) follower.kill('SIGTERM')
    })
    follower.on('exit', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal })
    })
  })
  assert.equal(exit.code, 0)
  assert.equal(followedErr, '')
  assert.match(followedOut, /live-followed-line/)

  writeFileSync(p.dir + '/genko.log', 'genko-app-line\n', { mode: 0o600 })
  writeFileSync(elsewhere + '/outside.log', 'secret-outside\n')
  symlinkSync(elsewhere + '/outside.log', p.dir + '/evil.log')
  const bothLogs = runElsewhere('logs', p.id)
  assert.equal(bothLogs.status, 0, bothLogs.stderr)
  assert.match(bothLogs.stdout, /==> server\.log <==/)
  assert.match(bothLogs.stdout, /==> genko\.log <==/)
  assert.match(bothLogs.stdout, /genko-app-line/)
  assert(!bothLogs.stdout.includes('secret-outside'))

  writeFileSync(p.dir + '/server.log', '', { mode: 0o600 })
  const customOnly = runElsewhere('logs', p.id)
  assert.equal(customOnly.status, 0, customOnly.stderr)
  assert.equal(customOnly.stdout, 'genko-app-line\n')

  unlinkSync(p.dir + '/server.log')
  unlinkSync(p.dir + '/genko.log')
  const fallback = runElsewhere('logs', p.id)
  assert.equal(fallback.status, 0, fallback.stderr)
  assert.match(fallback.stdout, /Started .*stack-/)

  assert.match(runElsewhere('logs', 'no-such-stack-xyz').stderr, /Instance not found/)
  assert.match(runElsewhere('logs', '--role', 'bogus', p.id).stderr, /Invalid role/)
  assert.match(runElsewhere('logs', '--role', 'build', p.id).stderr, /No build log/)
  assert.match(runElsewhere('logs', '--browser', '--terminal', p.id).stderr, /Choose only one/)
  assert.match(runElsewhere('logs', '--journal', '--role', 'smoke', p.id).stderr, /Cannot combine --journal/)
  assert.match(runElsewhere('logs', '--journal', '--bootstrap', p.id).stderr, /Cannot combine --journal/)
  assert.match(runElsewhere('logs', '--rex', '--browser', p.id).stderr, /Cannot combine --rex/)
  assert.match(runElsewhere('logs', '--rex', '--journal', p.id).stderr, /Cannot combine --rex/)
  assert.match(runElsewhere('logs', '--log-format', 'yaml', p.id).stderr, /must be "pretty" or "json"/)
  assert.match(runElsewhere('logs', '--lines=-5', p.id).stderr, /non-negative integer/)
  assert.match(runElsewhere('logs', '-n', 'abc', p.id).stderr, /non-negative integer/)
})

test('open and browser attach reopen a closed browser from any directory and record structured bootstrap logs', t => {
  const p = project(t)
  const elsewhere = mkdtempSync(join(__dirname, 'elsewhere-'))
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }))
  const runElsewhere = (...args) => spawnSync(process.execPath, [join(__dirname, '../dist/cli.js'), ...args], {
    cwd: elsewhere, env: p.env, encoding: 'utf8'
  })

  copyFileSync(join(__dirname, 'fixtures/app.cjs'), p.cwd + '/app.cjs')
  p.write('server.cjs', `
    console.log(JSON.stringify({
      timestamp: '2026-12-28T06:00:00.000Z',
      level: 'INFO',
      target: 'demo::seed',
      message: 'database seeded',
      'service.name': 'demo',
      'demo.rows': 3
    }))
    require('./app.cjs')
  `)
  p.write('Makefile', '.PHONY: build serve login smoke\nbuild:\n\t@echo build-step-ok\nserve:\n\t@node server.cjs serve\nlogin smoke:\n\t@node app.cjs $@\n')
  p.write('.stack.toml', 'build = "make:build"\n')
  p.ok('browser', 'up', p.id, '--yes')

  assert.equal(statSync(p.dir + '/bootstrap.log').mode & 0o777, 0o600)
  const bootstrapPretty = runElsewhere('logs', '--bootstrap', p.id)
  assert.equal(bootstrapPretty.status, 0, bootstrapPretty.stderr)
  assert.match(bootstrapPretty.stdout, /INFO bootstrap: setup started/)
  assert.match(bootstrapPretty.stdout, /INFO build: make:build/)
  assert.match(bootstrapPretty.stdout, /^\| build-step-ok$/m)
  assert.match(bootstrapPretty.stdout, /INFO seed: database seeded demo\.rows=3/)
  assert.match(bootstrapPretty.stdout, /INFO server: ready http:\/\//)
  assert.match(bootstrapPretty.stdout, /INFO login: completed/)
  assert.match(bootstrapPretty.stdout, /INFO bootstrap: setup ready http:\/\//)
  assert.match(bootstrapPretty.stdout, /INFO browser: ready/)

  const bootstrapJson = runElsewhere('logs', '--bootstrap', '--log-format', 'json', p.id)
  assert.equal(bootstrapJson.status, 0, bootstrapJson.stderr)
  const events = bootstrapJson.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert(events.length >= 6)
  for (const event of events) {
    assert.equal(typeof event.timestamp, 'string')
    assert.equal(typeof event.level, 'string')
    assert.equal(typeof event.target, 'string')
    assert.equal(typeof event.message, 'string')
    assert.equal(typeof event['service.name'], 'string')
  }
  assert(events.some(event => event.target === 'demo::seed' && event.message === 'database seeded' && event['demo.rows'] === 3))
  assert(events.some(event => event.target === 'stack::bootstrap' && event.message === 'setup ready' && typeof event.duration_ms === 'number'))

  const appPretty = runElsewhere('logs', p.id)
  assert.equal(appPretty.status, 0, appPretty.stderr)
  assert.match(appPretty.stdout, /\d{2}:\d{2}:\d{2} INFO seed: database seeded demo\.rows=3/)
  assert(!appPretty.stdout.includes('build-step-ok'))

  const appJson = spawnSync(process.execPath, [join(__dirname, '../dist/cli.js'), 'logs', p.id], {
    cwd: elsewhere, env: { ...p.env, STACK_LOG_FORMAT: 'json' }, encoding: 'utf8'
  })
  assert.equal(appJson.status, 0, appJson.stderr)
  const appEvents = appJson.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert(appEvents.some(event => event.target === 'demo::seed' && event.message === 'database seeded'))

  const cmdOut = runElsewhere('logs', '--commands', p.id)
  assert.equal(cmdOut.status, 0, cmdOut.stderr)
  assert.match(cmdOut.stdout, new RegExp(`stack open ${p.id}`))
  assert.match(cmdOut.stdout, new RegExp(`stack browser attach ${p.id}`))
  assert.match(cmdOut.stdout, new RegExp(`stack down ${p.id}`))

  execFileSync('systemctl', ['--user', 'stop', `stack-${p.id}-browser.service`])
  assert(p.active('server'))
  assert(!p.active('browser'))

  const reopened = runElsewhere('open', p.id)
  assert.equal(reopened.status, 0, reopened.stderr)
  assert.match(reopened.stdout, new RegExp(`browser ready ${p.id}`))
  assert.equal(readFileSync(p.dir + '/visible', 'utf8').trim(), 'headless')
  assert(p.active('browser'))

  const attached = runElsewhere('browser', 'attach', p.id)
  assert.equal(attached.status, 0, attached.stderr)
  assert.match(attached.stdout, new RegExp(`browser already running ${p.id}`))

  assert.match(runElsewhere('open', 'no-such-stack-xyz').stderr, /Instance not ready/)

  unlinkSync(p.dir + '/bootstrap.log')
  const bootstrapFallback = runElsewhere('logs', '--bootstrap', p.id)
  assert.equal(bootstrapFallback.status, 0, bootstrapFallback.stderr)
  assert.match(bootstrapFallback.stdout, /Started .*stack-/)
})

function fakeRex(dir) {
  const callsFile = join(dir, 'rex-calls.jsonl')
  const stateFile = join(dir, 'rex-state.json')
  writeFileSync(stateFile, JSON.stringify({ seq: 0, sessions: [] }))
  writeFileSync(join(dir, 'rex'), `#!/usr/bin/env node
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs')
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({
  args,
  rexEnv: Object.keys(process.env).filter(k => k.startsWith('REX_'))
}) + '\\n')
const state = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, 'utf8'))
const save = () => writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state))
if (args[0] === 'ls') {
  console.log(JSON.stringify({ sessions: state.sessions.map(s => ({ session_id: s.session_id, label: s.label })) }))
} else if (args[0] === 'new') {
  state.seq += 1
  const sid = 'session:fake-' + state.seq
  const wid = 'window:fake-' + state.seq
  const bid = 'block:fake-' + state.seq
  const winLabel = args[args.indexOf('--window') + 1]
  state.sessions.push({ session_id: sid, label: args[1], windows: [{ window_id: wid, label: winLabel }] })
  save()
  console.log(JSON.stringify({ session_id: sid, initial_windows: [{ window_id: wid, block_ids: [bid] }] }))
} else if (args[0] === 'window' && args[1] === 'ls') {
  const sid = args[args.indexOf('-s') + 1]
  const s = state.sessions.find(x => x.session_id === sid)
  console.log(JSON.stringify({ session_id: sid, windows: s ? s.windows : [] }))
} else if (args[0] === 'window' && args[1] === 'new') {
  state.seq += 1
  const sid = args[args.indexOf('-s') + 1]
  const label = args[args.indexOf('-s') + 2]
  const wid = 'window:fake-' + state.seq
  const bid = 'block:fake-' + state.seq
  const s = state.sessions.find(x => x.session_id === sid)
  s.windows.push({ window_id: wid, label })
  save()
  console.log(JSON.stringify({ window_id: wid, block_ids: [bid] }))
} else if (args[0] === 'window' && args[1] === 'close') {
  const sid = args[args.indexOf('-s') + 1]
  const wid = args[args.indexOf('-s') + 2]
  const s = state.sessions.find(x => x.session_id === sid)
  if (s) s.windows = s.windows.filter(w => w.window_id !== wid)
  save()
} else if (args[0] === 'window' && args[1] === 'focus') {
  console.log('ok')
} else if (args[0] === 'block' && args[1] === 'rename') {
  console.log('ok')
} else if (args[0] === 'split') {
  state.seq += 1
  console.log(JSON.stringify({ block_ids: ['block:fake-' + state.seq] }))
} else if (args[0] === 'kill') {
  state.sessions = state.sessions.filter(s => s.session_id !== args[1] && s.label !== args[1])
  save()
}
`, { mode: 0o700 })
  return { callsFile, stateFile }
}

test('logs --rex manages per-instance windows in shared stack-apps session with 3 panes', t => {
  const p1 = project(t)
  const p2 = project(t)
  const elsewhere = mkdtempSync(join(__dirname, 'elsewhere-'))
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }))

  for (const p of [p1, p2]) {
    copyFileSync(join(__dirname, 'fixtures/app.cjs'), p.cwd + '/app.cjs')
    p.write('Makefile', '.PHONY: serve login smoke\nserve login smoke:\n\t@node app.cjs $@\n')
    p.ok('browser', 'up', p.id, '--yes')
  }

  const { callsFile, stateFile } = fakeRex(elsewhere)

  const rexEnv = {
    ...p1.env,
    PATH: elsewhere + ':' + p1.env.PATH,
    REX_SERVER: 'remote-should-be-cleared',
    REX_SESSION: 'session:remote'
  }
  const runRexCmd = (...args) => spawnSync(process.execPath, [join(__dirname, '../dist/cli.js'), ...args], {
    cwd: elsewhere, env: rexEnv, encoding: 'utf8'
  })

  const first = runRexCmd('logs', '--rex', '--log-format', 'json', '-n', '25', p1.id)
  assert.equal(first.status, 0, first.stderr)
  assert.match(first.stdout, new RegExp(`rex session ready: stack-apps / ${p1.id}`))
  assert.match(first.stdout, /panes: commands \(top-left\) \| bootstrap \(bottom-left\) \| app \(right\)/)
  assert.match(first.stdout, /open in rexy: rexy --session session:fake-1/)
  assert.match(first.stdout, new RegExp(`reopen browser: stack open ${p1.id}`))

  const second = runRexCmd('logs', '--rex', p1.id)
  assert.equal(second.status, 0, second.stderr)
  assert.match(second.stdout, new RegExp(`rex window already open: stack-apps / ${p1.id}`))

  const other = runRexCmd('logs', '--rex', p2.id)
  assert.equal(other.status, 0, other.stderr)
  assert.match(other.stdout, new RegExp(`rex session ready: stack-apps / ${p2.id} \\(session:fake-1,`))

  assert.equal(runRexCmd('down', p1.id).status, 0)
  const midState = JSON.parse(readFileSync(stateFile, 'utf8'))
  assert.equal(midState.sessions.length, 1)
  assert.equal(midState.sessions[0].windows.length, 1)
  assert.equal(midState.sessions[0].windows[0].label, p2.id)

  assert.equal(runRexCmd('down', p2.id).status, 0)
  const endState = JSON.parse(readFileSync(stateFile, 'utf8'))
  assert.equal(endState.sessions.length, 0)

  const calls = readFileSync(callsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  for (const call of calls) assert.deepEqual(call.rexEnv, [])
  const newCall = calls.find(c => c.args[0] === 'new')
  assert.equal(newCall.args[1], 'stack-apps')
  assert.equal(newCall.args[newCall.args.indexOf('--window') + 1], p1.id)
  assert(newCall.args.includes('--commands'))

  const splitsForFirst = calls.filter(c => c.args[0] === 'split' && c.args.includes('window:fake-1'))
  assert.equal(splitsForFirst.length, 2)
  assert(splitsForFirst[0].args.includes('--split=right') && splitsForFirst[0].args.includes('app') && splitsForFirst[0].args.includes('--focus=false'))
  assert(splitsForFirst[0].args.includes('--log-format') && splitsForFirst[0].args.includes('json'))
  assert(splitsForFirst[1].args.includes('--split=below') && splitsForFirst[1].args.includes('80') && splitsForFirst[1].args.includes('bootstrap') && splitsForFirst[1].args.includes('--focus=false'))
  assert(splitsForFirst[1].args.includes('--log-format') && splitsForFirst[1].args.includes('json'))
})

test('logs --rex works end-to-end against local rex server including interactive d+y stop', async t => {
  const probe = spawnSync('rex', ['ls', '--json'], { encoding: 'utf8' })
  if (probe.status !== 0) return t.skip('local rex server unavailable')

  const p = project(t)
  const elsewhere = mkdtempSync(join(__dirname, 'elsewhere-'))
  t.after(() => {
    if (existsSync(p.dir)) spawnSync(process.execPath, [join(__dirname, '../dist/cli.js'), 'down', p.id], { cwd: elsewhere, env: p.env })
    rmSync(elsewhere, { recursive: true, force: true })
  })
  const runElsewhere = (...args) => spawnSync(process.execPath, [join(__dirname, '../dist/cli.js'), ...args], {
    cwd: elsewhere, env: p.env, encoding: 'utf8'
  })

  copyFileSync(join(__dirname, 'fixtures/app.cjs'), p.cwd + '/app.cjs')
  p.write('Makefile', '.PHONY: serve login smoke\nserve login smoke:\n\t@node app.cjs $@\n')
  p.ok('browser', 'up', p.id, '--yes')

  const outsideTarget = join(elsewhere, 'outside-marker.txt')
  writeFileSync(outsideTarget, 'untouched')
  symlinkSync(outsideTarget, p.dir + '/rex.json')

  const opened = runElsewhere('logs', '--rex', p.id)
  assert.equal(opened.status, 0, opened.stderr)
  assert.match(opened.stdout, new RegExp(`rex session ready: stack-apps / ${p.id}`))
  assert.equal(readFileSync(outsideTarget, 'utf8'), 'untouched')
  assert.equal(statSync(p.dir + '/rex.json').mode & 0o777, 0o600)

  const rexMeta = JSON.parse(readFileSync(p.dir + '/rex.json', 'utf8'))
  const blocks = JSON.parse(execFileSync('rex', ['block', 'ls', '-s', rexMeta.sessionId, '-w', rexMeta.windowId, '--json'], { encoding: 'utf8' })).blocks
  assert.deepEqual(blocks.map(block => block.label).sort(), ['app', 'bootstrap', 'commands'])
  const commandsBlock = blocks.find(block => block.label === 'commands')
  const winInfo = JSON.parse(execFileSync('rex', ['window', 'ls', '-s', rexMeta.sessionId, '--json'], { encoding: 'utf8' }))
  const win = (winInfo.windows ?? []).find(w => w.window_id === rexMeta.windowId)
  assert.equal(win.focused_block_id, commandsBlock.block_id)

  const reused = runElsewhere('logs', '--rex', p.id)
  assert.equal(reused.status, 0, reused.stderr)
  assert.match(reused.stdout, new RegExp(`rex window already open: stack-apps / ${p.id}`))

  await new Promise(resolve => setTimeout(resolve, 400))
  execFileSync('rex', ['send', '-s', rexMeta.sessionId, '-w', rexMeta.windowId, '-b', 'commands', 'd'])
  await new Promise(resolve => setTimeout(resolve, 200))
  execFileSync('rex', ['send', '-s', rexMeta.sessionId, '-w', rexMeta.windowId, '-b', 'commands', 'y'])

  const rexWindowOpen = () => {
    const listed = spawnSync('rex', ['ls', '--json'], { encoding: 'utf8' })
    if (listed.status !== 0) return false
    const sessions = JSON.parse(listed.stdout).sessions ?? []
    const stackApps = sessions.find(session => session.label === 'stack-apps')
    if (!stackApps) return false
    const winListed = spawnSync('rex', ['window', 'ls', '-s', stackApps.session_id, '--json'], { encoding: 'utf8' })
    if (winListed.status !== 0) return false
    const windows = JSON.parse(winListed.stdout).windows ?? []
    return windows.some(window => window.window_id === rexMeta.windowId)
  }

  const deadline = Date.now() + 8000
  while (Date.now() < deadline && (p.active('server') || p.active('browser') || existsSync(p.dir) || rexWindowOpen())) {
    await new Promise(resolve => setTimeout(resolve, 150))
  }
  assert(!p.active('server'))
  assert(!p.active('browser'))
  assert(!existsSync(p.dir))
  assert(!rexWindowOpen())
})

test('logs -f discovers new custom logs dynamically and handles EPIPE cleanly on large logs', async t => {
  const p = project(t)
  const elsewhere = mkdtempSync(join(__dirname, 'elsewhere-'))
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }))

  copyFileSync(join(__dirname, 'fixtures/app.cjs'), p.cwd + '/app.cjs')
  p.write('Makefile', '.PHONY: serve login smoke\nserve login smoke:\n\t@node app.cjs $@\n')
  p.ok('browser', 'up', p.id, '--yes')
  writeFileSync(p.dir + '/server.log', '', { mode: 0o600 })

  const follower = spawn(process.execPath, [join(__dirname, '../dist/cli.js'), 'logs', '-f', p.id], {
    cwd: elsewhere, env: p.env, stdio: ['ignore', 'pipe', 'pipe']
  })
  let out = ''
  let err = ''
  follower.stdout.on('data', chunk => { out += chunk })
  follower.stderr.on('data', chunk => { err += chunk })
  await new Promise(resolve => setTimeout(resolve, 250))
  writeFileSync(p.dir + '/genko.log', 'late-custom-line\n', { mode: 0o600 })
  await new Promise(resolve => setTimeout(resolve, 250))
  appendFileSync(p.dir + '/server.log', 'late-server-line\n')

  const exit = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      follower.kill('SIGKILL')
      reject(new Error('Timed out waiting for dynamic logs: ' + out))
    }, 5000)
    const check = () => {
      if (out.includes('late-custom-line') && out.includes('late-server-line')) follower.kill('SIGTERM')
    }
    follower.stdout.on('data', check)
    check()
    follower.on('close', code => {
      clearTimeout(timer)
      resolve(code)
    })
  })
  assert.equal(exit, 0)
  assert.equal(err, '')
  assert.match(out, /late-custom-line/)
  assert.match(out, /late-server-line/)

  unlinkSync(p.dir + '/genko.log')
  writeFileSync(p.dir + '/server.log', 'old-partial-without-newline', { mode: 0o600 })
  const zeroFollower = spawn(process.execPath, [join(__dirname, '../dist/cli.js'), 'logs', '-f', '-n', '0', p.id], {
    cwd: elsewhere, env: p.env, stdio: ['ignore', 'pipe', 'pipe']
  })
  let zeroOut = ''
  zeroFollower.stdout.on('data', chunk => { zeroOut += chunk })
  await new Promise(resolve => setTimeout(resolve, 250))
  appendFileSync(p.dir + '/server.log', 'fresh-after-zero\n')
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { zeroFollower.kill('SIGKILL'); reject(new Error('timeout')) }, 4000)
    const check = () => { if (zeroOut.includes('fresh-after-zero')) zeroFollower.kill('SIGTERM') }
    zeroFollower.stdout.on('data', check)
    check()
    zeroFollower.on('close', () => { clearTimeout(timer); resolve() })
  })
  assert.equal(zeroOut, 'fresh-after-zero\n')

  writeFileSync(p.dir + '/server.log', 'first-line\npartial-start', { mode: 0o600 })
  const oneFollower = spawn(process.execPath, [join(__dirname, '../dist/cli.js'), 'logs', '-f', '-n', '1', p.id], {
    cwd: elsewhere, env: p.env, stdio: ['ignore', 'pipe', 'pipe']
  })
  let oneOut = ''
  oneFollower.stdout.on('data', chunk => { oneOut += chunk })
  await new Promise(resolve => setTimeout(resolve, 250))
  appendFileSync(p.dir + '/server.log', '-partial-end\n')
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { oneFollower.kill('SIGKILL'); reject(new Error('timeout: ' + oneOut)) }, 4000)
    const check = () => { if (oneOut.includes('partial-start-partial-end')) oneFollower.kill('SIGTERM') }
    oneFollower.stdout.on('data', check)
    check()
    oneFollower.on('close', () => { clearTimeout(timer); resolve() })
  })
  assert.equal(oneOut, 'partial-start-partial-end\n')

  writeFileSync(p.dir + '/server.log', Array.from({ length: 50000 }, (_, i) => `line-${i}`).join('\n') + '\n', { mode: 0o600 })
  const piped = spawnSync('/bin/bash', ['-o', 'pipefail', '-c', `"$1" "$2" logs "$3" | (sleep 0.05; head -n 1)`, '_', process.execPath, join(__dirname, '../dist/cli.js'), p.id], {
    cwd: elsewhere, env: p.env, encoding: 'utf8'
  })
  assert.equal(piped.status, 0, piped.stderr)
  assert.equal(piped.stderr, '')
  assert.equal(piped.stdout.trim(), 'line-0')
})

test('list distinguishes starting during build from stopped when server dies, terminal attach uses project root, and down verifies Rex ownership', async t => {
  const p = project(t)
  const elsewhere = mkdtempSync(join(__dirname, 'elsewhere-'))
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }))
  const runElsewhere = (env, ...args) => spawnSync(process.execPath, [join(__dirname, '../dist/cli.js'), ...args], {
    cwd: elsewhere, env, encoding: 'utf8'
  })

  copyFileSync(join(__dirname, 'fixtures/app.cjs'), p.cwd + '/app.cjs')
  p.write('Makefile', '.PHONY: build serve login cli smoke\nbuild:\n\t@sleep 1.2\nserve login cli smoke:\n\t@node app.cjs $@\n')
  p.write('.stack.toml', 'build = "make:build"\ncli = "make:cli"\n')

  const upProc = spawn(process.execPath, [join(__dirname, '../dist/cli.js'), 'browser', 'up', p.id, '--yes'], {
    cwd: p.cwd, env: p.env, stdio: 'pipe'
  })
  let sawStarting = false
  const deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    const listed = JSON.parse(runElsewhere(p.env, 'list', '--json').stdout)
    const entry = listed.find(item => item.id === p.id)
    if (entry && entry.status === 'starting' && Object.keys(entry.units).length === 0) {
      sawStarting = true
      break
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const [upCode] = await new Promise(resolve => upProc.on('close', (...args) => resolve(args)))
  assert.equal(upCode, 0)
  assert(sawStarting, 'expected status=starting while build runs before server starts')

  const ghosttyPwdFile = join(elsewhere, 'ghostty-pwd.txt')
  writeFileSync(join(elsewhere, 'ghostty'), `#!/bin/sh
pwd > ${JSON.stringify(ghosttyPwdFile)}
touch "$HOME/cli.ready"
sleep 30
`, { mode: 0o700 })
  const termEnv = { ...p.env, PATH: elsewhere + ':' + p.env.PATH }
  const attached = runElsewhere(termEnv, 'terminal', 'attach', p.id)
  assert.equal(attached.status, 0, attached.stderr)
  assert.equal(readFileSync(ghosttyPwdFile, 'utf8').trim(), p.cwd)

  execFileSync('systemctl', ['--user', 'stop', `stack-${p.id}-server.service`])
  assert(p.active('browser'))
  const afterServerDied = JSON.parse(runElsewhere(p.env, 'list', '--json').stdout).find(item => item.id === p.id)
  assert.equal(afterServerDied.status, 'stopped')

  const rexLog = join(elsewhere, 'rex-tamper.jsonl')
  writeFileSync(join(elsewhere, 'rex'), `#!/usr/bin/env node
const { appendFileSync } = require('node:fs')
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(rexLog)}, JSON.stringify(args) + '\\n')
if (args[0] === 'ls') console.log(JSON.stringify({ sessions: [{ session_id: 'session:foreign', label: 'user-work' }] }))
else if (args[0] === 'window' && args[1] === 'ls') console.log(JSON.stringify({ windows: [{ window_id: 'window:foreign', label: 'editor' }] }))
`, { mode: 0o700 })
  writeFileSync(p.dir + '/rex.json', JSON.stringify({ sessionId: 'session:foreign', windowId: 'window:foreign' }), { mode: 0o600 })

  const downRes = runElsewhere(termEnv, 'down', p.id)
  assert.equal(downRes.status, 0, downRes.stderr)
  const rexCalls = readFileSync(rexLog, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert(!rexCalls.some(args => args[0] === 'kill' || (args[0] === 'window' && args[1] === 'close')))
})

test('instance ID rex does not collide with the shared Rex lock', t => {
  const p = project(t)
  const elsewhere = mkdtempSync(join(__dirname, 'elsewhere-'))
  const rexDir = join(process.env.XDG_RUNTIME_DIR, 'stack', 'rex')
  if (existsSync(rexDir)) return t.skip('instance ID rex already in use on host')
  t.after(() => {
    if (existsSync(rexDir)) spawnSync(process.execPath, [join(__dirname, '../dist/cli.js'), 'down', 'rex'], { cwd: elsewhere, env: p.env })
    rmSync(elsewhere, { recursive: true, force: true })
  })

  copyFileSync(join(__dirname, 'fixtures/app.cjs'), p.cwd + '/app.cjs')
  p.write('Makefile', '.PHONY: serve login smoke\nserve login smoke:\n\t@node app.cjs $@\n')
  writeFileSync(join(elsewhere, 'rex'), `#!/usr/bin/env node
const args = process.argv.slice(2)
if (args[0] === 'ls') console.log(JSON.stringify({ sessions: [] }))
else if (args[0] === 'new') console.log(JSON.stringify({ session_id: 'session:rex-id-1', initial_windows: [{ window_id: 'window:rex-id-1', block_ids: ['block:rex-id-1'] }] }))
else if (args[0] === 'window' && args[1] === 'ls') console.log(JSON.stringify({ windows: [{ window_id: 'window:rex-id-1', label: 'rex' }] }))
else if (args[0] === 'split') console.log(JSON.stringify({ block_ids: ['block:rex-id-2'] }))
else console.log('ok')
`, { mode: 0o700 })

  const env = { ...p.env, PATH: elsewhere + ':' + p.env.PATH }
  const up = spawnSync(process.execPath, [join(__dirname, '../dist/cli.js'), 'browser', 'up', 'rex', '--yes', '--rex'], {
    cwd: p.cwd, env, encoding: 'utf8'
  })
  assert.equal(up.status, 0, up.stderr)
  assert.match(up.stdout, /rex session ready: stack-apps \/ rex/)
  const downRes = spawnSync(process.execPath, [join(__dirname, '../dist/cli.js'), 'down', 'rex'], {
    cwd: elsewhere, env, encoding: 'utf8'
  })
  assert.equal(downRes.status, 0, downRes.stderr)
})

test('down keeps rex.json on down-task failure so a retry closes the Rex window', t => {
  const p = project(t)
  const elsewhere = mkdtempSync(join(__dirname, 'elsewhere-'))
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }))

  copyFileSync(join(__dirname, 'fixtures/app.cjs'), p.cwd + '/app.cjs')
  p.write('Makefile', '.PHONY: serve login smoke bad\nserve login smoke:\n\t@node app.cjs $@\nbad:\n\t@exit 1\n')
  p.write('.stack.toml', 'down = "make:bad"\n')

  const rexCalls = join(elsewhere, 'rex-calls.jsonl')
  writeFileSync(join(elsewhere, 'rex'), `#!/usr/bin/env node
const { appendFileSync } = require('node:fs')
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(rexCalls)}, JSON.stringify(args) + '\\n')
if (args[0] === 'ls') console.log(JSON.stringify({ sessions: [{ session_id: 'session:r1', label: 'stack-apps' }] }))
else if (args[0] === 'window' && args[1] === 'ls') console.log(JSON.stringify({ windows: [{ window_id: 'window:w1', label: ${JSON.stringify(p.id)} }] }))
else console.log('ok')
`, { mode: 0o700 })

  const env = { ...p.env, PATH: elsewhere + ':' + p.env.PATH }
  p.ok('browser', 'up', p.id, '--yes')
  writeFileSync(p.dir + '/rex.json', JSON.stringify({ sessionId: 'session:r1', windowId: 'window:w1' }), { mode: 0o600 })

  const firstDown = spawnSync(process.execPath, [join(__dirname, '../dist/cli.js'), 'down', p.id], {
    cwd: elsewhere, env, encoding: 'utf8'
  })
  assert.equal(firstDown.status, 1)
  assert(existsSync(p.dir + '/rex.json'))
  assert(!existsSync(rexCalls))

  p.write('Makefile', '.PHONY: bad\nbad:\n\t@true\n')
  const retryDown = spawnSync(process.execPath, [join(__dirname, '../dist/cli.js'), 'down', p.id], {
    cwd: elsewhere, env, encoding: 'utf8'
  })
  assert.equal(retryDown.status, 0, retryDown.stderr)
  assert(!existsSync(p.dir))
  const calls = readFileSync(rexCalls, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert(calls.some(args => args[0] === 'kill' && args[1] === 'session:r1'))
})

test('renderPanel shows Vite-style status, shortcuts, confirmation, and feedback', () => {
  const { renderPanel } = require('../dist/panel')
  const base = renderPanel({
    id: 'demo',
    status: 'running',
    units: { server: 'active', browser: 'active' },
    browserHeadless: true,
    readyMs: 789.4,
    url: 'http://127.0.0.1:4000',
    root: '/tmp/my-app',
    hasCli: true
  }, false)
  assert.match(base, /^STACK demo  ready in 789 ms$/m)
  assert.match(base, /^→  Local:    http:\/\/127\.0\.0\.1:4000$/m)
  assert.match(base, /^→  Project:  \/tmp\/my-app$/m)
  assert.match(base, /^→  Units:    server, browser \(headless\)$/m)
  assert.match(base, /^o open browser  ·  t terminal  ·  s smoke  ·  d stop$/m)

  const confirm = renderPanel({
    id: 'demo',
    status: 'running',
    units: { server: 'active' },
    url: null,
    root: null,
    hasCli: false,
    confirmStop: true
  }, false)
  assert(!confirm.includes('t terminal'))
  assert.match(confirm, /stop demo\? press y to confirm, n to cancel/)

  const feedback = renderPanel({
    id: 'demo',
    status: 'running',
    units: { server: 'active', browser: 'active' },
    url: null,
    root: null,
    hasCli: false,
    feedback: { time: '09:30:00', text: 'smoke passed', kind: 'ok' }
  }, false)
  assert.match(feedback, /^09:30:00 \[stack\] smoke passed$/m)
})

test('user config (~/.config/stack/config.toml) and STACK_REX control opt-in Rex on up and default log-format', t => {
  const { loadUserConfig, resolveRexOption } = require('../dist/config')
  const p = project(t)
  const elsewhere = mkdtempSync(join(__dirname, 'elsewhere-'))
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }))

  copyFileSync(join(__dirname, 'fixtures/app.cjs'), p.cwd + '/app.cjs')
  p.write('Makefile', '.PHONY: serve login smoke\nserve login smoke:\n\t@node app.cjs $@\n')

  const callsFile = join(elsewhere, 'rex-calls.jsonl')
  writeFileSync(join(elsewhere, 'rex'), `#!/usr/bin/env node
const { appendFileSync } = require('node:fs')
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(args) + '\\n')
if (args[0] === 'ls') console.log(JSON.stringify({ sessions: [] }))
else if (args[0] === 'new') console.log(JSON.stringify({ session_id: 'session:up-1', initial_windows: [{ window_id: 'window:up-1', block_ids: ['block:up-1'] }] }))
else if (args[0] === 'window' && args[1] === 'ls') console.log(JSON.stringify({ session_id: 'session:up-1', windows: [{ window_id: 'window:up-1' }] }))
else if (args[0] === 'split') console.log(JSON.stringify({ block_ids: ['block:up-2'] }))
else console.log('ok')
`, { mode: 0o700 })

  const configDir = join(p.cwd, 'xdg-config', 'stack')
  execFileSync('mkdir', ['-p', configDir])
  writeFileSync(join(configDir, 'config.toml'), 'rex = true\nlog-format = "json"\nunknown-future-key = 1\n')
  writeFileSync(join(p.cwd, 'user-config.toml'), 'rex = true\nlog-format = "json"\nunknown-future-key = 1\n')

  const savedConfig = process.env.STACK_CONFIG
  const savedXdg = process.env.XDG_CONFIG_HOME
  const savedRex = process.env.STACK_REX
  const savedHeadless = process.env.STACK_HEADLESS
  try {
    delete process.env.STACK_CONFIG
    process.env.XDG_CONFIG_HOME = join(p.cwd, 'xdg-config')
    delete process.env.STACK_REX
    delete process.env.STACK_HEADLESS
    assert.deepEqual(loadUserConfig(), { rex: true, 'log-format': 'json' })
    assert.deepEqual(resolveRexOption(false, false), { enabled: true, explicit: false })
    assert.deepEqual(resolveRexOption(false, true), { enabled: false, explicit: true })
    process.env.STACK_HEADLESS = '1'
    assert.deepEqual(resolveRexOption(false, false), { enabled: false, explicit: false })
    process.env.STACK_REX = '1'
    assert.deepEqual(resolveRexOption(false, false), { enabled: true, explicit: true })
    process.env.STACK_REX = '0'
    assert.deepEqual(resolveRexOption(false, false), { enabled: false, explicit: true })
    assert.deepEqual(resolveRexOption(true, false), { enabled: true, explicit: true })
    assert.throws(() => resolveRexOption(true, true), /Cannot combine --rex and --no-rex/)
    process.env.STACK_REX = 'maybe'
    assert.throws(() => resolveRexOption(false, false), /STACK_REX must be/)
  } finally {
    if (savedConfig === undefined) delete process.env.STACK_CONFIG; else process.env.STACK_CONFIG = savedConfig
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdg
    if (savedRex === undefined) delete process.env.STACK_REX; else process.env.STACK_REX = savedRex
    if (savedHeadless === undefined) delete process.env.STACK_HEADLESS; else process.env.STACK_HEADLESS = savedHeadless
  }

  const rexEnv = { ...p.env, PATH: elsewhere + ':' + p.env.PATH, STACK_REX: '1' }
  const upRes = spawnSync(process.execPath, [join(__dirname, '../dist/cli.js'), 'browser', 'up', p.id, '--yes'], {
    cwd: p.cwd, env: rexEnv, encoding: 'utf8'
  })
  assert.equal(upRes.status, 0, upRes.stderr)
  assert.match(upRes.stdout, new RegExp(`rex session ready: stack-apps / ${p.id}`))
  assert.match(upRes.stdout, new RegExp(`browser ready ${p.id}`))

  const logsFromConfig = spawnSync(process.execPath, [join(__dirname, '../dist/cli.js'), 'logs', '--bootstrap', p.id], {
    cwd: elsewhere, env: p.env, encoding: 'utf8'
  })
  assert.equal(logsFromConfig.status, 0, logsFromConfig.stderr)
  const parsed = logsFromConfig.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert(parsed.some(event => event.message === 'setup ready'))

  const calls = readFileSync(callsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert(calls.some(args => args[0] === 'new' && args[1] === 'stack-apps'))
  const splitCalls = calls.filter(args => args[0] === 'split')
  assert(splitCalls.every(args => args.includes('--log-format') && args.includes('json')))

  spawnSync(process.execPath, [join(__dirname, '../dist/cli.js'), 'down', p.id], { cwd: elsewhere, env: rexEnv })
})

test('down without the marker stops the units and Docker resources but keeps the unowned directory', t => {
  if (spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0) {
    return t.skip('Docker CLI or daemon unavailable')
  }
  const p = project(t)
  copyFileSync(join(__dirname, 'fixtures/app.cjs'), p.cwd + '/app.cjs')
  fakeSsh(p)
  p.write('Makefile', 'serve:\n\tnode app.cjs serve\nsmoke:\n\ttrue\n')
  p.write('.stack.toml', '[targets.win]\nkind = "ssh"\nhost = "win"\ntunnel-port = 18080\n')
  p.ok('up', p.id, '--yes', '--target', 'win')
  addDockerResources(t, p)
  assert(p.active('tunnel'))
  rmSync(p.dir + '/.stack')
  try {
    assert.equal(p.fails('down', p.id), `stack: Stopped the units and removed the Docker resources of ${p.id}, ` +
      `but kept ${p.dir} because it has no .stack marker. Check it and remove it\n`)
    assert(!p.active('tunnel'))
    assert(!p.active('server'))
    for (const kind of ['container', 'network', 'volume']) {
      assert.equal(docker(kind, 'ls', kind === 'container' ? '-aq' : '-q', '--filter', 'label=stack.id=' + p.id), '')
    }
    assert(existsSync(p.dir + '/url'))
    assert(existsSync(p.dir + '/ready'))
  } finally {
    rmSync(p.dir, { recursive: true, force: true })
  }
})

test('down without the marker reports a failed unit stop before the kept directory', t => {
  const p = project(t)
  copyFileSync(join(__dirname, 'fixtures/app.cjs'), p.cwd + '/app.cjs')
  p.write('Makefile', 'serve:\n\tnode app.cjs serve\nsmoke:\n\ttrue\n')
  p.ok('up', p.id, '--yes')
  rmSync(p.dir + '/.stack')
  fakeTool(p, 'systemctl', `[ "$2" = stop ] && exit 1
PATH=\${PATH#*:} exec systemctl "$@"
`)
  try {
    assert.equal(p.fails('down', p.id),
      `stack: systemctl --user failed\nKept ${p.dir} because it has no .stack marker. Check it and remove it\n`)
    assert(p.active('server'))
    assert(existsSync(p.dir + '/url'))
  } finally {
    rmSync(p.cwd + '/systemctl')
    p.env.PATH = p.env.PATH.slice(p.cwd.length + 1)
    assert.match(p.fails('down', p.id), /^stack: Stopped the units and removed the Docker resources/)
    rmSync(p.dir, { recursive: true, force: true })
  }
  assert(!p.active('server'))
})

test('watchPages closes a persistent Playwright context when the last page closes', async () => {
  const { chromium } = require('playwright-core')
  const { watchPages } = require('../dist/window')
  const profile = mkdtempSync(join(__dirname, 'pw-profile-'))
  try {
    const context = await chromium.launchPersistentContext(profile, { headless: true })
    const closed = new Promise(resolve => context.once('close', () => resolve(true)))
    watchPages(context, 50)
    const page = context.pages()[0] || await context.newPage()
    await page.close()
    const result = await Promise.race([
      closed,
      new Promise(resolve => setTimeout(() => resolve(false), 3000))
    ])
    if (!result) await context.close()
    assert.equal(result, true, 'expected persistent context to close after its last page closed')
  } finally {
    rmSync(profile, { recursive: true, force: true })
  }
})

test('focusWindow focuses a matching Hyprland window, reports missing when absent, and unitHasEnv detects STACK_HEADLESS', t => {
  const { focusWindow, unitHasEnv } = require('../dist/services')
  const p = project(t)
  const bin = mkdtempSync(join(__dirname, 'hypr-bin-'))
  const logFile = join(bin, 'hypr-calls.log')
  const modeFile = join(bin, 'mode')
  t.after(() => rmSync(bin, { recursive: true, force: true }))

  copyFileSync(join(__dirname, 'fixtures/app.cjs'), p.cwd + '/app.cjs')
  p.write('Makefile', 'serve login smoke:\n\tnode app.cjs $@\n')
  p.ok('browser', 'up', p.id, '--yes')

  const mainPid = Number(execFileSync('systemctl', ['--user', 'show', '-p', 'MainPID', '--value', `stack-${p.id}-browser.service`], { encoding: 'utf8' }).trim())
  assert(mainPid > 0)

  writeFileSync(join(bin, 'hyprctl'), `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require('node:fs')
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n')
const mode = readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim()
if (args[0] === 'clients') {
  if (mode === 'missing') console.log('[]')
  else console.log(JSON.stringify([{ address: '0xdeadbeef', pid: ${mainPid} }]))
} else if (args[0] === 'dispatch') {
  if (mode === 'present') console.log('ok')
  else if (mode === 'legacy') console.log(args[1] === 'focuswindow' ? 'ok' : 'Invalid dispatcher')
  else if (mode === 'gone') console.log('warning: window not found')
}
`)
  chmodSync(join(bin, 'hyprctl'), 0o700)

  const savedPath = process.env.PATH
  const savedSig = process.env.HYPRLAND_INSTANCE_SIGNATURE
  const savedId = process.env.STACK_ID
  process.env.PATH = bin + ':' + savedPath
  process.env.HYPRLAND_INSTANCE_SIGNATURE = 'test-sig'
  process.env.STACK_ID = p.id
  try {
    assert.equal(unitHasEnv('browser', 'STACK_HEADLESS=1'), true)
    writeFileSync(modeFile, 'present')
    assert.equal(focusWindow('browser'), 'focused')
    const calls = readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert(calls.some(args => args[0] === 'dispatch' && args[1].includes('hl.dsp.focus') && args[1].includes('address:0xdeadbeef')))

    writeFileSync(modeFile, 'legacy')
    assert.equal(focusWindow('browser'), 'focused')
    const legacyCalls = readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert(legacyCalls.some(args => args[0] === 'dispatch' && args[1] === 'focuswindow' && args[2] === 'address:0xdeadbeef'))

    writeFileSync(modeFile, 'gone')
    assert.equal(focusWindow('browser'), 'unknown')

    writeFileSync(modeFile, 'missing')
    assert.equal(focusWindow('browser'), 'missing')
  } finally {
    process.env.PATH = savedPath
    if (savedSig === undefined) delete process.env.HYPRLAND_INSTANCE_SIGNATURE
    else process.env.HYPRLAND_INSTANCE_SIGNATURE = savedSig
    if (savedId === undefined) delete process.env.STACK_ID
    else process.env.STACK_ID = savedId
  }
})

test('rex attach, rex and attach rex open or focus the Rex panel from any directory', t => {
  const p = project(t)
  const elsewhere = mkdtempSync(join(__dirname, 'elsewhere-'))
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }))
  copyFileSync(join(__dirname, 'fixtures/app.cjs'), p.cwd + '/app.cjs')
  p.write('Makefile', 'serve login smoke:\n\tnode app.cjs $@\n')
  p.ok('browser', 'up', p.id, '--yes')

  const { callsFile, stateFile } = fakeRex(elsewhere)
  const rexEnv = { ...p.env, PATH: elsewhere + ':' + p.env.PATH }
  const runRexCmd = (...args) => spawnSync(process.execPath, [join(__dirname, '../dist/cli.js'), ...args], {
    cwd: elsewhere, env: rexEnv, encoding: 'utf8'
  })

  const created = runRexCmd('rex', 'attach', p.id, '--log-format', 'json', '-n', '20')
  assert.equal(created.status, 0, created.stderr)
  assert.match(created.stdout, /rex session ready: stack-apps/)

  const focusedViaAttach = runRexCmd('attach', 'rex', p.id)
  assert.equal(focusedViaAttach.status, 0, focusedViaAttach.stderr)
  assert.match(focusedViaAttach.stdout, /rex window already open: stack-apps/)

  const focusedViaShort = runRexCmd('rex', p.id)
  assert.equal(focusedViaShort.status, 0, focusedViaShort.stderr)
  assert.match(focusedViaShort.stdout, /rex window already open: stack-apps/)

  const browserAttachAlias = runRexCmd('attach', 'browser', p.id)
  assert.equal(browserAttachAlias.status, 0, browserAttachAlias.stderr)
  assert.match(browserAttachAlias.stdout, new RegExp(`browser already running ${p.id}`))

  const calls = readFileSync(callsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line).args)
  const splitCalls = calls.filter(args => args[0] === 'split')
  assert.equal(splitCalls.length, 2)
  assert(splitCalls.every(args => args.includes('--log-format') && args.includes('json') && args.includes('-n') && args.includes('20')))
  assert.equal(calls.filter(args => args[0] === 'window' && args[1] === 'focus').length, 2)
})

test('smoke runs from any directory, up reports conflicting checkout, -C/--cwd targets checkout, and down warns when checkout is gone', t => {
  const a = project(t)
  const b = project(t)
  const elsewhere = mkdtempSync(join(__dirname, 'elsewhere-'))
  const file = join(elsewhere, 'not-a-dir')
  writeFileSync(file, 'hello')
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }))
  const runIn = (dir, env, ...args) => spawnSync(process.execPath, [join(__dirname, '../dist/cli.js'), ...args], {
    cwd: dir, env, encoding: 'utf8'
  })

  copyFileSync(join(__dirname, 'fixtures/app.cjs'), a.cwd + '/app.cjs')
  a.write('Makefile', '.PHONY: serve login smoke down fail\nserve login smoke down:\n\tnode app.cjs $@\nfail:\n\tfalse\n')
  b.write('Makefile', 'serve login smoke:\n\ttouch called\n')

  const tasksShort = runIn(elsewhere, a.env, '-C', a.cwd, 'tasks')
  assert.equal(tasksShort.status, 0, tasksShort.stderr)
  assert.match(tasksShort.stdout, /serve -> make:serve/)
  const tasksLong = runIn(elsewhere, a.env, 'tasks', '--cwd', a.cwd)
  assert.equal(tasksLong.status, 0, tasksLong.stderr)
  assert.match(tasksLong.stdout, /serve -> make:serve/)

  const started = runIn(elsewhere, a.env, '-C', a.cwd, 'browser', 'up', a.id, '--yes', '--down', 'make:down')
  assert.equal(started.status, 0, started.stderr)
  assert.match(started.stdout, /browser ready/)

  const smoked = runIn(elsewhere, a.env, 'smoke', a.id)
  assert.equal(smoked.status, 0, smoked.stderr)
  assert.match(smoked.stdout, /smoke passed/)
  const smokeFail = runIn(elsewhere, a.env, 'smoke', a.id, '--smoke', 'make:fail')
  assert.equal(smokeFail.status, 1)
  assert.match(smokeFail.stderr, /smoke \(make:fail\) failed/)

  const conflict = runIn(b.cwd, a.env, 'browser', 'up', a.id, '--yes')
  assert.equal(conflict.status, 1)
  assert(conflict.stderr.includes(a.cwd))
  assert(conflict.stderr.includes(`stack browser attach ${a.id}`))
  assert(conflict.stderr.includes(`stack down ${a.id}`))
  assert(a.active('server'))
  assert(!existsSync(b.cwd + '/called'))

  for (const args of [
    ['-C', a.cwd, 'browser', 'attach', a.id],
    ['--cwd', a.cwd, 'open', a.id],
    ['-C', a.cwd, 'rex', 'attach', a.id],
    ['--cwd', a.cwd, 'smoke', a.id],
    ['-C', a.cwd, 'down', a.id],
    ['-C', a.cwd, 'logs', a.id],
    ['-C', a.cwd, 'list']
  ]) {
    const rejected = runIn(elsewhere, a.env, ...args)
    assert.equal(rejected.status, 1)
    assert.match(rejected.stderr, /--cwd is only supported for up and tasks/)
  }

  assert.match(runIn(elsewhere, a.env, '-C', join(elsewhere, 'missing'), 'tasks').stderr, /Project directory not found/)
  assert.match(runIn(elsewhere, a.env, '-C', file, 'tasks').stderr, /Project path is not a directory/)
  assert.match(runIn(elsewhere, a.env, '-C', '', 'tasks').stderr, /Expected a directory path for --cwd/)

  rmSync(a.cwd, { recursive: true, force: true })
  for (const args of [['browser', 'attach', a.id], ['smoke', a.id]]) {
    const gone = runIn(elsewhere, a.env, ...args)
    assert.equal(gone.status, 1)
    assert(gone.stderr.includes(`Project directory not found: ${a.cwd}`))
    assert(gone.stderr.includes(`stack down ${a.id}`))
  }

  const down = runIn(elsewhere, a.env, 'down', a.id)
  assert.equal(down.status, 0, down.stderr)
  assert.match(down.stderr, /skipping down \(make:down\): project directory not found/)
  assert(!a.active('server'))
  assert(!existsSync(a.dir))
})

test('up reports owning checkout before headless or target checks, and down keeps state on EACCES', t => {
  const a = project(t)
  const b = project(t)
  const parent = mkdtempSync(join(__dirname, 'locked-'))
  const nested = join(parent, 'checkout')
  t.after(() => {
    chmodSync(parent, 0o700)
    rmSync(parent, { recursive: true, force: true })
  })
  const runIn = (dir, env, ...args) => spawnSync(process.execPath, [join(__dirname, '../dist/cli.js'), ...args], {
    cwd: dir, env, encoding: 'utf8'
  })

  copyFileSync(join(__dirname, 'fixtures/app.cjs'), a.cwd + '/app.cjs')
  a.write('Makefile', 'serve:\n\tnode app.cjs serve\nsmoke:\n\ttrue\n')
  b.write('Makefile', 'serve login smoke:\n\ttouch called\n')
  a.ok('up', a.id, '--yes')

  const browserConflict = runIn(b.cwd, a.env, 'browser', 'up', a.id, '--yes')
  assert.equal(browserConflict.status, 1)
  assert(browserConflict.stderr.includes(a.cwd))
  assert(!browserConflict.stderr.includes('attach'))

  const targetConflict = runIn(b.cwd, a.env, 'up', a.id, '--yes', '--target', 'win')
  assert.equal(targetConflict.status, 1)
  assert(targetConflict.stderr.includes(a.cwd))
  assert(a.active('server'))
  assert(!existsSync(b.cwd + '/called'))
  a.ok('down', a.id)

  const c = project(t)
  execFileSync('mkdir', ['-p', nested])
  copyFileSync(join(__dirname, 'fixtures/app.cjs'), nested + '/app.cjs')
  writeFileSync(join(nested, 'Makefile'), 'serve:\n\tnode app.cjs serve\nsmoke down:\n\ttrue\n')
  const started = runIn(nested, c.env, 'up', c.id, '--yes', '--down', 'make:down')
  assert.equal(started.status, 0, started.stderr)
  chmodSync(parent, 0o000)
  try {
    const blocked = runIn(b.cwd, c.env, 'down', c.id)
    assert.equal(blocked.status, 1)
    assert.match(blocked.stderr, /EACCES/)
    assert(existsSync(c.dir + '/.stack'))
  } finally {
    chmodSync(parent, 0o700)
  }
  const retried = runIn(b.cwd, c.env, 'down', c.id)
  assert.equal(retried.status, 0, retried.stderr)
  assert(!existsSync(c.dir))
})
