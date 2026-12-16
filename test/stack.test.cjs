const assert = require('node:assert/strict')
const { execFileSync, spawnSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { chmodSync, copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs')
const { basename, join } = require('node:path')
const { test } = require('node:test')

function project(t) {
  const cwd = mkdtempSync(join(__dirname, 'project-'))
  const id = 'stack-project-' + randomUUID()
  const dir = join(process.env.XDG_RUNTIME_DIR, 'stack', id)
  const env = { ...process.env, STACK_HEADLESS: '1', TMPDIR: cwd,
    MISE_STATE_DIR: cwd + '/state', MISE_CONFIG_DIR: cwd + '/config',
    MISE_CACHE_DIR: cwd + '/cache', MISE_DATA_DIR: cwd + '/data' }
  delete env.MISE_TRUSTED_CONFIG_PATHS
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
    assert.match(help, /--yes\b/)
    assert.match(help, /--url-timeout <seconds>/)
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

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: 'pipe' }).trim()

function dockerProject(t) {
  if (spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0) {
    return t.skip('Docker CLI or daemon unavailable')
  }
  const p = project(t)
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
  return p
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
