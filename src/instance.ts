import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync
} from 'node:fs'
import { connect, createServer } from 'node:net'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { StringDecoder } from 'node:string_decoder'
import { setTimeout as delay } from 'node:timers/promises'
import { browserTmp, hostFor, read } from './helper'
import {
  createLineFormatter, isLogEvent, makeRecord, parseStructuredLine, roundMs,
  type LogFormat, type LogLevel
} from './logfmt'
import { runCommandsPanel } from './panel'
import {
  active, checkSecrets, checkUnused, focusWindow, hasAnyUnit, listUnits, probe, removeDockerResources, serviceOrder, start,
  stopService, stopServices, streamCommand, streamJournal, unitHasEnv, waitFor, type Service, type Window
} from './services'
import { checkForwardings, checkTarget, configCommand, targetEnv, tunnelCommand, tunnelSpec, type Target } from './targets'
import {
  command, confirmServe, discover, optionalRoles, runTask, TaskFailure,
  type Flags, type Label, type Role, type Tasks
} from './tasks'
import { cliConfig } from './window'

const idPattern = /^[a-z0-9][a-z0-9-]{0,49}$/
const roleLogNames = ['build.log', 'login.log', 'cli.log', 'smoke.log', 'down.log', 'target-smoke.log', 'target-down.log']
const reservedLogs = new Set(['server.log', 'tunnel.log', 'browser.log', 'terminal.log', 'bootstrap.log', 'commands.log', ...roleLogNames])
const rexSessionLabel = 'stack-apps'

function runtimeBase() {
  const runtime = process.env.XDG_RUNTIME_DIR
  if (!runtime || !isAbsolute(runtime)) throw new Error('Expected XDG_RUNTIME_DIR')
  return join(runtime, 'stack')
}

export function instance(id: string) {
  if (!idPattern.test(id)) throw new Error('Expected a lowercase instance ID')
  const dir = join(runtimeBase(), id)
  const home = join(dir, 'home')
  Object.assign(process.env, {
    STACK_ID: id, STACK_DIR: dir, STACK_HOME: home, STACK_LOGIN_HELPER: require.resolve('./helper')
  })
  return { id, dir, home, marker: dir + '/.stack', ready: dir + '/ready', url: dir + '/url' }
}

type Instance = ReturnType<typeof instance>
type Marker = { id: string, dir: string, root: string, tasks: Tasks, optionalMapped?: boolean, mode?: 'headless', target?: Target, targetUrl?: string }

export async function withLock(t: Instance, action: () => Promise<void>) {
  const lock = createServer()
  lock.listen('\0stack-' + process.getuid!() + '-' + t.id)
  try {
    await once(lock, 'listening')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') throw new Error('Setup already running for ' + t.id)
    throw error
  }
  try {
    await action()
  } finally {
    lock.close()
  }
}

function load(t: Instance) {
  if (realpathSync(t.dir) !== t.dir || !lstatSync(t.marker, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('Unowned instance directory')
  }
  let info: Marker
  try {
    info = JSON.parse(readFileSync(t.marker, 'utf8'))
  } catch {
    throw new Error('Invalid instance marker')
  }
  if (info.id !== t.id || info.dir !== t.dir || typeof info.root !== 'string' || !isAbsolute(info.root) || !info.tasks) {
    throw new Error('Wrong instance marker')
  }
  if (!info.optionalMapped) for (const role of optionalRoles) delete info.tasks[role]
  process.env.TMPDIR = t.dir
  return info
}

function record(t: Instance, info: Marker) {
  writeFileSync(t.marker + '.tmp', JSON.stringify(info), { flag: 'wx' })
  renameSync(t.marker + '.tmp', t.marker)
}

function create(t: Instance, tasks: Tasks, headless: boolean) {
  const base = dirname(t.dir)
  mkdirSync(base, { recursive: true, mode: 0o700 })
  if (realpathSync(base) !== base) throw new Error('Linked instance directory')
  checkUnused()
  mkdirSync(t.dir, { mode: 0o700 })
  writeFileSync(t.marker, JSON.stringify({ id: t.id, dir: t.dir, root: process.cwd(), tasks, optionalMapped: true, ...(headless ? { mode: 'headless' } : {}) }), { flag: 'wx' })
  mkdirSync(t.home, { mode: 0o700 })
  process.env.TMPDIR = t.dir
}

function appendBootstrapRecord(dir: string, record: Record<string, unknown>) {
  if (realpathSync(dir) !== dir || (lstatSync(dir).mode & 0o777) !== 0o700) throw new Error('Invalid instance directory')
  const file = join(dir, 'bootstrap.log')
  const fd = openSync(file, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) throw new Error('Invalid bootstrap log')
    writeFileSync(fd, JSON.stringify(record) + '\n')
  } finally {
    closeSync(fd)
  }
}

function logBootstrap(
  t: Instance,
  level: LogLevel,
  target: string,
  message: string,
  fields: Record<string, unknown> = {}
) {
  appendBootstrapRecord(t.dir, makeRecord(level, target, message, { 'stack.id': t.id, ...fields }))
}

function logCapturedLine(t: Instance, target: string, fields: Record<string, unknown>, rawLine: string) {
  const parsed = parseStructuredLine(rawLine)
  if (parsed && isLogEvent(parsed)) {
    const merged: Record<string, unknown> = {
      timestamp: parsed.timestamp ?? new Date().toISOString(),
      level: String(parsed.level).toUpperCase(),
      target: parsed.target ?? target,
      message: parsed.message,
      'service.name': parsed['service.name'] ?? 'stack',
      ...parsed
    }
    if (merged['stack.id'] === undefined) merged['stack.id'] = t.id
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined && merged[key] === undefined) merged[key] = value
    }
    appendBootstrapRecord(t.dir, merged)
    return
  }
  logBootstrap(t, 'INFO', target, 'task output', { ...fields, line: rawLine })
}

