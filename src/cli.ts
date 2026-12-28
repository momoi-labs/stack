#!/usr/bin/env node
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { loadUserConfig, resolveRexOption } from './config'
import { down, enterDirectory, formatInstances, instance, launch, listInstances, logs, smoke, withLock, type LogOptions } from './instance'
import { resolveLogFormat } from './logfmt'
import { discover, optionalRoles, roles, type Flags, type Role } from './tasks'

const usage = 'Usage: stack browser|terminal up|attach <id> | rex [attach] <id> | attach browser|terminal|rex <id> | up|open|smoke|down <id> | list|ps | logs [-f|--rex] <id> | tasks'

function logOptions(values: {
  follow?: boolean
  lines?: string
  'log-format'?: string
  server?: boolean
  browser?: boolean
  terminal?: boolean
  bootstrap?: boolean
  commands?: boolean
  rex?: boolean
  role?: string
  journal?: boolean
}): LogOptions {
  const selectors = [
    values.server ? 'server' : undefined,
    values.browser ? 'browser' : undefined,
    values.terminal ? 'terminal' : undefined,
    values.bootstrap ? 'bootstrap' : undefined,
    values.commands ? 'commands' : undefined,
    values.role !== undefined ? 'role' : undefined
  ].filter(Boolean)
  if (values.rex && (selectors.length > 0 || values.journal)) {
    throw new Error('Cannot combine --rex with other log selectors')
  }
  if (selectors.length > 1) {
    throw new Error('Choose only one of --server, --browser, --terminal, --bootstrap, --commands, or --role')
  }

  let role: Role | undefined
  if (values.role !== undefined) {
    if (!(roles as readonly string[]).includes(values.role)) {
      throw new Error(`Invalid role: ${values.role}. Expected one of ${roles.join(', ')}`)
    }
    role = values.role as Role
  }
  if (values.journal && (values.bootstrap || values.commands || (role && role !== 'serve'))) {
    throw new Error('Cannot combine --journal with --bootstrap, --commands, or --role')
  }

  let lines: number | undefined
  if (values.lines !== undefined) {
    if (!/^\d+$/.test(values.lines)) throw new Error('--lines must be a non-negative integer')
    lines = Number(values.lines)
  }
  const config = loadUserConfig()
  const format = resolveLogFormat(values['log-format'], config['log-format'])
  const target = values.browser ? 'browser' : values.terminal ? 'terminal' : values.server ? 'server' : undefined
  return {
    follow: !!values.follow,
    lines,
    format,
    target,
    role,
    bootstrap: !!values.bootstrap,
    commands: !!values.commands,
    rex: !!values.rex,
    journal: !!values.journal
  }
}

