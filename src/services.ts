import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { read } from './helper'

export type Window = 'browser' | 'terminal'
export type Service = 'server' | 'tunnel' | Window
export const serviceOrder: Service[] = ['server', 'tunnel', 'browser', 'terminal']
const services: Service[] = ['browser', 'terminal', 'tunnel', 'server']

export function unit(service: Service) {
  return `stack-${process.env.STACK_ID}-${service}.service`
}

function run(program: string, ...args: string[]) {
  try {
    return execFileSync(program, args, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trim()
  } catch {
    throw new Error(`${program} ${args[0]} failed`)
  }
}

function status(service: Service) {
  const name = unit(service)
  const output = run('systemctl', '--user', 'show', '-p', 'LoadState,ActiveState,Description,MainPID', name)
  const values = Object.fromEntries(output.split('\n').map(line => line.split('=')))
  if (values.LoadState === 'not-found') return
  if (values.Description !== 'stack ' + name) throw new Error(`Unowned unit ${name}`)
  return values
}

export function active(service: Service) {
  return status(service)?.ActiveState === 'active'
}

export function unitHasEnv(service: Service, entry: string) {
  if (!status(service)) return false
  const output = run('systemctl', '--user', 'show', '-p', 'Environment', '--value', unit(service))
  return output.split(/\s+/).includes(entry)
}

function servicePids(service: Service): Set<number> {
  const mainPid = status(service)?.MainPID
  if (!mainPid || mainPid === '0') return new Set()
  const pids = new Set([mainPid])
  const parents = run('ps', '-u', String(process.getuid!()), '-o', 'pid=,ppid=')
    .split('\n')
    .map(line => line.trim().split(/\s+/))
  let changed = true
  while (changed) {
    changed = false
    for (const [child, parent] of parents) {
      if (child && parent && pids.has(parent) && !pids.has(child)) {
        pids.add(child)
        changed = true
      }
    }
  }
  return new Set([...pids].map(Number).filter(Number.isFinite))
}

function hyprlandEnv(): NodeJS.ProcessEnv | undefined {
  if (process.env.HYPRLAND_INSTANCE_SIGNATURE) return process.env
  const runtime = process.env.XDG_RUNTIME_DIR
  if (!runtime) return
  const hyprDir = join(runtime, 'hypr')
  if (!existsSync(hyprDir)) return
  try {
    const sigs = readdirSync(hyprDir).filter(name => existsSync(join(hyprDir, name, '.socket.sock')))
    if (sigs.length !== 1) return
    return { ...process.env, HYPRLAND_INSTANCE_SIGNATURE: sigs[0] }
  } catch {
    return
  }
}

export function focusWindow(service: Window): 'focused' | 'missing' | 'unknown' {
  const env = hyprlandEnv()
  if (!env) return 'unknown'
  const pids = servicePids(service)
  if (!pids.size) return 'unknown'
  const listed = spawnSync('hyprctl', ['clients', '-j'], { env, encoding: 'utf8', timeout: 2000 })
  if (listed.status !== 0) return 'unknown'
  let clients: { address?: string, pid?: number }[]
  try {
    const parsed = JSON.parse(listed.stdout)
    if (!Array.isArray(parsed)) return 'unknown'
    clients = parsed
  } catch {
    return 'unknown'
  }
  const match = clients.find(
    client => typeof client.pid === 'number' && pids.has(client.pid) && typeof client.address === 'string' && /^0x[0-9a-fA-F]+$/.test(client.address)
  )
  if (!match) return 'missing'
  const ok = (args: string[]) => {
    const result = spawnSync('hyprctl', args, { env, encoding: 'utf8', timeout: 2000 })
    return result.status === 0 && result.stdout.trim() === 'ok'
  }
  if (ok(['dispatch', `hl.dsp.focus({ window = "address:${match.address}" })`])) return 'focused'
  if (ok(['dispatch', 'focuswindow', 'address:' + match.address])) return 'focused'
  return 'unknown'
}

export function hasAnyUnit() {
  return services.some(status)
}

export function listUnits(): Map<string, Partial<Record<Service, string>>> {
  const output = run('systemctl', '--user', 'list-units', '--all', '--full', '--plain', '--no-legend', '--no-pager', 'stack-*.service')
  const map = new Map<string, Partial<Record<Service, string>>>()
  for (const line of output.split('\n')) {
    const match = /^(stack-([a-z0-9][a-z0-9-]{0,49})-(server|tunnel|browser|terminal)\.service)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line.trim())
    if (!match) continue
    const [, name, id, service, load, activeState, , description] = match
    if (load === 'not-found' || activeState === 'inactive' || description.trim() !== 'stack ' + name) continue
    const entry = map.get(id) ?? {}
    entry[service as Service] = activeState
    map.set(id, entry)
  }
  return map
}