async function runLoggedTask(t: Instance, role: Label, task: string, env: Record<string, string> = {}) {
  const started = performance.now()
  logBootstrap(t, 'INFO', 'stack::task', 'task started', { 'stack.role': role, 'stack.task': task })
  try {
    await runTask(role, task, env, (stream, line) => {
      logCapturedLine(t, 'stack::task', { 'stack.role': role, 'stack.stream': stream }, line)
    })
    logBootstrap(t, 'INFO', 'stack::task', 'task completed', {
      'stack.role': role,
      'stack.task': task,
      duration_ms: roundMs(performance.now() - started)
    })
  } catch (error) {
    logBootstrap(t, 'ERROR', 'stack::task', 'task failed', {
      'stack.role': role,
      'stack.task': task,
      duration_ms: roundMs(performance.now() - started),
      error: asError(error).message
    })
    throw error
  }
}

function mirrorServerStartupLogs(t: Instance) {
  const file = regularFile(t.dir, 'server.log')
  if (!file || file.size === 0) return
  const content = readFileSync(join(t.dir, file.name), 'utf8')
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trimEnd()
    if (line) logCapturedLine(t, 'stack::server', { 'stack.role': 'serve', 'stack.phase': 'startup' }, line)
  }
}

function writeCommandsLog(t: Instance, hasCli: boolean, liveUrl: string | null) {
  if (!existsSync(t.dir) || realpathSync(t.dir) !== t.dir || (lstatSync(t.dir).mode & 0o777) !== 0o700) return
  const lines = [
    `stack: ${t.id}`,
    `url: ${liveUrl ?? '-'}`,
    `open: stack open ${t.id}`,
    `attach: stack browser attach ${t.id}`,
    ...(hasCli ? [`cli: stack terminal attach ${t.id}`] : []),
    `rex: stack rex attach ${t.id}`,
    `smoke: stack smoke ${t.id}`,
    `stop: stack down ${t.id}`
  ]
  const file = join(t.dir, 'commands.log')
  const tmp = file + '.' + randomUUID()
  try {
    writeFileSync(tmp, lines.join('\n') + '\n', { mode: 0o600, flag: 'wx' })
    renameSync(tmp, file)
  } finally {
    rmSync(tmp, { force: true })
  }
}

function writePrivateJson(dir: string, name: string, value: unknown) {
  if (realpathSync(dir) !== dir || (lstatSync(dir).mode & 0o777) !== 0o700) throw new Error('Invalid instance directory')
  const file = join(dir, name)
  const tmp = file + '.' + randomUUID()
  try {
    writeFileSync(tmp, JSON.stringify(value) + '\n', { mode: 0o600, flag: 'wx' })
    renameSync(tmp, file)
  } finally {
    rmSync(tmp, { force: true })
  }
}

async function withRexLock<T>(action: () => T | Promise<T>): Promise<T> {
  const deadline = Date.now() + 5000
  while (true) {
    const lock = createServer()
    lock.listen('\0stack:' + process.getuid!() + ':rex')
    try {
      await once(lock, 'listening')
    } catch (error) {
      lock.close()
      if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE' && Date.now() < deadline) {
        await delay(50)
        continue
      }
      throw error
    }
    try {
      return await action()
    } finally {
      lock.close()
    }
  }
}

function isInstanceLocked(id: string) {
  return new Promise<boolean>(resolve => {
    const socket = connect('\0stack-' + process.getuid!() + '-' + id)
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => {
      socket.destroy()
      resolve(false)
    })
  })
}

function localRexEnv() {
  const env = { ...process.env }
  for (const key of ['REX_SERVER', 'REX_CLIENT', 'REX_SESSION', 'REX_WINDOW', 'REX_BLOCK']) delete env[key]
  return env
}