async function main() {
  process.umask(0o077)
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EPIPE') return
    throw error
  })
  for (const key of ['DEBUG', 'PWDEBUG', 'NODE_DEBUG']) delete process.env[key]
  process.env.PLAYWRIGHT_BROWSERS_PATH ||= join(homedir(), '.cache/ms-playwright')
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      yes: { type: 'boolean' },
      cwd: { type: 'string', short: 'C' },
      'url-timeout': { type: 'string' },
      target: { type: 'string' },
      json: { type: 'boolean' },
      follow: { type: 'boolean', short: 'f' },
      lines: { type: 'string', short: 'n' },
      'log-format': { type: 'string' },
      server: { type: 'boolean' },
      browser: { type: 'boolean' },
      terminal: { type: 'boolean' },
      bootstrap: { type: 'boolean' },
      commands: { type: 'boolean' },
      rex: { type: 'boolean' },
      'no-rex': { type: 'boolean' },
      role: { type: 'string' },
      journal: { type: 'boolean' },
      ...Object.fromEntries(roles.map(role => [role, { type: 'string' }]))
    }
  })
  const {
    help, yes, cwd, json, follow, lines, 'log-format': logFormat, server, browser, terminal, bootstrap, commands, rex,
    'no-rex': noRex, role, journal, ...flags
  }: {
    help?: boolean
    yes?: boolean
    cwd?: string
    json?: boolean
    follow?: boolean
    lines?: string
    'log-format'?: string
    server?: boolean
    browser?: boolean
    terminal?: boolean
    bootstrap?: boolean
    commands?: boolean
    rex?: boolean
    'no-rex'?: boolean
    role?: string
    journal?: boolean
  } & Flags = values
  if (help) return console.log(`Usage: stack <command> [options]

Commands
  browser up|attach <id>    Open or reopen a signed-in browser (attach works from any directory)
  open <id>                 Reopen or focus the signed-in browser (works from any directory)
  terminal up|attach <id>   Open or reopen a terminal with the project CLI (attach works from any directory)
  rex [attach] <id>         Open or focus the Rex panel with commands and logs (alias: attach rex <id>)
  up <id>                   Start the instance without a browser or terminal
  smoke <id>                Run the project's smoke test (works from any directory)
  down <id>                 Stop the instance and delete its state (works from any directory)
  list | ps                 List stack instances (works from any directory)
  logs [-f|--rex] <id>      Show, follow, or split logs in local Rex (works from any directory)
  tasks                     List project tasks and role mappings

Options
  -C, --cwd <dir>           Project directory for up and tasks
  --yes                     Skip the serve confirmation
  --url-timeout <seconds>   Set how long to wait for the server URL
  --target <name>           Use [targets.<name>] from .stack.toml at setup
  --json                    Output JSON (for list/ps)
  -f, --follow              Follow log output (for logs)
  -n, --lines <count>       Show the last <count> log lines (for logs)
  --log-format <pretty|json> Log output format, default pretty or STACK_LOG_FORMAT (for logs)
  --server                  Show app/server logs (default for logs)
  --bootstrap               Show bootstrap/setup logs (for logs)
  --commands                Show attach/open/stop commands for the instance (for logs)
  --browser                 Show browser unit logs (for logs)
  --terminal                Show terminal unit logs (for logs)
  --role <role>             Show a task role log (for logs)
  --journal                 Read systemd unit journal instead of log files (for logs)
  --rex                     Open a local Rex window in stack-apps (for up or logs)
  --no-rex                  Skip opening a Rex window during up (overrides STACK_REX / config.toml)

Task mappings (override .stack.toml)
${roles.map(role => `  --${role} runner:task`).join('\n')}

User config: ~/.config/stack/config.toml (rex = true, log-format = "pretty"|"json").
Set STACK_HEADLESS=1 for headless browser, STACK_REX=1 to open Rex on up, STACK_LOG_FORMAT=pretty|json.`)
  const [action, arg, id] = positionals
  if (action === 'tasks' && positionals.length === 1) {
    if (cwd !== undefined) enterDirectory(cwd)
    const { tasks, list } = discover(flags)
    console.log(list)
    console.log([...optionalRoles].join(', ') + ' require explicit mappings via flags or .stack.toml')
    for (const role of roles) if (tasks[role]) console.log(role + ' -> ' + tasks[role])
    return
  }
  if ((action === 'list' || action === 'ps') && positionals.length === 1) {
    if (cwd !== undefined) throw new Error('--cwd is only supported for up and tasks')
    const items = await listInstances()
    console.log(json ? JSON.stringify(items, null, 2) : formatInstances(items))
    return
  }
  if (action === 'logs' && positionals.length === 2) {
    if (cwd !== undefined) throw new Error('--cwd is only supported for up and tasks')
    const t = instance(arg)
    const opts = logOptions({
      follow, lines, 'log-format': logFormat, server, browser, terminal, bootstrap, commands, rex, role, journal
    })
    return opts.rex ? withLock(t, () => logs(t, opts)) : logs(t, opts)
  }
  if (
    (action === 'rex' && (positionals.length === 2 || (arg === 'attach' && positionals.length === 3))) ||
    (action === 'attach' && arg === 'rex' && positionals.length === 3)
  ) {
    if (cwd !== undefined) throw new Error('--cwd is only supported for up and tasks')
    const targetId = positionals.length === 2 ? arg : id
    const t = instance(targetId)
    const opts = logOptions({
      follow, lines, 'log-format': logFormat, server, browser, terminal, bootstrap, commands, rex: true, role, journal
    })
    return withLock(t, () => logs(t, opts))
  }
  if (action === 'attach' && (arg === 'browser' || arg === 'terminal') && positionals.length === 3) {
    if (cwd !== undefined) throw new Error('--cwd is only supported for up and tasks')
    const t = instance(id)
    return withLock(t, () => launch(t, arg, true, flags, false))
  }
  if (action === 'open' && positionals.length === 2) {
    if (cwd !== undefined) throw new Error('--cwd is only supported for up and tasks')
    const t = instance(arg)
    return withLock(t, () => launch(t, 'browser', true, flags, false))
  }
  if ((action === 'down' || action === 'smoke') && positionals.length === 2 && flags.target === undefined) {
    if (cwd !== undefined) throw new Error('--cwd is only supported for up and tasks')
    const t = instance(arg)
    return withLock(t, () => action === 'down' ? down(t) : smoke(t, flags))
  }
  if (action === 'up' && positionals.length === 2) {
    if (cwd !== undefined) enterDirectory(cwd)
    const t = instance(arg)
    const rexOpt = { ...resolveRexOption(rex, noRex), format: resolveLogFormat(logFormat, loadUserConfig()['log-format']) }
    return withLock(t, () => launch(t, undefined, false, flags, !!yes, rexOpt))
  }
  if ((action === 'browser' || action === 'terminal') && ['up', 'attach'].includes(arg) && positionals.length === 3) {
    if (arg === 'attach' && cwd !== undefined) throw new Error('--cwd is only supported for up and tasks')
    if (arg === 'up' && cwd !== undefined) enterDirectory(cwd)
    const t = instance(id)
    const rexOpt = arg === 'up'
      ? { ...resolveRexOption(rex, noRex), format: resolveLogFormat(logFormat, loadUserConfig()['log-format']) }
      : undefined
    return withLock(t, () => launch(t, action, arg === 'attach', flags, !!yes, rexOpt))
  }
  throw new Error(usage)
}

main().catch(error => {
  console.error('stack:', error.message)
  process.exitCode ||= 1
})
