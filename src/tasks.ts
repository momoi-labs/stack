import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  chmodSync, closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, writeFileSync
} from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { StringDecoder } from 'node:string_decoder'
import { setTimeout as delay } from 'node:timers/promises'
import { parse } from 'smol-toml'
import { parseTarget } from './targets'

export const roles = ['serve', 'login', 'smoke', 'build', 'cli', 'down'] as const
export type Role = typeof roles[number]
export type Label = Role | 'target-smoke' | 'target-down'
export type Tasks = Partial<Record<Role, string>>
export type Flags = Tasks & { 'url-timeout'?: string, target?: string }
export const optionalRoles = new Set<Role>(['build', 'cli', 'down'])
const config = '.stack.toml'
const trustError = 'Untrusted mise.toml, run mise trust'

function listing(runner: string, ...args: string[]) {
  const result = spawnSync(runner, args, {
    encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, maxBuffer: 16 * 1024 * 1024
  })
  if (result.status === 0) return result.stdout
  if (runner === 'mise' && /trust/i.test(result.stderr)) throw new Error(trustError)
  throw new Error(`Could not list ${runner} tasks`)
}

function checkTrust() {
  if (/: untrusted$/m.test(listing('mise', 'trust', '--show'))) throw new Error(trustError)
}

function miseTasks(files: string[]): string[] {
  if (!files.some(file => /^\.?mise(?:$|-tasks$|\..*toml$)/.test(file)) &&
      !existsSync('.config/mise') && !existsSync('.config/mise.toml')) return []
  checkTrust()
  const tasks: { name: string, source: string }[] = JSON.parse(listing('mise', 'tasks', 'ls', '--local', '--json'))
  return tasks.filter(task => resolve(task.source).startsWith(process.cwd() + '/')).map(task => task.name)
}

function justTasks(files: string[]): string[] {
  if (!files.some(file => /^\.?justfile$/i.test(file))) return []
  const { recipes, aliases } = JSON.parse(listing('just', '--dump', '--dump-format', 'json'))
  return [...Object.keys(recipes), ...Object.keys(aliases)]
}

function makeTasks(files: string[]): string[] {
  const file = ['GNUmakefile', 'makefile', 'Makefile'].find(name => files.includes(name))
  if (!file) return []
  const targets = new Set<string>()
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line.startsWith('\t') || /^\s*(?:-?include|sinclude)\s/.test(line)) continue
    const rule = /^([^#:$=]+):(?!:*=)/.exec(line)
    if (!rule) continue
    for (const name of rule[1].trim().split(/\s+/)) {
      if (name && !name.startsWith('.') && !name.includes('%') && name !== '&') targets.add(name)
    }
  }
  return [...targets]
}

export function discover(flags: Flags, headless = false) {
  const files = readdirSync('.')
  const runners = { just: justTasks(files), mise: miseTasks(files), make: makeTasks(files) }
  const list = Object.entries(runners).map(([runner, tasks]) =>
    `${runner}: ${tasks.sort().join(', ') || '(none)'}`).join('\n')
  const source = existsSync(config) ? readFileSync(config, 'utf8') : ''
  let saved
  try {
    saved = parse(source)
  } catch {
    throw new Error('Invalid .stack.toml')
  }

  const urlTimeout = flags['url-timeout'] === undefined ? saved['url-timeout'] ?? 15 : Number(flags['url-timeout'])
  if (typeof urlTimeout !== 'number' || !Number.isFinite(urlTimeout * 1000) || urlTimeout <= 0) {
    throw new Error('url-timeout must be a positive number of seconds')
  }
  const tasks: Tasks = {}
  const errors: string[] = []
  const find = (role: string, mapping: unknown, hint: string) => {
    const matches = Object.entries(runners).flatMap(([runner, names]) =>
      names.filter(name => mapping === undefined ? name === role : runner + ':' + name === mapping)
        .map(name => runner + ':' + name))
    if (matches.length === 1) return matches[0]
    if (matches.length > 1) errors.push(`Ambiguous ${role}: ${matches.join(', ')}. ${hint}`)
    else errors.push(`Missing ${role}. ${hint}`)
  }
  for (const role of roles) {
    const mapping = flags[role] ?? saved[role]
    if (mapping === undefined && (optionalRoles.has(role) || (headless && role === 'login'))) continue
    tasks[role] = find(role, mapping, `Use --${role} runner:task`)
  }
  const targets = saved.targets as Record<string, unknown> | undefined
  const target = flags.target === undefined ? undefined : parseTarget(flags.target, targets?.[flags.target],
    (key, mapping) => mapping === undefined ? undefined : find(key, mapping, `Set ${key} = "runner:task" in .stack.toml`))
  if (errors.length) throw new Error([...errors, list].join('\n'))
  const hasCliTask = Object.values(runners).some(names => names.includes('cli'))
  return { tasks, list, source, urlTimeout, hasCliTask, target, mapped: flags.serve !== undefined || saved.serve !== undefined }
}

