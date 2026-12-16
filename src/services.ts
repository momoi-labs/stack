import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import type { read } from './helper'

export type Window = 'browser' | 'terminal'
type Service = 'server' | Window
const services: Service[] = ['browser', 'terminal', 'server']

function unit(service: Service) {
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

export function start(service: Service, command: string[]) {
  const name = unit(service)
  const keys = ['PATH', 'TMPDIR', 'PLAYWRIGHT_BROWSERS_PATH', 'STACK_ID', 'STACK_DIR', 'STACK_HOME',
    'STACK_LOGIN_HELPER', 'STACK_HEADLESS', 'MISE_CONFIG_DIR', 'MISE_STATE_DIR', 'MISE_DATA_DIR', 'MISE_CACHE_DIR',
    'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE', 'XDG_CURRENT_DESKTOP']
  run('systemd-run', '--user', '--quiet', '--collect', '--service-type=exec', '--same-dir',
    '--unit=' + name, '--description=stack ' + name, '--expand-environment=no',
    '--property=UMask=0077', '--property=StandardOutput=null', '--property=StandardError=null',
    '--property=UnsetEnvironment=DEBUG PWDEBUG NODE_DEBUG',
    ...keys.filter(key => process.env[key]).map(key => '--setenv=' + key), '--', ...command)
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

export function stopServices() {
  for (const service of services) {
    if (status(service)) run('systemctl', '--user', 'stop', unit(service))
  }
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
