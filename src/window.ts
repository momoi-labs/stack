import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import type { BrowserContext, Page } from 'playwright-core'
import { displayEnv, show } from './helper'

export function cliConfig() {
  const env: Record<string, string> = Object.create(null)
  for (const line of readFileSync(process.env.STACK_DIR + '/cli.env', 'utf8').split(/\r?\n/)) {
    if (!line) continue
    const entry = /^([A-Za-z_][A-Za-z_0-9]*)=(.*)$/.exec(line)
    if (!entry) throw new Error('Invalid cli.env')
    env[entry[1]] = entry[2]
  }
  let first
  try {
    first = JSON.parse(env.STACK_CLI_FIRST)
  } catch {
    throw new Error('Invalid STACK_CLI_FIRST')
  }
  if (!Array.isArray(first) || !first.length || !first.every(arg => typeof arg === 'string')) {
    throw new Error('Invalid STACK_CLI_FIRST')
  }
  return { env, first }
}

async function terminal() {
  const { env, first } = cliConfig()
  const id = process.env.STACK_ID!
  const script = `set -e
    printf '$ '
    printf '%q ' "$@"
    printf '\\n'
    "$@"
    touch "$HOME/cli.ready"
    export PS1="[\${0}] $ "
    exec /bin/bash --noprofile --norc -i`
  const child = spawn('ghostty', ['--config-default-files=false', '--gtk-single-instance=false',
    '--title=stack ' + id, '-e', '/bin/bash', '--noprofile', '--norc', '-c', script, id, ...first], {
    env: { ...env, ...displayEnv(), HOME: process.env.STACK_HOME, HISTFILE: '/dev/null', PATH: env.PATH || process.env.PATH },
    stdio: 'ignore'
  })
  const [code] = await once(child, 'exit')
  process.exitCode = code || 0
}

export function watchPages(context: BrowserContext, graceMs = 250) {
  let closeTimer: ReturnType<typeof setTimeout> | undefined
  const maybeClose = () => {
    if (closeTimer) clearTimeout(closeTimer)
    if (context.pages().length > 0) return
    closeTimer = setTimeout(() => {
      if (context.pages().length === 0) void context.close().catch(() => {})
    }, graceMs)
    closeTimer.unref()
  }
  const watchPage = (page: Page) => {
    if (closeTimer) {
      clearTimeout(closeTimer)
      closeTimer = undefined
    }
    page.on('close', maybeClose)
  }
  for (const page of context.pages()) watchPage(page)
  context.on('page', watchPage)
  maybeClose()
}

async function launch() {
  const dir = process.env.STACK_DIR
  if (!dir || !existsSync(dir + '/ready')) throw new Error('Instance not ready')
  if (process.argv[2] === 'terminal') return terminal()
  const { context } = await show()
  writeFileSync(dir + '/visible', process.env.STACK_HEADLESS === '1' ? 'headless\n' : 'visible\n')
  watchPages(context)
  await context.waitForEvent('close', { timeout: 0 })
}

if (require.main === module) launch().catch(error => {
  console.error('stack:', error instanceof Error ? error.message : String(error))
  process.exit(1)
})
