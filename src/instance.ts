import { once } from 'node:events'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { browserTmp, hostFor, read } from './helper'
import { active, checkSecrets, checkUnused, removeDockerResources, start, stopServices, waitFor, type Window } from './services'
import { command, confirmServe, discover, optionalRoles, runTask, TaskFailure, type Flags, type Tasks } from './tasks'
import { cliConfig } from './window'

export function instance(id: string) {
  if (!/^[a-z0-9][a-z0-9-]{0,49}$/.test(id)) throw new Error('Expected a lowercase instance ID')
  const runtime = process.env.XDG_RUNTIME_DIR
  if (!runtime || !isAbsolute(runtime)) throw new Error('Expected XDG_RUNTIME_DIR')
  const dir = join(runtime, 'stack', id)
  const home = join(dir, 'home')
  Object.assign(process.env, {
    STACK_ID: id, STACK_DIR: dir, STACK_HOME: home, STACK_LOGIN_HELPER: require.resolve('./helper')
  })
  return { id, dir, home, marker: dir + '/.stack', ready: dir + '/ready', url: dir + '/url' }
}

type Instance = ReturnType<typeof instance>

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
  let info: { id: string, dir: string, root: string, tasks: Tasks, optionalMapped?: boolean }
  try {
    info = JSON.parse(readFileSync(t.marker, 'utf8'))
  } catch {
    throw new Error('Invalid instance marker')
  }
  if (info.id !== t.id || info.dir !== t.dir || !isAbsolute(info.root) || !info.tasks) throw new Error('Wrong instance marker')
  if (!info.optionalMapped) for (const role of optionalRoles) delete info.tasks[role]
  process.env.TMPDIR = t.dir
  return info
}

function create(t: Instance, tasks: Tasks) {
  const base = dirname(t.dir)
  mkdirSync(base, { recursive: true, mode: 0o700 })
  if (realpathSync(base) !== base) throw new Error('Linked instance directory')
  checkUnused()
  mkdirSync(t.dir, { mode: 0o700 })
  writeFileSync(t.marker, JSON.stringify({ id: t.id, dir: t.dir, root: process.cwd(), tasks, optionalMapped: true }), { flag: 'wx' })
  mkdirSync(t.home, { mode: 0o700 })
  process.env.TMPDIR = t.dir
}

export async function down(t: Instance, keepLog?: string) {
  stopServices()
  try {
    removeDockerResources()
  } finally {
    if (existsSync(t.dir)) await cleanup(t, load(t), lstatSync(t.marker).ino, keepLog)
  }
}

function asError(error: unknown) {
  return error instanceof Error ? error : new Error(String(error))
}

async function cleanup(t: Instance, info: ReturnType<typeof load>, inode: number, keepLog?: string) {
  let failure
  if (existsSync(info.root) && info.tasks.down) {
    const retry = existsSync(join(t.dir, 'down.log'))
    try {
      process.chdir(info.root)
      await runTask('down', info.tasks.down)
    } catch (error) {
      failure = asError(error)
      keepLog = error instanceof TaskFailure ? error.log : undefined
      if (retry) failure.message += `\nFix the task or remove ${t.dir}`
    }
  }
  if (load(t).root !== info.root || lstatSync(t.marker).ino !== inode) throw new Error('Instance changed')
  rmSync(browserTmp(), { recursive: true, force: true })
  const remove = (path: string) => rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  if (!keepLog && !failure) return remove(t.dir)
  for (const name of readdirSync(t.dir)) {
    const path = join(t.dir, name)
    if (path !== keepLog && path !== t.marker) remove(path)
  }
  if (failure) throw failure
  if (info.tasks.down) {
    writeFileSync(t.marker + '.tmp', JSON.stringify({ ...info, tasks: {} }), { flag: 'wx' })
    renameSync(t.marker + '.tmp', t.marker)
  }
}

function ready(t: Instance) {
  return existsSync(t.ready) && active('server')
}

export async function smoke(t: Instance, flags: Flags) {
  const current = existsSync(t.dir) ? load(t) : undefined
  if (current?.root !== process.cwd() || !ready(t)) throw new Error('Instance not ready')
  const { tasks } = discover({ ...current.tasks, ...flags })
  const { state } = read()
  await runTask('smoke', tasks.smoke!)
  checkSecrets(state)
  console.log('smoke passed')
}

async function open(t: Instance, window: Window) {
  const file = window === 'browser' ? t.dir + '/visible' : t.home + '/cli.ready'
  const running = active(window)
  if (!running) {
    rmSync(file, { force: true })
    start(window, [process.execPath, require.resolve('./window'), window])
  }
  await waitFor(file, window, window + ' did not become ready')
  console.log(window + (running ? ' already running ' : ' ready ') + t.id)
}

function checkInterrupted() {
  if (process.exitCode) throw new Error('Setup interrupted')
}

async function setup(t: Instance, window: Window, { tasks, list, urlTimeout }: ReturnType<typeof discover>) {
  const interrupt = (signal: string) => {
    process.exitCode = signal === 'SIGINT' ? 130 : 143
  }
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  try {
    if (tasks.build) await runTask('build', tasks.build)
    checkInterrupted()
    start('server', command(tasks.serve!))
    const duration = urlTimeout === 1 ? '1 second' : urlTimeout + ' seconds'
    await waitFor(t.url, 'server', `${tasks.serve} did not write $STACK_DIR/url within ${duration}\n${list}`, urlTimeout)
    hostFor(readFileSync(t.url, 'utf8').trim())
    checkInterrupted()
    await runTask('login', tasks.login!)
    read()
    if (tasks.cli) {
      await runTask('cli', tasks.cli)
      cliConfig()
    }
    checkInterrupted()
    if (!active('server')) throw new Error('Server stopped during setup')
    writeFileSync(t.ready, '')
    await open(t, window)
    checkInterrupted()
  } catch (error) {
    try {
      await down(t, error instanceof TaskFailure ? error.log : undefined)
    } catch (cleanupError) {
      const original = error instanceof TaskFailure ? error.summary : asError(error).message
      throw new Error(`${original}\n${asError(cleanupError).message}`)
    }
    throw error
  } finally {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
  }
}

export async function launch(t: Instance, window: Window, attach: boolean, flags: Flags, yes: boolean) {
  const current = existsSync(t.dir) ? load(t) : undefined
  if (current && current.root !== process.cwd()) throw new Error('Wrong project directory')
  const running = current && ready(t)
  const project = discover(running ? { ...current.tasks, ...flags } : flags)
  if (window === 'terminal' && !(running ? current.tasks.cli : project.tasks.cli)) {
    const hint = project.hasCliTask ? ' (map one with --cli runner:task at setup)' : ''
    throw new Error(basename(process.cwd()) + ' has no CLI' + hint)
  }
  if (running) return open(t, window)
  if (attach) throw new Error(`Instance not ready. Run stack ${window} up ${t.id}`)
  if (!yes) await confirmServe(project)
  if (current) await down(t)
  create(t, project.tasks)
  await setup(t, window, project)
}