function serviceLogPath(service: Service) {
  const dir = process.env.STACK_DIR!
  if (realpathSync(dir) !== dir || (lstatSync(dir).mode & 0o777) !== 0o700) throw new Error('Invalid instance directory')
  const file = join(dir, service + '.log')
  const fd = openSync(file, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) throw new Error('Invalid service log')
  } finally {
    closeSync(fd)
  }
  return file
}

function unitArgs(type: string, env: string[]) {
  const keys = ['PATH', 'TMPDIR', 'PLAYWRIGHT_BROWSERS_PATH', 'STACK_ID', 'STACK_DIR', 'STACK_HOME',
    'STACK_LOGIN_HELPER', 'STACK_HEADLESS', 'MISE_CONFIG_DIR', 'MISE_STATE_DIR', 'MISE_DATA_DIR', 'MISE_CACHE_DIR',
    'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE', 'XDG_CURRENT_DESKTOP', ...env]
  return ['--user', '--quiet', '--collect', '--service-type=' + type, '--same-dir', '--expand-environment=no',
    '--property=UMask=0077',
    '--property=UnsetEnvironment=DEBUG PWDEBUG NODE_DEBUG STACK_TARGET STACK_TARGET_HOST STACK_TARGET_URL STACK_ARTIFACTS',
    ...keys.filter(key => process.env[key]).map(key => '--setenv=' + key)]
}

export function start(service: Service, command: string[], { type = 'exec', env = [] as string[] } = {}) {
  const name = unit(service)
  const log = serviceLogPath(service)
  run('systemd-run', ...unitArgs(type, env), '--unit=' + name, '--description=stack ' + name,
    '--property=StandardOutput=append:' + log, '--property=StandardError=append:' + log, '--', ...command)
}

export function probe(command: string[], { env = [] as string[] } = {}) {
  return run('systemd-run', ...unitArgs('exec', env), '--pipe', '--wait', '--', ...command)
}

export async function streamCommand(
  program: string,
  args: string[],
  cwd?: string,
  transform?: (line: string) => string | undefined
) {
  const child = spawn(program, args, { cwd, stdio: transform ? ['ignore', 'pipe', 'inherit'] : 'inherit' })
  let interrupted = false
  let brokenPipe = false
  const stop = (signal: NodeJS.Signals) => {
    interrupted = true
    if (child.exitCode === null && child.signalCode === null) child.kill(signal)
  }
  const onBrokenPipe = (error: NodeJS.ErrnoException) => {
    if (error.code === 'EPIPE') {
      brokenPipe = true
      stop('SIGTERM')
    }
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  process.stdout.on('error', onBrokenPipe)
  let buffer = ''
  if (transform && child.stdout) {
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (brokenPipe) return
      buffer += chunk
      let newline
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, '')
        buffer = buffer.slice(newline + 1)
        const formatted = transform(line)
        if (formatted !== undefined && !brokenPipe) process.stdout.write(formatted + '\n')
      }
    })
  }
  try {
    const [code, signal] = await once(child, 'close')
    if (transform && buffer && !brokenPipe) {
      const formatted = transform(buffer.replace(/\r$/, ''))
      if (formatted !== undefined && !brokenPipe) process.stdout.write(formatted + '\n')
    }
    if (interrupted || brokenPipe || signal === 'SIGINT' || signal === 'SIGTERM') return
    if (code !== 0) throw new Error(`${program} failed`)
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    if (!brokenPipe) process.stdout.off('error', onBrokenPipe)
  }
}

