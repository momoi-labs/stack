import { spawn } from 'node:child_process'
import { shortPath } from './logfmt'
import { serviceOrder, type Service } from './services'

export type PanelState = {
  id: string
  status: 'running' | 'starting' | 'failed' | 'stopped'
  units: Partial<Record<Service, string>>
  browserHeadless?: boolean
  readyMs?: number | null
  url: string | null
  root: string | null
  hasCli: boolean
  confirmStop?: boolean
  busy?: string
  feedback?: { time: string, text: string, kind: 'ok' | 'error' | 'info' }
}

function paint(text: string, code: string, color: boolean) {
  return color ? `\x1b[${code}m${text}\x1b[0m` : text
}

function formatUrl(url: string, color: boolean) {
  if (!color) return url
  const match = /^(https?:\/\/[^:/]+)(:\d+)(.*)$/.exec(url)
  if (!match) return paint(url, '36', true)
  return paint(match[1], '36', true) + paint(match[2], '1;36', true) + paint(match[3], '36', true)
}

function formatUnitList(units: Partial<Record<Service, string>>, browserHeadless?: boolean) {
  const items = serviceOrder.flatMap(service => {
    const state = units[service]
    if (!state) return []
    if (service === 'browser' && state === 'active' && browserHeadless) return ['browser (headless)']
    return [state === 'active' ? service : `${service} (${state})`]
  })
  return items.length ? items.join(', ') : 'none'
}

function formatStatus(state: PanelState, color: boolean) {
  if (state.status === 'running') {
    if (typeof state.readyMs === 'number' && Number.isFinite(state.readyMs)) {
      return `${paint('ready in', '2', color)} ${paint(String(Math.round(state.readyMs)), '1', color)} ${paint('ms', '2', color)}`
    }
    return paint('ready', '2', color)
  }
  if (state.status === 'failed') return paint('failed', '1;31', color)
  if (state.status === 'starting') return paint('starting', '36', color)
  return paint('stopped', '2', color)
}

function nowTime() {
  return new Date().toTimeString().slice(0, 8)
}

export function renderPanel(state: PanelState, color = true) {
  const pad = color ? '  ' : ''
  const arrow = paint('→', '32', color)
  const dimArrow = paint('→', '2;32', color)
  const key = (k: string) => paint(k, '1', color)
  const dim = (t: string) => paint(t, '2', color)

  const lines: string[] = []
  if (color) lines.push('')
  lines.push(`${pad}${paint('STACK', '1;32', color)} ${paint(state.id, '32', color)}  ${formatStatus(state, color)}`)
  lines.push('')

  if (state.url) {
    lines.push(`${pad}${arrow}  ${paint('Local:', '1', color)}    ${formatUrl(state.url, color)}`)
  }
  if (state.root) {
    lines.push(`${pad}${dimArrow}  ${dim('Project:')}  ${dim(shortPath(state.root))}`)
  }
  lines.push(`${pad}${dimArrow}  ${dim('Units:')}    ${dim(formatUnitList(state.units, state.browserHeadless))}`)

  const shortcuts = [
    `${key('o')} ${dim('open browser')}`,
    ...(state.hasCli ? [`${key('t')} ${dim('terminal')}`] : []),
    `${key('s')} ${dim('smoke')}`,
    `${key('d')} ${dim('stop')}`
  ].join(dim('  ·  '))
  lines.push('')
  lines.push(`${pad}${shortcuts}`)

  if (state.confirmStop) {
    lines.push('')
    lines.push(`${pad}${paint(`stop ${state.id}?`, '1;33', color)} ${dim('press')} ${key('y')} ${dim('to confirm,')} ${key('n')} ${dim('to cancel')}`)
  } else if (state.busy) {
    lines.push('')
    lines.push(`${pad}${dim(nowTime())} ${paint('[stack]', '1;36', color)} ${dim(state.busy)}`)
  } else if (state.feedback) {
    const code = state.feedback.kind === 'error' ? '31' : state.feedback.kind === 'ok' ? '32' : '2'
    lines.push('')
    lines.push(`${pad}${dim(state.feedback.time)} ${paint('[stack]', '1;36', color)} ${paint(state.feedback.text, code, color)}`)
  }

  return lines.join('\n')
}