export async function confirmServe(project: ReturnType<typeof discover>) {
  if (project.mapped) return
  const serve = project.tasks.serve
  if (!process.stdin.isTTY) throw new Error(`Refusing to run ${serve} as serve without a TTY. Use --yes or --serve ${serve}`)
  const prompt = createInterface({ input: process.stdin, output: process.stderr })
  const yes = async (question: string) => /^y(es)?$/i.test((await prompt.question(question + ' [y/N] ')).trim())
  try {
    if (!await yes(`run ${serve} as serve?`)) throw new Error('Cancelled')
    if (await yes('save this mapping to .stack.toml?')) {
      if (lstatSync(config, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Linked .stack.toml')
      writeFileSync(config, `serve = ${JSON.stringify(serve)}\n` + project.source)
      chmodSync(config, 0o644)
    }
  } finally {
    prompt.close()
  }
}

export function command(task: string) {
  const separator = task.indexOf(':')
  const runner = task.slice(0, separator)
  const name = task.slice(separator + 1)
  if (!['just', 'make', 'mise'].includes(runner) || !name || name.startsWith('-')) throw new Error('Invalid task')
  if (runner === 'mise') return [runner, 'run', name]
  return [runner, '--', name]
}

export class TaskFailure extends Error {
  constructor(role: Label, task: string, reason: string, readonly log: string) {
    super(`${role} (${task}) failed with ${reason}; output: ${log}`)
    if (role.endsWith('smoke')) this.message += ` (read the log before "stack down ${process.env.STACK_ID}" removes it)`
  }
}

function taskEnv() {
  const env = { ...process.env }
  for (const key of ['STACK_TARGET', 'STACK_TARGET_HOST', 'STACK_TARGET_URL', 'STACK_ARTIFACTS']) delete env[key]
  return env
}

export async function runTask(
  role: Label,
  task: string,
  env: Record<string, string> = {},
  onLine?: (stream: 'stdout' | 'stderr', line: string) => void
) {
  const [runner, ...args] = command(task)
  if (runner === 'mise') checkTrust()
  const dir = process.env.STACK_DIR!
  if (realpathSync(dir) !== dir || (lstatSync(dir).mode & 0o777) !== 0o700) throw new Error('Invalid instance directory')
  const log = join(dir, role + '.log')
  const tmp = log + '.' + randomUUID()
  const fd = openSync(tmp, 'wx', 0o600)
  const child = spawn(runner, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: true, env: { ...taskEnv(), ...env } })
  const streams: [typeof child.stdout, 'stdout' | 'stderr'][] = [[child.stdout, 'stdout'], [child.stderr, 'stderr']]
  const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') }
  const pending: Record<'stdout' | 'stderr', string> = { stdout: '', stderr: '' }
  let writeError: unknown
  for (const [stream, kind] of streams) {
    stream.on('data', chunk => {
      if (writeError) return
      try {
        writeFileSync(fd, chunk)
        if (onLine) {
          pending[kind] += decoders[kind].write(chunk)
          let newline
          while ((newline = pending[kind].indexOf('\n')) !== -1) {
            const line = pending[kind].slice(0, newline).replace(/\r$/, '')
            pending[kind] = pending[kind].slice(newline + 1)
            if (line) onLine(kind, line)
          }
        }
      } catch (error) {
        writeError = error
      }
    })
  }
  const stop = () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) process.kill(-child.pid, 'SIGTERM')
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  try {
    const [code, signal] = await once(child, 'exit')
    const drained = streams.filter(([stream]) => !stream.closed).map(([stream]) => once(stream, 'close'))
    await Promise.race([Promise.all(drained), delay(500, undefined, { ref: false })])
    if (onLine && !writeError) {
      for (const kind of ['stdout', 'stderr'] as const) {
        const line = (pending[kind] + decoders[kind].end()).replace(/\r$/, '')
        pending[kind] = ''
        if (line) onLine(kind, line)
      }
    }
    if (code !== 0) {
      if (writeError) throw writeError
      const file = lstatSync(tmp)
      if (realpathSync(tmp) !== tmp || file.ino !== fstatSync(fd).ino || (file.mode & 0o777) !== 0o600) {
        throw new Error('Task log changed')
      }
      renameSync(tmp, log)
      const reason = signal ? 'signal ' + signal : 'exit code ' + code
      throw new TaskFailure(role, task, reason, log)
    }
  } finally {
    process.off('SIGTERM', stop)
    process.off('SIGINT', stop)
    for (const [stream] of streams) stream.destroy()
    closeSync(fd)
    rmSync(tmp, { force: true })
  }
}
