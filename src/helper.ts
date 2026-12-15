import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { isAbsolute, join } from 'node:path'
import type { BrowserContext, Page } from 'playwright-core'

type State = Awaited<ReturnType<BrowserContext['storageState']>> & { credentials?: { privateKey: string }[] }
type Options = { url: string, caFile?: string, state?: State }
type Saved = Options & { version: 1, state: State }

function paths() {
  const dir = process.env.STACK_DIR!
  const hash = createHash('sha256').update(dir).digest('hex').slice(0, 16)
  return {
    dir, file: join(dir, 'browser.json'), home: join(dir, 'chromium'),
    tmp: join(process.env.XDG_RUNTIME_DIR!, 'stack', '.' + hash)
  }
}

export function hostFor(url: string) {
  if (typeof url !== 'string' || !URL.canParse(url)) throw new Error('Invalid browser URL')
  const target = new URL(url)
  const host = target.hostname.replace(/^\[|\]$/g, '')
  const validHost = isIP(host) ? host === '::1' || host.startsWith('127.') : /^[a-z0-9.-]+$/.test(host)
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password || !validHost) {
    throw new Error('Expected a local HTTP or HTTPS URL')
  }
  return host
}

function checkCA(caFile: string) {
  if (typeof caFile !== 'string' || !isAbsolute(caFile) || !realpathSync(caFile).startsWith(paths().dir + '/') ||
      !statSync(caFile).isFile()) throw new Error('Expected caFile inside STACK_DIR')
}

function validate(saved: Saved) {
  const { version, url, state, caFile } = saved
  hostFor(url)
  if (version !== 1 || !Array.isArray(state?.cookies) || !Array.isArray(state.origins) ||
      !state.cookies.every(cookie => typeof cookie?.name === 'string' && typeof cookie.value === 'string') ||
      !state.origins.every(origin => typeof origin?.origin === 'string' && Array.isArray(origin.localStorage)) ||
      (state.credentials !== undefined && !Array.isArray(state.credentials))) {
    throw new Error('Invalid browser.json v1')
  }
  if (caFile !== undefined) checkCA(caFile)
  return saved
}

export function read(): Saved {
  const { file } = paths()
  const stat = lstatSync(file)
  if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) throw new Error('Expected browser.json mode 600')
  try {
    return validate(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    throw new Error('Invalid browser.json v1')
  }
}

export async function save(page: Page, { url = page.url(), caFile }: { url?: string, caFile?: string } = {}) {
  const { file } = paths()
  const state = await page.context().storageState({ credentials: true })
  const saved = validate({ version: 1, url, caFile, state })
  writeFileSync(file + '.tmp', JSON.stringify(saved), { mode: 0o600, flag: 'wx' })
  renameSync(file + '.tmp', file)
}

function trust(home: string, caFile: string) {
  checkCA(caFile)
  const db = join(home, '.pki/nssdb')
  mkdirSync(db, { recursive: true })
  const cert = (...args: string[]) => execFileSync('certutil', ['-d', 'sql:' + db, ...args], {
    env: { HOME: home, PATH: '/usr/bin' }, stdio: 'ignore'
  })
  if (!existsSync(db + '/cert9.db')) cert('-N', '--empty-password')
  cert('-A', '-n', 'stack', '-t', 'C,,', '-i', caFile)
}

export function displayEnv(): Record<string, string> {
  const env: Record<string, string> = { LANG: 'C.UTF-8' }
  for (const key of ['WAYLAND_DISPLAY', 'DISPLAY', 'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_CURRENT_DESKTOP']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return env
}

export function browserTmp() {
  return paths().tmp
}

async function launch({ url, caFile, state }: Options, persistent: boolean) {
  const host = hostFor(url)
  const { home, tmp } = paths()
  for (const dir of [home, tmp]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (realpathSync(dir) !== dir || (statSync(dir).mode & 0o777) !== 0o700) throw new Error('Invalid Chromium directory')
  }
  if (caFile !== undefined) trust(home, caFile)
  const { chromium } = await import('playwright-core')
  const headless = !persistent || process.env.STACK_HEADLESS === '1'
  const context = await chromium.launchPersistentContext(persistent ? join(home, 'profile') : '', {
    executablePath: chromium.executablePath(), headless,
    env: { ...displayEnv(), HOME: home, TMPDIR: tmp, PATH: '/usr/bin' },
    args: ['--no-proxy-server', '--disable-save-password-bubble',
      ...(!isIP(host) ? ['--host-resolver-rules=MAP ' + host + ' 127.0.0.1'] : []),
      ...(!headless && process.env.WAYLAND_DISPLAY ? ['--ozone-platform=wayland'] : [])],
    viewport: headless ? { width: 1440, height: 960 } : null
  })
  try {
    if (state) await context.setStorageState(state)
    else await context.credentials.install()
    const page = context.pages()[0] || await context.newPage()
    await page.goto(url)
    return { page, context }
  } catch (error) {
    await context.close()
    throw error
  }
}

export const open = (options: Options) => launch(options, false)
export const show = () => launch(read(), true)
