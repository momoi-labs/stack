import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { stripVTControlCharacters } from 'node:util'
import { parse } from 'smol-toml'
import { read } from './helper'
import { secretMatcher } from './services'

export const roles = ['serve', 'login', 'smoke', 'build', 'cli', 'down'] as const
type Role = typeof roles[number]
export type Tasks = Partial<Record<Role, string>>
export type Flags = Tasks & { 'url-timeout'?: string }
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

export function discover(flags: Flags) {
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
  const errors = []
  for (const role of roles) {
    const mapping = flags[role] ?? saved[role]
    if (mapping === undefined && optionalRoles.has(role)) continue
    const matches = Object.entries(runners).flatMap(([runner, names]) =>
      names.filter(name => mapping === undefined ? name === role : runner + ':' + name === mapping)
        .map(name => runner + ':' + name))
    if (matches.length === 1) tasks[role] = matches[0]
    else if (matches.length > 1) errors.push(`Ambiguous ${role}: ${matches.join(', ')}. Use --${role} runner:task`)
    else errors.push(`Missing ${role}. Use --${role} runner:task`)
  }
  if (errors.length) throw new Error([...errors, list].join('\n'))
  return { tasks, list, source, urlTimeout, mapped: flags.serve !== undefined || saved.serve !== undefined }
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

function savedSecrets() {
  try {
    return secretMatcher(read().state)
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT'
    return () => !missing
  }
}

export async function runTask(task: string) {
  const [runner, ...args] = command(task)
  if (runner === 'mise') checkTrust()
  const before = savedSecrets()
  const child = spawn(runner, args, { stdio: ['ignore', 'ignore', 'pipe'], detached: true })
  const tail: string[] = []
  createInterface({ input: child.stderr, crlfDelay: Infinity }).on('line', line => {
    tail.push(stripVTControlCharacters(line))
    if (tail.length > 20) tail.shift()
  })
  const stop = () => {
    if (child.pid) process.kill(-child.pid, 'SIGTERM')
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  try {
    const [code] = await once(child, 'close')
    if (code !== 0) {
      const after = savedSecrets()
      const sensitive = /(?:authorization|cookie|password|secret|token|private[_-]?key)["']?\s*[:=]|bearer\s+/i
      const lines = tail.map(line => before(line) || after(line) || sensitive.test(line) ? '[redacted]' : line)
      throw new Error([`${task} failed`, ...lines].join('\n'))
    }
  } finally {
    process.off('SIGTERM', stop)
    process.off('SIGINT', stop)
  }
}
