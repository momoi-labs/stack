#!/usr/bin/env node
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { down, instance, launch, smoke, withLock } from './instance'
import { discover, optionalRoles, roles, type Flags } from './tasks'

const usage = 'Usage: stack browser|terminal up|attach <id> | smoke|down <id> | tasks'

async function main() {
  process.umask(0o077)
  for (const key of ['DEBUG', 'PWDEBUG', 'NODE_DEBUG']) delete process.env[key]
  process.env.PLAYWRIGHT_BROWSERS_PATH ||= join(homedir(), '.cache/ms-playwright')
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      yes: { type: 'boolean' },
      'url-timeout': { type: 'string' },
      ...Object.fromEntries(roles.map(role => [role, { type: 'string' }]))
    }
  })
  const { help, yes, ...flags }: { help?: boolean, yes?: boolean } & Flags = values
  if (help) return console.log(`Usage: stack <command> [options]

Commands
  browser up|attach <id>    Open a signed-in browser
  terminal up|attach <id>   Open a terminal with the project CLI
  smoke <id>                Run the project's smoke test
  down <id>                 Stop the instance and delete its state
  tasks                     List project tasks and role mappings

Options
  --yes                     Skip the serve confirmation
  --url-timeout <seconds>   Set how long to wait for the server URL

Task mappings (override .stack.toml)
${roles.map(role => `  --${role} runner:task`).join('\n')}

Set STACK_HEADLESS=1 to run the browser without a visible window.`)
  const [action, arg, id] = positionals
  if (action === 'tasks' && positionals.length === 1) {
    const { tasks, list } = discover(flags)
    console.log(list)
    console.log([...optionalRoles].join(', ') + ' require explicit mappings via flags or .stack.toml')
    for (const role of roles) if (tasks[role]) console.log(role + ' -> ' + tasks[role])
    return
  }
  if ((action === 'down' || action === 'smoke') && positionals.length === 2) {
    const t = instance(arg)
    return withLock(t, () => action === 'down' ? down(t) : smoke(t, flags))
  }
  if ((action === 'browser' || action === 'terminal') && ['up', 'attach'].includes(arg) && positionals.length === 3) {
    const t = instance(id)
    return withLock(t, () => launch(t, action, arg === 'attach', flags, !!yes))
  }
  throw new Error(usage)
}

main().catch(error => {
  console.error('stack:', error.message)
  process.exitCode ||= 1
})