export async function streamJournal(
  targets: Service | Service[],
  { follow, lines, transform }: { follow?: boolean, lines?: number, transform?: (line: string) => string | undefined }
) {
  const list = Array.isArray(targets) ? targets : [targets]
  const args = ['--user', ...list.flatMap(service => ['-u', unit(service)]), '--no-pager', '-n', lines === undefined ? 'all' : String(lines)]
  if (follow) args.push('-f')
  return streamCommand('journalctl', args, undefined, transform)
}

export async function waitFor(file: string, service: Service, error: string, timeoutSeconds = 15) {
  const deadline = Date.now() + timeoutSeconds * 1000
  while (!process.exitCode && Date.now() < deadline && active(service)) {
    if (existsSync(file)) return
    await delay(100)
  }
  throw new Error(error)
}

function dockerResources() {
  const label = 'label=stack.id=' + process.env.STACK_ID
  return ['container', 'volume', 'network'].map(kind => {
    const result = spawnSync('docker', [kind, 'ls', kind === 'container' ? '-aq' : '-q', '--filter', label], { encoding: 'utf8' })
    const ids = result.status === 0 ? result.stdout.split(/\s+/).filter(Boolean) : []
    return { kind, ids }
  })
}

export function checkUnused() {
  if (services.some(status) || dockerResources().some(resource => resource.ids.length)) {
    throw new Error('Instance already has resources. Choose another ID')
  }
}

export function stopService(service: Service) {
  if (status(service)) run('systemctl', '--user', 'stop', unit(service))
}

export function stopServices() {
  for (const service of services) stopService(service)
}

export function removeDockerResources() {
  const deadline = Date.now() + 10_000
  let failure
  while (true) {
    const resources = dockerResources().filter(resource => resource.ids.length)
    if (!resources.length) return
    if (Date.now() >= deadline) throw failure ?? new Error('Docker resources still in use')
    for (const { kind, ids } of resources) {
      try {
        run('docker', kind, 'rm', ...(kind === 'container' ? ['-f'] : []), ...ids)
      } catch (error) {
        failure = error
      }
    }
    run('sleep', '0.1')
  }
}

export function checkSecrets(state: ReturnType<typeof read>['state']) {
  const secrets = [
    ...state.cookies.map(cookie => cookie.value).filter(value => value.length >= 16),
    ...(state.credentials || []).map(key => key.privateKey),
    ...state.origins.flatMap(origin => origin.localStorage.map(item => item.value).filter(value => value.length >= 16))
  ].filter(Boolean)
  const hasSecret = (line: string) => secrets.some(key => line.includes(key))
  const journal = run('journalctl', '--user', ...services.flatMap(service => ['-u', unit(service)]), '--no-pager', '-o', 'cat')
  const pids = new Set([String(process.pid)])
  for (const service of services) {
    const pid = status(service)?.MainPID
    if (pid && pid !== '0') pids.add(pid)
  }
  const parents = run('ps', '-u', String(process.getuid!()), '-o', 'pid=,ppid=').split('\n').map(line => line.trim().split(/\s+/))
  for (const pid of pids) {
    for (const [child, parent] of parents) if (parent === pid) pids.add(child)
  }
  const argv = run('ps', '-ww', '-p', [...pids].join(','), '-o', 'args=')
  for (const [label, text] of [['journal', journal], ['argv', argv]]) {
    const count = text.split('\n').filter(hasSecret).length
    console.log(`${label} secret matches: ${count}`)
    if (count) throw new Error('Secret leaked')
  }
}