function runRex(...args: string[]) {
  const result = spawnSync('rex', args, { env: localRexEnv(), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  if (result.error) {
    if ((result.error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('rex CLI not found on PATH')
    throw result.error
  }
  if (result.status !== 0) throw new Error(result.stderr.trim() || `rex ${args[0]} failed`)
  return result.stdout.trim()
}

type RexMarker = { sessionId: string, windowId: string }

function readRexMarker(dir: string): RexMarker | undefined {
  try {
    const rexFile = regularFile(dir, 'rex.json')
    if (!rexFile) return
    const parsed = JSON.parse(readFileSync(join(dir, rexFile.name), 'utf8')) as {
      sessionId?: unknown
      windowId?: unknown
    }
    if (typeof parsed.sessionId === 'string' && typeof parsed.windowId === 'string' &&
        parsed.sessionId && parsed.windowId) {
      return { sessionId: parsed.sessionId, windowId: parsed.windowId }
    }
  } catch {}
}

async function stopRexWindow(id: string, marker: RexMarker | undefined) {
  if (!marker) return
  try {
    await withRexLock(() => {
      const listedSessions = spawnSync('rex', ['ls', '--json'], { env: localRexEnv(), encoding: 'utf8' })
      if (listedSessions.status !== 0) return
      const sessions = (JSON.parse(listedSessions.stdout) as { sessions?: { session_id: string, label?: string }[] }).sessions ?? []
      const ownedSession = sessions.find(session => session.session_id === marker.sessionId && session.label === rexSessionLabel)
      if (!ownedSession) return
      const listedWindows = spawnSync('rex', ['window', 'ls', '-s', ownedSession.session_id, '--json'], {
        env: localRexEnv(), encoding: 'utf8'
      })
      if (listedWindows.status !== 0) return
      const windows = (JSON.parse(listedWindows.stdout) as { windows?: { window_id: string, label?: string }[] }).windows ?? []
      const ownedWindow = windows.find(window => window.window_id === marker.windowId && window.label === id)
      if (!ownedWindow) return
      const remaining = windows.filter(window => window.window_id !== ownedWindow.window_id)
      if (remaining.length) {
        spawnSync('rex', ['window', 'close', '-s', ownedSession.session_id, ownedWindow.window_id], { env: localRexEnv(), stdio: 'ignore' })
      } else {
        spawnSync('rex', ['kill', ownedSession.session_id], { env: localRexEnv(), stdio: 'ignore' })
      }
    })
  } catch {}
}

export async function down(t: Instance, keepLog?: string) {
  let failure: Error | undefined
  let rexMarker: RexMarker | undefined
  if (existsSync(t.dir) && realpathSync(t.dir) === t.dir && lstatSync(t.marker, { throwIfNoEntry: false })?.isFile()) {
    try {
      load(t)
      rexMarker = readRexMarker(t.dir)
    } catch {}
  }
  try {
    stopServices()
    removeDockerResources()
  } catch (error) {
    failure = asError(error)
  }
  try {
    try {
      if (existsSync(t.dir)) {
        if (realpathSync(t.dir) === t.dir && !lstatSync(t.marker, { throwIfNoEntry: false })) {
          throw new Error(failure
            ? `Kept ${t.dir} because it has no .stack marker. Check it and remove it`
            : `Stopped the units and removed the Docker resources of ${t.id}, but kept ${t.dir} because it has no .stack marker. Check it and remove it`)
        }
        await cleanup(t, load(t), lstatSync(t.marker).ino, keepLog)
      }
    } finally {
      if (!existsSync(t.dir) || !regularFile(t.dir, 'rex.json')) await stopRexWindow(t.id, rexMarker)
    }
  } catch (error) {
    if (!failure) throw error
    failure = new Error(`${failure.message}\n${asError(error).message}`)
  }
  if (failure) throw failure
}

function isDirectory(path: string) {
  try {
    return statSync(path).isDirectory()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    throw error
  }
}

export function enterDirectory(dir: string, id?: string) {
  if (!dir) throw new Error('Expected a directory path for --cwd')
  const target = resolve(dir)
  const hint = id ? ` (run "stack down ${id}" to clean up)` : ''
  let stat
  try {
    stat = statSync(target)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new Error(`Project directory not found: ${target}${hint}`)
    throw error
  }
  if (!stat.isDirectory()) throw new Error(`Project path is not a directory: ${target}${hint}`)
  process.chdir(target)
}

function asError(error: unknown) {
  return error instanceof Error ? error : new Error(String(error))
}

async function cleanup(t: Instance, info: ReturnType<typeof load>, inode: number, keepLog?: string) {
  let failure: Error | undefined
  const keep = [keepLog]
  const rootExists = isDirectory(info.root)
  const attempt = async (log: string, action: () => unknown) => {
    const retry = existsSync(join(t.dir, log))
    try {
      await action()
    } catch (error) {
      const next = asError(error)
      if (error instanceof TaskFailure) keep.push(error.log)
      if (retry) next.message += `\nFix the task or remove ${t.dir}`
      failure = failure ? new Error(`${failure.message}\n${next.message}`) : next
    }
  }
  const { target } = info
  if (info.tasks.down) {
    if (rootExists) {
      await attempt('down.log', () => {
        process.chdir(info.root)
        return runTask('down', info.tasks.down!)
      })
    } else {
      console.error(`stack: skipping down (${info.tasks.down}): project directory not found: ${info.root}`)
    }
  }
  if (target?.down) {
    if (rootExists) {
      await attempt('target-down.log', () => {
        process.chdir(info.root)
        return runTask('target-down', target.down!, targetEnv(target, info.targetUrl))
      })
    } else {
      console.error(`stack: skipping target-down (${target.down}): project directory not found: ${info.root}`)
    }
  }
  if (load(t).root !== info.root || lstatSync(t.marker).ino !== inode) throw new Error('Instance changed')
  rmSync(browserTmp(), { recursive: true, force: true })
  const remove = (path: string) => rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  if (!keepLog && !failure) return remove(t.dir)
  if (failure && regularFile(t.dir, 'rex.json')) keep.push(join(t.dir, 'rex.json'))
  for (const name of readdirSync(t.dir)) {
    const path = join(t.dir, name)
    if (!keep.includes(path) && path !== t.marker) remove(path)
  }
  if (failure) throw failure
  if (info.tasks.down || target) record(t, { ...info, tasks: {}, target: undefined, targetUrl: undefined })
}

function ready(t: Instance) {
  return existsSync(t.ready) && active('server')
}

function checkTunnel(t: Instance, info: Marker) {
  if (info.target?.tunnelPort && !active('tunnel')) throw new Error(`SSH tunnel stopped. Run stack down ${t.id} and set it up again`)
}

export async function smoke(t: Instance, flags: Flags) {
  const current = existsSync(t.dir) ? load(t) : undefined
  if (!current || !ready(t)) throw new Error('Instance not ready')
  enterDirectory(current.root, t.id)
  const { tasks } = discover({ ...current.tasks, ...flags }, current.mode === 'headless')
  const browser = current.mode !== 'headless' || existsSync(join(t.dir, 'browser.json'))
  const state = browser ? read().state : undefined
  checkTunnel(t, current)
  await runLoggedTask(t, 'smoke', tasks.smoke!)
  if (current.target?.smoke) {
    checkTunnel(t, current)
    await runLoggedTask(t, 'target-smoke', current.target.smoke, targetEnv(current.target, current.targetUrl))
  }
  if (state) checkSecrets(state)
  console.log('smoke passed')
}

function isBrowserHeadless(dir: string) {
  const file = join(dir, 'visible')
  try {
    if (existsSync(file) && readFileSync(file, 'utf8').trim() === 'headless') return true
  } catch {}
  return unitHasEnv('browser', 'STACK_HEADLESS=1')
}

async function open(t: Instance, window: Window) {
  const file = window === 'browser' ? t.dir + '/visible' : t.home + '/cli.ready'
  let running = active(window)
  let focused = false
  if (running && window === 'browser' && process.env.STACK_HEADLESS !== '1') {
    if (isBrowserHeadless(t.dir)) {
      stopService('browser')
      running = false
    } else {
      const state = focusWindow('browser')
      if (state === 'missing') {
        stopService('browser')
        running = false
      } else if (state === 'focused') {
        focused = true
      }
    }
  } else if (running && window === 'terminal' && process.env.STACK_HEADLESS !== '1') {
    if (focusWindow('terminal') === 'focused') focused = true
  }
  const started = performance.now()
  if (!running) {
    logBootstrap(t, 'INFO', 'stack::window', 'window starting', { 'stack.window': window })
    rmSync(file, { force: true })
    start(window, [process.execPath, require.resolve('./window'), window])
  }
  await waitFor(file, window, window + ' did not become ready')
  logBootstrap(t, 'INFO', 'stack::window', running ? (focused ? 'window focused' : 'window attached') : 'window ready', {
    'stack.window': window,
    ...(running ? {} : { duration_ms: roundMs(performance.now() - started) })
  })
  console.log(window + (running ? (focused ? ' focused ' : ' already running ') : ' ready ') + t.id)
}

const tunnelEnv = ['SSH_AUTH_SOCK']

function checkTunnelConfig(host: string, port: number, url: string) {
  let config
  try {
    config = probe(configCommand(host, port, url), { env: tunnelEnv })
  } catch {
    throw new Error(`Could not read the SSH config for ${host}`)
  }
  checkForwardings(host, config, tunnelSpec(url, port).config)
}

function startTunnel(host: string, port: number, url: string) {
  try {
    start('tunnel', tunnelCommand(host, port, url), { type: 'forking', env: tunnelEnv })
  } catch {
    throw new Error(`Could not forward port ${port} on ${host} over SSH. Check that the host is reachable and the port is free there`)
  }
  if (!active('tunnel')) throw new Error(`SSH tunnel to ${host} stopped`)
  console.log(`forwarding ${tunnelSpec(url, port).url} on ${host}`)
}

function checkInterrupted() {
  if (process.exitCode) throw new Error('Setup interrupted')
}

async function setup(
  t: Instance,
  window: Window | undefined,
  { tasks, list, urlTimeout, target }: ReturnType<typeof discover>,
  rex?: { enabled: boolean, explicit: boolean, format: LogFormat }
) {
  const interrupt = (signal: string) => {
    process.exitCode = signal === 'SIGINT' ? 130 : 143
  }
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  const setupStarted = performance.now()
  try {
    logBootstrap(t, 'INFO', 'stack::bootstrap', 'setup started', { 'stack.root': process.cwd() })
    if (rex?.enabled) {
      writeCommandsLog(t, !!tasks.cli, null)
      const serverLog = join(t.dir, 'server.log')
      if (!existsSync(serverLog)) writeFileSync(serverLog, '', { mode: 0o600 })
      try {
        await openRexLogs(t, load(t), { format: rex.format })
      } catch (error) {
        if (rex.explicit) throw error
        console.error('stack:', asError(error).message + '; continuing without Rex panel')
      }
    }
    if (tasks.build) await runLoggedTask(t, 'build', tasks.build)
    checkInterrupted()
    const serverStarted = performance.now()
    logBootstrap(t, 'INFO', 'stack::server', 'server starting', { 'stack.task': tasks.serve })
    start('server', command(tasks.serve!))
    const duration = urlTimeout === 1 ? '1 second' : urlTimeout + ' seconds'
    await waitFor(t.url, 'server', `${tasks.serve} did not write $STACK_DIR/url within ${duration}\n${list}`, urlTimeout)
    const liveUrl = readFileSync(t.url, 'utf8').trim()
    hostFor(liveUrl)
    mirrorServerStartupLogs(t)
    logBootstrap(t, 'INFO', 'stack::server', 'server ready', {
      'stack.task': tasks.serve,
      'stack.url': liveUrl,
      duration_ms: roundMs(performance.now() - serverStarted)
    })
    checkInterrupted()
    if (tasks.login) {
      await runLoggedTask(t, 'login', tasks.login)
      read()
    }
    if (tasks.cli) {
      await runLoggedTask(t, 'cli', tasks.cli)
      cliConfig()
    }
    checkInterrupted()
    if (target) {
      if (target.tunnelPort) checkTunnelConfig(target.host, target.tunnelPort, liveUrl)
      checkTarget(target)
      targetEnv(target)
      const targetUrl = target.tunnelPort ? tunnelSpec(liveUrl, target.tunnelPort).url : undefined
      record(t, { ...load(t), target, ...(targetUrl ? { targetUrl } : {}) })
      if (target.tunnelPort) startTunnel(target.host, target.tunnelPort, liveUrl)
      checkInterrupted()
    }
    if (!active('server')) throw new Error('Server stopped during setup')
    writeFileSync(t.ready, '')
    writeCommandsLog(t, !!tasks.cli, liveUrl)
    logBootstrap(t, 'INFO', 'stack::bootstrap', 'setup ready', {
      'stack.url': liveUrl,
      duration_ms: roundMs(performance.now() - setupStarted)
    })
    if (window) await open(t, window)
    else console.log('ready ' + t.id)
    checkInterrupted()
  } catch (error) {
    try {
      await down(t, error instanceof TaskFailure ? error.log : undefined)
    } catch (cleanupError) {
      throw new Error(`${asError(error).message}\n${asError(cleanupError).message}`)
    }
    throw error
  } finally {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
  }
}

export async function launch(
  t: Instance,
  window: Window | undefined,
  attach: boolean,
  flags: Flags,
  yes: boolean,
  rex?: { enabled: boolean, explicit: boolean, format: LogFormat }
) {
  const current = existsSync(t.dir) ? load(t) : undefined
  const running = current && ready(t)
  if (!attach && current && current.root !== process.cwd()) {
    let rootOk = false
    try {
      rootOk = isDirectory(current.root)
    } catch {}
    const canAttach = running && rootOk && (
      (window === 'browser' && (current.mode !== 'headless' || existsSync(join(t.dir, 'browser.json')))) ||
      (window === 'terminal' && Boolean(current.tasks.cli))
    )
    const action = canAttach
      ? `Use "stack ${window} attach ${t.id}", "stack down ${t.id}", or choose another ID`
      : `Run "stack down ${t.id}" or choose another ID`
    throw new Error(`Instance ${t.id} belongs to ${current.root}. ${action}`)
  }
  if (running && flags.target !== undefined && flags.target !== current.target?.name) {
    throw new Error(`Run stack down ${t.id} before changing the target`)
  }
  if (running && window === 'browser' && current.mode === 'headless' && !existsSync(join(t.dir, 'browser.json'))) {
    throw new Error(`Instance ${t.id} is headless (started with stack up) and has no browser session. ` +
      `Run stack down ${t.id}, then stack browser up ${t.id}`)
  }
  if (attach) {
    if (running) {
      checkTunnel(t, current)
      enterDirectory(current.root, t.id)
      if (window === 'terminal' && !current.tasks.cli) {
        let hasCliTask = false
        try {
          hasCliTask = discover(current.tasks, current.mode === 'headless').hasCliTask
        } catch {}
        const hint = hasCliTask ? ' (map one with --cli runner:task at setup)' : ''
        throw new Error(basename(current.root) + ' has no CLI' + hint)
      }
      return open(t, window!)
    }
    if (window === 'terminal') {
      if (current && !current.tasks.cli) throw new Error(basename(current.root) + ' has no CLI')
      if (!current) {
        try {
          const project = discover(flags)
          if (!project.tasks.cli) {
            const hint = project.hasCliTask ? ' (map one with --cli runner:task at setup)' : ''
            throw new Error(basename(process.cwd()) + ' has no CLI' + hint)
          }
        } catch (error) {
          if (error instanceof Error && error.message.includes(' has no CLI')) throw error
        }
      }
    }
    throw new Error(`Instance not ready. Run stack ${window} up ${t.id}`)
  }
  const project = discover(running ? { ...current.tasks, ...flags, target: undefined } : flags,
    running ? current.mode === 'headless' : !window)
  if (window === 'terminal' && !(running ? current.tasks.cli : project.tasks.cli)) {
    const hint = project.hasCliTask ? ' (map one with --cli runner:task at setup)' : ''
    throw new Error(basename(process.cwd()) + ' has no CLI' + hint)
  }
  if (running) {
    checkTunnel(t, current)
    if (rex?.enabled) {
      try {
        await openRexLogs(t, current, { format: rex.format })
      } catch (error) {
        if (rex.explicit) throw error
        console.error('stack:', asError(error).message + '; continuing without Rex panel')
      }
    }
    return window ? open(t, window) : console.log('already running ' + t.id)
  }
  if (!yes) await confirmServe(project)
  if (current) await down(t)
  create(t, project.tasks, !window)
  await setup(t, window, project, rex)
}

export type InstanceSummary = {
  id: string
  status: 'running' | 'starting' | 'failed' | 'stopped'
  units: Partial<Record<Service, string>>
  url: string | null
  root: string | null
  dir: string | null
}

function tryLoad(id: string, dir: string) {
  try {
    const stat = lstatSync(dir, { throwIfNoEntry: false })
    if (!stat?.isDirectory() || realpathSync(dir) !== dir) return
    const marker = join(dir, '.stack')
    if (!lstatSync(marker, { throwIfNoEntry: false })?.isFile()) return
    const info = JSON.parse(readFileSync(marker, 'utf8'))
    if (info.id !== id || info.dir !== dir || !isAbsolute(info.root) || !info.tasks) return
    return info as { id: string, dir: string, root: string, tasks: Tasks }
  } catch {
    return
  }
}

function readUrl(dir: string) {
  try {
    const file = join(dir, 'url')
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile() || realpathSync(file) !== file) return null
    const raw = readFileSync(file, 'utf8').trim()
    hostFor(raw)
    return raw
  } catch {
    return null
  }
}

export async function listInstances(): Promise<InstanceSummary[]> {
  const base = runtimeBase()
  const unitsById = listUnits()
  const ids = new Set<string>(unitsById.keys())
  const baseStat = lstatSync(base, { throwIfNoEntry: false })
  if (baseStat?.isDirectory() && realpathSync(base) === base) {
    for (const name of readdirSync(base)) {
      if (idPattern.test(name)) ids.add(name)
    }
  }
  const items: InstanceSummary[] = []
  for (const id of [...ids].sort()) {
    const dir = join(base, id)
    const info = tryLoad(id, dir)
    const rawUnits = unitsById.get(id) ?? {}
    const units: Partial<Record<Service, string>> = {}
    for (const service of serviceOrder) if (rawUnits[service]) units[service] = rawUnits[service]
    const states = Object.values(units)
    if (!info && !states.length) continue
    const isReady = !!info && !!lstatSync(join(dir, 'ready'), { throwIfNoEntry: false })?.isFile()
    let status: InstanceSummary['status']
    if (isReady && units.server === 'active') status = 'running'
    else if (states.includes('failed')) status = 'failed'
    else if (!isReady && (states.some(state => state === 'active' || state === 'activating' || state === 'reloading') || (info && await isInstanceLocked(id)))) status = 'starting'
    else if (info && !isReady && ['build', 'login', 'cli', 'down'].some(role => lstatSync(join(dir, role + '.log'), { throwIfNoEntry: false })?.isFile())) status = 'failed'
    else status = 'stopped'
    items.push({
      id,
      status,
      units,
      url: info ? readUrl(dir) : null,
      root: info?.root ?? null,
      dir: info ? dir : null
    })
  }
  return items
}

function formatUnits(units: Partial<Record<Service, string>>) {
  const parts = serviceOrder.flatMap(service => {
    const state = units[service]
    if (!state) return []
    return [state === 'active' ? service : `${service}(${state})`]
  })
  return parts.length ? parts.join(',') : '-'
}

export function formatInstances(items: InstanceSummary[]) {
  if (!items.length) return 'No stack instances'
  const rows = [
    ['ID', 'STATUS', 'UNITS', 'URL', 'PROJECT'],
    ...items.map(item => [item.id, item.status, formatUnits(item.units), item.url ?? '-', item.root ?? '-'])
  ]
  const widths = rows[0].map((_, index) => Math.max(...rows.map(row => row[index].length)))
  return rows.map(row => row.map((cell, index) => index === row.length - 1 ? cell : cell.padEnd(widths[index])).join('  ')).join('\n')
}

export type LogOptions = {
  follow?: boolean
  lines?: number
  format: LogFormat
  target?: Service
  role?: Role
  bootstrap?: boolean
  commands?: boolean
  rex?: boolean
  journal?: boolean
}

function regularFile(dir: string, name: string) {
  const path = join(dir, name)
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat?.isFile() || realpathSync(path) !== path) return
  return { name, size: stat.size, ino: stat.ino }
}

function setTerminalTitle(title: string) {
  if (process.stdout.isTTY) process.stdout.write(`\x1b]0;${title}\x07`)
}

function streamFiles(
  dir: string,
  names: string[],
  { follow, lines, transform }: { follow?: boolean, lines?: number, transform?: (line: string) => string | undefined }
) {
  const args = ['-n', lines === undefined ? '+1' : String(lines), ...(follow ? ['-f'] : []), '--', ...names]
  return streamCommand('tail', args, dir, transform)
}

function discoverServerLogs(dir: string) {
  const serverLog = regularFile(dir, 'server.log')
  const customLogs = readdirSync(dir)
    .filter(name => name.endsWith('.log') && !reservedLogs.has(name))
    .sort()
    .map(name => regularFile(dir, name))
    .filter((file): file is { name: string, size: number, ino: number } => !!file)
  return { serverLog, customLogs }
}

async function followServerLogs(
  dir: string,
  { lines, transform }: { lines?: number, transform: (line: string) => string | undefined }
) {
  const chunkSize = 64 * 1024
  type Tracked = { offset: number, ino: number, decoder: StringDecoder, pending: string }
  const tracked = new Map<string, Tracked>()
  const emittedFiles = new Set<string>()
  let lastEmittedFile: string | undefined
  let stopped = false
  let brokenPipe = false

  const emit = (file: string, rawLine: string) => {
    if (brokenPipe) return
    const hadOther = emittedFiles.size > 0 && (!emittedFiles.has(file) || emittedFiles.size > 1)
    if (hadOther && lastEmittedFile !== file) {
      const header = transform(`==> ${file} <==`)
      if (header !== undefined && !brokenPipe) {
        process.stdout.write((lastEmittedFile ? '\n' : '') + header + '\n')
      }
    }
    emittedFiles.add(file)
    lastEmittedFile = file
    const formatted = transform(rawLine)
    if (formatted !== undefined && !brokenPipe) process.stdout.write(formatted + '\n')
  }

  const streamRange = (filePath: string, fileName: string, state: Tracked, endOffset: number) => {
    const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const buf = Buffer.allocUnsafe(Math.min(chunkSize, Math.max(1, endOffset - state.offset)))
      while (state.offset < endOffset && !brokenPipe && !stopped) {
        const toRead = Math.min(buf.length, endOffset - state.offset)
        const bytes = readSync(fd, buf, 0, toRead, state.offset)
        if (bytes <= 0) break
        state.offset += bytes
        state.pending += state.decoder.write(buf.subarray(0, bytes))
        let newline
        while ((newline = state.pending.indexOf('\n')) !== -1) {
          const raw = state.pending.slice(0, newline).replace(/\r$/, '')
          state.pending = state.pending.slice(newline + 1)
          emit(fileName, raw)
        }
      }
    } finally {
      closeSync(fd)
    }
  }

  const readTailLines = (filePath: string, size: number, maxLines: number, decoder: StringDecoder) => {
    const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const chunks: Buffer[] = []
      let pos = size
      let newlines = 0
      while (pos > 0 && newlines <= maxLines) {
        const toRead = Math.min(chunkSize, pos)
        pos -= toRead
        const buf = Buffer.allocUnsafe(toRead)
        const bytes = readSync(fd, buf, 0, toRead, pos)
        if (bytes <= 0) break
        const slice = buf.subarray(0, bytes)
        chunks.unshift(slice)
        for (let i = slice.length - 1; i >= 0; i--) {
          if (slice[i] === 0x0a) newlines += 1
        }
      }
      const text = decoder.write(Buffer.concat(chunks))
      const parts = text.split('\n')
      const pending = parts.pop() ?? ''
      const complete = pending
        ? (maxLines > 1 ? parts.slice(-(maxLines - 1)) : [])
        : parts.slice(-maxLines)
      return { complete, pending }
    } finally {
      closeSync(fd)
    }
  }

  const scan = (initial: boolean) => {
    if (stopped || brokenPipe || !existsSync(dir)) return
    const { serverLog, customLogs } = discoverServerLogs(dir)
    const files = [...(serverLog ? [serverLog] : []), ...customLogs]
    for (const file of files) {
      const fullPath = join(dir, file.name)
      let state = tracked.get(file.name)
      if (!state || state.ino !== file.ino || file.size < state.offset) {
        state = { offset: 0, ino: file.ino, decoder: new StringDecoder('utf8'), pending: '' }
        tracked.set(file.name, state)
        if (file.size === 0) continue
        if (initial && lines !== undefined) {
          if (lines > 0) {
            const tail = readTailLines(fullPath, file.size, lines, state.decoder)
            for (const raw of tail.complete) emit(file.name, raw.replace(/\r$/, ''))
            state.pending = tail.pending
          }
          state.offset = file.size
          continue
        }
        streamRange(fullPath, file.name, state, file.size)
        continue
      }
      if (file.size > state.offset) {
        streamRange(fullPath, file.name, state, file.size)
      }
    }
  }

  await new Promise<void>(resolve => {
    const finish = () => {
      if (stopped) return
      stopped = true
      clearInterval(timer)
      process.off('SIGINT', finish)
      process.off('SIGTERM', finish)
      if (!brokenPipe) process.stdout.off('error', onError)
      resolve()
    }
    const onError = (error: NodeJS.ErrnoException) => {
      if (error.code === 'EPIPE') {
        brokenPipe = true
        finish()
      }
    }
    process.on('SIGINT', finish)
    process.on('SIGTERM', finish)
    process.stdout.on('error', onError)
    const timer = setInterval(() => {
      try {
        scan(false)
      } catch {}
    }, 150)
    try {
      scan(true)
    } catch {}
  })
}

