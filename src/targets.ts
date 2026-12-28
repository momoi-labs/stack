import { spawnSync } from 'node:child_process'
import { mkdirSync, realpathSync, statSync } from 'node:fs'
import { isIP } from 'node:net'
import { join, resolve } from 'node:path'
import { hostFor } from './helper'

export type Target = { name: string, kind: 'ssh', host: string, tunnelPort?: number, smoke?: string, down?: string, artifacts?: string }

export function parseTarget(name: string, raw: unknown, task: (key: string, mapping: unknown) => string | undefined): Target {
  if (!/^[a-z0-9][a-z0-9-]{0,49}$/.test(name)) throw new Error('Expected a lowercase target name')
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`Missing [targets.${name}] in .stack.toml`)
  const fields = raw as Record<string, unknown>
  const text = (key: string) => {
    const value = fields[key]
    if (typeof value !== 'string' || !value || value.startsWith('-')) {
      throw new Error(`targets.${name}.${key} must be a non-empty string`)
    }
    return value
  }
  if (fields.kind !== 'ssh') throw new Error(`targets.${name}.kind must be "ssh"`)
  const port = fields['tunnel-port']
  if (port !== undefined && !(typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535)) {
    throw new Error(`targets.${name}.tunnel-port must be a port number from 1 to 65535`)
  }
  return {
    name,
    kind: 'ssh',
    host: hostName(name, text('host')),
    ...(port === undefined ? {} : { tunnelPort: port }),
    smoke: task(`targets.${name}.smoke`, fields.smoke),
    down: task(`targets.${name}.down`, fields.down),
    artifacts: fields.artifacts === undefined ? undefined : resolve(text('artifacts'))
  }
}

function hostName(name: string, host: string) {
  if (/[\s\x00-\x1f\x7f]/.test(host)) throw new Error(`targets.${name}.host must not contain whitespace or control characters`)
  return host
}

export function tunnelSpec(url: string, remotePort: number) {
  const local = new URL(url)
  const host = hostFor(url)
  const address = !isIP(host) ? '127.0.0.1' : host
  const port = local.port || (local.protocol === 'https:' ? '443' : '80')
  const remote = new URL(url)
  remote.hostname = '127.0.0.1'
  remote.port = String(remotePort)
  return {
    forward: `127.0.0.1:${remotePort}:${address.includes(':') ? `[${address}]` : address}:${port}`,
    config: `[127.0.0.1]:${remotePort} [${address}]:${port}`,
    url: remote.href
  }
}

export function targetEnv(target: Target, url?: string) {
  const artifacts = target.artifacts ?? join(process.env.STACK_DIR!, 'artifacts', target.name)
  mkdirSync(artifacts, { recursive: true, mode: 0o700 })
  if (!statSync(realpathSync(artifacts)).isDirectory()) throw new Error('Invalid artifacts directory')
  return { STACK_TARGET: target.name, STACK_ARTIFACTS: artifacts, STACK_TARGET_HOST: target.host, ...(url ? { STACK_TARGET_URL: url } : {}) }
}

const isolated = ['-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ControlPersist=no',
  '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no']

export function checkCommand(host: string) {
  return ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ClearAllForwardings=yes', ...isolated, '--', host, 'exit']
}

export function checkTarget(target: Target) {
  const [ssh, ...args] = checkCommand(target.host)
  const result = spawnSync(ssh, args, { stdio: 'ignore' })
  if (result.status !== 0) throw new Error(`Could not reach ${target.host} over SSH`)
}

export function checkForwardings(host: string, config: string, expected: string) {
  const values = (option: string) => config.split('\n').map(line => line.trim())
    .filter(line => line.split(' ')[0].toLowerCase() === option).map(line => line.slice(option.length + 1))
  const remote = values('remoteforward')
  const extra = ['localforward', 'dynamicforward'].filter(option => values(option).length)
  if (remote.length > 1 || remote.some(forward => forward !== expected)) extra.push('remoteforward')
  if (extra.length) {
    throw new Error(`Your SSH config adds ${extra.join(', ')} for ${host}. Remove them or use another host alias for the tunnel`)
  }
  if (!remote.length) {
    throw new Error(`Your SSH config drops the tunnel's RemoteForward for ${host}, for example with ClearAllForwardings. Use another host alias for the tunnel`)
  }
}

export function configCommand(host: string, port: number, url: string) {
  const [ssh, ...args] = tunnelCommand(host, port, url)
  return [ssh, '-G', ...args]
}

export function tunnelCommand(host: string, port: number, url: string) {
  return ['ssh', '-f', '-N', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ExitOnForwardFailure=yes', ...isolated,
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
    '-R', tunnelSpec(url, port).forward, '--', host]
}
