import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { parse } from 'smol-toml'
import type { LogFormat } from './logfmt'

export type UserConfig = {
  rex?: boolean
  'log-format'?: LogFormat
}

export function userConfigPath() {
  const override = process.env.STACK_CONFIG
  if (override && isAbsolute(override)) return override
  const xdg = process.env.XDG_CONFIG_HOME
  const base = xdg && isAbsolute(xdg) ? xdg : join(homedir(), '.config')
  return join(base, 'stack', 'config.toml')
}

export function loadUserConfig(): UserConfig {
  const file = userConfigPath()
  if (!existsSync(file)) return {}
  let parsed: Record<string, unknown>
  try {
    parsed = parse(readFileSync(file, 'utf8'))
  } catch {
    throw new Error(`Invalid ${file}`)
  }
  const config: UserConfig = {}
  if (parsed.rex !== undefined) {
    if (typeof parsed.rex !== 'boolean') throw new Error(`Invalid ${file}: rex must be a boolean`)
    config.rex = parsed.rex
  }
  if (parsed['log-format'] !== undefined) {
    if (parsed['log-format'] !== 'pretty' && parsed['log-format'] !== 'json') {
      throw new Error(`Invalid ${file}: log-format must be "pretty" or "json"`)
    }
    config['log-format'] = parsed['log-format']
  }
  return config
}

export function resolveRexOption(flag?: boolean, noFlag?: boolean): { enabled: boolean, explicit: boolean } {
  if (flag && noFlag) throw new Error('Cannot combine --rex and --no-rex')
  if (noFlag) return { enabled: false, explicit: true }
  if (flag) return { enabled: true, explicit: true }
  const env = process.env.STACK_REX
  if (env !== undefined && env !== '') {
    const normalized = env.toLowerCase()
    if (normalized === '1' || normalized === 'true') return { enabled: true, explicit: true }
    if (normalized === '0' || normalized === 'false') return { enabled: false, explicit: true }
    throw new Error('STACK_REX must be 1, 0, true, or false')
  }
  if (process.env.STACK_HEADLESS === '1') return { enabled: false, explicit: false }
  const config = loadUserConfig()
  return { enabled: !!config.rex, explicit: false }
}