async function openRexLogs(t: Instance, info: ReturnType<typeof load> | undefined, { lines, format }: { lines?: number, format: LogFormat }) {
  return withRexLock(() => {
    if (info) writeCommandsLog(t, !!info.tasks.cli, readUrl(t.dir))
    const listed = JSON.parse(runRex('ls', '--json')) as { sessions?: { session_id: string, label?: string }[] }
    const sessions = listed.sessions ?? []
    const existingSession = sessions.find(session => session.label === rexSessionLabel)
    const saved = info ? readRexMarker(t.dir) : undefined

    let existingWindows: { window_id: string, label?: string }[] = []
    if (existingSession) {
      const winList = JSON.parse(runRex('window', 'ls', '-s', existingSession.session_id, '--json')) as {
        windows?: { window_id: string, label?: string }[]
      }
      existingWindows = winList.windows ?? []
    }

    if (saved && existingSession &&
        saved.sessionId === existingSession.session_id &&
        existingWindows.some(window => window.window_id === saved.windowId && window.label === t.id)) {
      runRex('window', 'focus', '-s', existingSession.session_id, saved.windowId)
      console.log(`rex window already open: ${rexSessionLabel} / ${t.id} (${existingSession.session_id}, ${saved.windowId})`)
      console.log('panes: commands (top-left) | bootstrap (bottom-left) | app (right)')
      console.log(`open in rexy: rexy --session ${existingSession.session_id}`)
      console.log(`reopen browser: stack open ${t.id} (or: stack browser attach ${t.id})`)
      console.log(`stop stack: stack down ${t.id}`)
      return
    }

    let sessionId = existingSession?.session_id
    if (existingSession) {
      const stale = existingWindows.filter(window => window.label === t.id)
      if (stale.length && stale.length === existingWindows.length) {
        runRex('kill', existingSession.session_id)
        sessionId = undefined
      } else {
        for (const window of stale) runRex('window', 'close', '-s', existingSession.session_id, window.window_id)
      }
    }

    const cli = [process.execPath, require.resolve('./cli')]
    const lineArgs = lines !== undefined ? ['-n', String(lines)] : []
    const formatArgs = ['--log-format', format]
    const envKeys = ['XDG_RUNTIME_DIR', 'WAYLAND_DISPLAY', 'DISPLAY', 'XDG_SESSION_TYPE', 'XDG_CURRENT_DESKTOP', 'HYPRLAND_INSTANCE_SIGNATURE']
    const envArgs = envKeys.filter(key => process.env[key]).flatMap(key => ['--env', key])
    const commandsCmd = [...cli, 'logs', '--commands', '-f', t.id]
    const bootstrapCmd = [...cli, 'logs', '--bootstrap', '-f', ...formatArgs, ...lineArgs, t.id]
    const appCmd = [...cli, 'logs', '-f', ...formatArgs, ...lineArgs, t.id]

    let windowId: string | undefined
    let firstBlockId: string | undefined
    let createdSession = false

    if (sessionId) {
      const createdWin = JSON.parse(runRex(
        'window', 'new', '-s', sessionId, t.id, '--keep-open', '--shell=none', ...envArgs, '--json', '--', ...commandsCmd
      )) as { window_id: string, block_ids?: string[] }
      windowId = createdWin.window_id
      firstBlockId = createdWin.block_ids?.[0]
    } else {
      const created = JSON.parse(runRex(
        'new', rexSessionLabel, '--window', t.id, '--keep-open', '--shell=none', ...envArgs, '--json', '--', ...commandsCmd
      )) as { session_id: string, initial_windows?: { window_id: string, block_ids?: string[] }[] }
      sessionId = created.session_id
      createdSession = true
      const window = created.initial_windows?.[0]
      windowId = window?.window_id
      firstBlockId = window?.block_ids?.[0]
    }

    try {
      if (firstBlockId) {
        runRex('block', 'rename', '-s', sessionId, ...(windowId ? ['-w', windowId] : []), firstBlockId, 'commands')
      }
      runRex(
        'split', '-s', sessionId, ...(windowId ? ['-w', windowId] : []), ...(firstBlockId ? ['-b', firstBlockId] : []),
        '--split=right', '--ratio', '50', '--label', 'app', '--focus=false', '--keep-open', '--shell=none', ...envArgs, '--json', '--', ...appCmd
      )
      runRex(
        'split', '-s', sessionId, ...(windowId ? ['-w', windowId] : []), ...(firstBlockId ? ['-b', firstBlockId] : []),
        '--split=below', '--ratio', '80', '--label', 'bootstrap', '--focus=false', '--keep-open', '--shell=none', ...envArgs, '--json', '--', ...bootstrapCmd
      )
      if (info && windowId) {
        writePrivateJson(t.dir, 'rex.json', { sessionId, windowId })
      }
    } catch (error) {
      if (createdSession) spawnSync('rex', ['kill', sessionId], { env: localRexEnv(), stdio: 'ignore' })
      else if (windowId) spawnSync('rex', ['window', 'close', '-s', sessionId, windowId], { env: localRexEnv(), stdio: 'ignore' })
      throw error
    }
    console.log(`rex session ready: ${rexSessionLabel} / ${t.id} (${sessionId}, ${windowId})`)
    console.log('panes: commands (top-left) | bootstrap (bottom-left) | app (right)')
    console.log(`open in rexy: rexy --session ${sessionId}`)
    console.log(`reopen browser: stack open ${t.id} (or: stack browser attach ${t.id})`)
    console.log(`stop stack: stack down ${t.id}`)
  })
}