function runCli(args: string[], { cwd, visible, detached }: { cwd?: string, visible?: boolean, detached?: boolean } = {}) {
  return new Promise<{ ok: boolean, output: string }>(resolve => {
    const env = { ...process.env }
    if (visible) delete env.STACK_HEADLESS
    const child = spawn(process.execPath, [require.resolve('./cli'), ...args], {
      cwd,
      env,
      detached: !!detached,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', error => resolve({ ok: false, output: error.message }))
    child.on('close', code => {
      const raw = (code === 0 ? stdout : stderr || stdout).trim()
      const lastLine = raw.split(/\r?\n/).filter(Boolean).pop() || (code === 0 ? 'done' : `exited with code ${code}`)
      resolve({ ok: code === 0, output: lastLine.replace(/^stack:\s*/, '') })
    })
  })
}

export async function runCommandsPanel(
  loadState: () => Promise<Omit<PanelState, 'confirmStop' | 'busy' | 'feedback'>>
) {
  const color = !process.env.NO_COLOR
  let confirmStop = false
  let busy: string | undefined
  let feedback: PanelState['feedback']
  let current = await loadState()
  let refreshing = false

  let lastRendered = ''
  const draw = (force = false) => {
    const output = renderPanel({ ...current, confirmStop, busy, feedback }, color)
    if (!force && output === lastRendered) return
    lastRendered = output
    process.stdout.write('\x1b[H' + output.replace(/\n/g, '\x1b[K\n') + '\x1b[K\x1b[J')
  }

  const refresh = async () => {
    if (refreshing) return
    refreshing = true
    try {
      current = await loadState()
      draw()
    } catch {} finally {
      refreshing = false
    }
  }

  const runAction = async (label: string, args: string[], opts?: { cwd?: string, visible?: boolean, detached?: boolean }) => {
    busy = label
    feedback = undefined
    draw()
    const result = await runCli(args, opts)
    busy = undefined
    try {
      current = await loadState()
    } catch {}
    feedback = { time: nowTime(), text: result.output, kind: result.ok ? 'ok' : 'error' }
    draw()
  }

  process.stdout.write('\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H')
  process.stdin.setRawMode(true)
  process.stdin.resume()
  process.stdin.setEncoding('utf8')

  const timer = setInterval(() => { void refresh() }, 2000)
  timer.unref()
  draw(true)

  const onResize = () => draw(true)

  await new Promise<void>(resolve => {
    const cleanup = () => {
      clearInterval(timer)
      process.stdin.off('data', onData)
      process.off('SIGINT', cleanup)
      process.off('SIGTERM', cleanup)
      process.stdout.off('resize', onResize)
      if (process.stdin.isTTY) process.stdin.setRawMode(false)
      process.stdin.pause()
      process.stdout.write('\x1b[?25h\x1b[?1049l')
      resolve()
    }

    const onData = (key: string) => {
      if (key === '\x03') return cleanup()
      if (busy) return
      if (confirmStop) {
        confirmStop = false
        if (key === 'y' || key === 'Y') {
          void runAction(`stopping ${current.id}...`, ['down', current.id], { detached: true })
        } else {
          feedback = { time: nowTime(), text: 'cancelled', kind: 'info' }
          draw()
        }
        return
      }
      if (key === 'q' || key === 'Q') return cleanup()
      if (key === 'o' || key === 'O') {
        void runAction(`opening browser for ${current.id}...`, ['open', current.id], { visible: true })
      } else if ((key === 't' || key === 'T') && current.hasCli) {
        void runAction(`opening terminal for ${current.id}...`, ['terminal', 'attach', current.id])
      } else if (key === 's' || key === 'S') {
        if (!current.root) {
          feedback = { time: nowTime(), text: 'project directory unavailable', kind: 'error' }
          draw()
        } else {
          void runAction(`running smoke for ${current.id}...`, ['smoke', current.id], { cwd: current.root })
        }
      } else if (key === 'd' || key === 'D') {
        confirmStop = true
        feedback = undefined
        draw()
      }
    }

    process.stdin.on('data', onData)
    process.once('SIGINT', cleanup)
    process.once('SIGTERM', cleanup)
    process.stdout.on('resize', onResize)
  })
}