function readReadyMs(dir: string) {
  const file = regularFile(dir, 'bootstrap.log')
  if (!file) return null
  try {
    const lines = readFileSync(join(dir, file.name), 'utf8').trim().split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      const parsed = parseStructuredLine(lines[i])
      if (parsed?.target === 'stack::bootstrap' && parsed?.message === 'setup ready' && typeof parsed.duration_ms === 'number') {
        return parsed.duration_ms
      }
    }
  } catch {}
  return null
}

export async function logs(t: Instance, options: LogOptions) {
  const hasDir = existsSync(t.dir)
  const info = hasDir ? load(t) : undefined
  if (!hasDir && !hasAnyUnit()) throw new Error('Instance not found: ' + t.id)

  if (options.rex) return openRexLogs(t, info, options)

  const color = process.stdout.isTTY && !process.env.NO_COLOR

  if (options.commands) {
    setTerminalTitle(`commands · ${t.id}`)
    if (options.follow && process.stdin.isTTY && process.stdout.isTTY) {
      return runCommandsPanel(async () => {
        const current = (await listInstances()).find(item => item.id === t.id)
        const meta = existsSync(t.dir) ? tryLoad(t.id, t.dir) : undefined
        let browserHeadless = false
        try {
          browserHeadless = current?.units.browser === 'active' && isBrowserHeadless(t.dir)
        } catch {}
        return {
          id: t.id,
          status: current?.status ?? 'stopped',
          units: current?.units ?? {},
          browserHeadless,
          readyMs: hasDir ? readReadyMs(t.dir) : null,
          url: current?.url ?? (meta ? readUrl(t.dir) : null),
          root: current?.root ?? meta?.root ?? null,
          hasCli: !!meta?.tasks.cli
        }
      })
    }
    if (info && !regularFile(t.dir, 'commands.log')) {
      writeCommandsLog(t, !!info.tasks.cli, readUrl(t.dir))
    }
    const file = hasDir ? regularFile(t.dir, 'commands.log') : undefined
    if (file) return streamFiles(t.dir, [file.name], { ...options, follow: false })
    for (const line of [
      `stack: ${t.id}`,
      `open: stack open ${t.id}`,
      `attach: stack browser attach ${t.id}`,
      `stop: stack down ${t.id}`
    ]) {
      console.log(line)
    }
    return
  }

  if (options.bootstrap) {
    setTerminalTitle(`bootstrap · ${t.id}`)
    const transform = createLineFormatter(options.format, { target: 'stack::bootstrap', id: t.id, color })
    const file = hasDir ? regularFile(t.dir, 'bootstrap.log') : undefined
    if (file) return streamFiles(t.dir, [file.name], { ...options, transform })
    const fallbackRoles = hasDir
      ? roleLogNames.filter(name => regularFile(t.dir, name))
      : []
    if (fallbackRoles.length) return streamFiles(t.dir, fallbackRoles, { ...options, transform })
    return streamJournal(serviceOrder, { ...options, transform })
  }

  if (options.role && options.role !== 'serve') {
    setTerminalTitle(`${options.role} · ${t.id}`)
    const file = hasDir ? regularFile(t.dir, options.role + '.log') : undefined
    if (!file) {
      const available = hasDir
        ? readdirSync(t.dir).filter(name => name.endsWith('.log') && regularFile(t.dir, name)).sort()
        : []
      const hint = available.length ? ` (available: ${available.join(', ')})` : ''
      throw new Error(`No ${options.role} log for ${t.id}${hint}`)
    }
    const transform = createLineFormatter(options.format, { target: `stack::${options.role}`, id: t.id, color })
    return streamFiles(t.dir, [file.name], { ...options, transform })
  }

  const service: Service = options.role === 'serve' ? 'server' : options.target ?? 'server'
  const transform = createLineFormatter(options.format, { target: `stack::${service}`, id: t.id, color })
  setTerminalTitle(`${service === 'server' ? 'app' : service} · ${t.id}`)
  if (options.journal) return streamJournal(service, { ...options, transform })
  if (service !== 'server') {
    const file = hasDir ? regularFile(t.dir, service + '.log') : undefined
    if (file) return streamFiles(t.dir, [file.name], { ...options, transform })
    return streamJournal(service, { ...options, transform })
  }

  const { serverLog, customLogs } = hasDir ? discoverServerLogs(t.dir) : { serverLog: undefined, customLogs: [] }
  if (options.follow && hasDir && (serverLog || customLogs.length || regularFile(t.dir, 'bootstrap.log'))) {
    return followServerLogs(t.dir, { lines: options.lines, transform })
  }

  let selected: string[] = []
  if (customLogs.length) {
    selected = serverLog && serverLog.size > 0
      ? [serverLog.name, ...customLogs.map(file => file.name)]
      : customLogs.map(file => file.name)
  } else if (serverLog) {
    selected = [serverLog.name]
  }
  if (selected.length) return streamFiles(t.dir, selected, { ...options, transform })
  return streamJournal('server', { ...options, transform })
}
