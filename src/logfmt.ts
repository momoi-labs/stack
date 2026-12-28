import { homedir } from 'node:os'

export type LogFormat = 'pretty' | 'json'
export type LogLevel = 'TRACE' | 'DEBUG' | 'INFO' | 'WARN' | 'ERROR'

export type LogRecord = {
  timestamp: string
  level: LogLevel
  target: string
  message: string
  'service.name': string
  [key: string]: unknown
}

const validLevels = new Set<string>(['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR'])
const omitPrettyKeys = new Set([
  'timestamp', 'level', 'target', 'message', 'service.name',
  'stack.id', 'stack.phase', 'stack.stream', 'duration_ms'
])

export function resolveLogFormat(flag?: string, configDefault?: LogFormat): LogFormat {
  const value = flag ?? (process.env.STACK_LOG_FORMAT || undefined) ?? configDefault ?? 'pretty'
  if (value === 'pretty' || value === 'json') return value
  throw new Error('--log-format must be "pretty" or "json"')
}

export function roundMs(durationMs: number) {
  return Math.round(durationMs * 1000) / 1000
}

export function makeRecord(
  level: LogLevel,
  target: string,
  message: string,
  fields: Record<string, unknown> = {}
): LogRecord {
  const record: LogRecord = {
    timestamp: new Date().toISOString(),
    level,
    target,
    message,
    'service.name': 'stack'
  }
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) record[key] = value
  }
  return record
}

export function parseStructuredLine(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    return
  }
}

export function isLogEvent(obj: Record<string, unknown>) {
  return typeof obj.message === 'string' && typeof obj.level === 'string' && validLevels.has(obj.level.toUpperCase())
}

function paint(text: string, code: string, color: boolean) {
  return color ? `\x1b[${code}m${text}\x1b[0m` : text
}

function shortTime(timestamp: unknown) {
  if (typeof timestamp !== 'string') return ''
  const parsed = new Date(timestamp)
  if (!Number.isNaN(parsed.getTime())) {
    const hh = String(parsed.getHours()).padStart(2, '0')
    const mm = String(parsed.getMinutes()).padStart(2, '0')
    const ss = String(parsed.getSeconds()).padStart(2, '0')
    return `${hh}:${mm}:${ss}`
  }
  const match = /T(\d{2}:\d{2}:\d{2})/.exec(timestamp)
  return match ? match[1] : timestamp
}

function formatDuration(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return
  if (value >= 1000) return `${(value / 1000).toFixed(2)}s`
  if (value >= 10) return `${Math.round(value)}ms`
  return `${Number(value.toFixed(1))}ms`
}

export function shortPath(value: string) {
  const home = homedir()
  const compact = value.startsWith(home + '/') ? '~' + value.slice(home.length) : value
  if (compact.length <= 42) return compact
  const parts = compact.split('/').filter(Boolean)
  if (parts.length >= 2) return `…/${parts.slice(-2).join('/')}`
  return compact
}

function formatFieldValue(value: unknown) {
  if (typeof value === 'string') {
    return value === '' || /[\s"=\r\n]/.test(value) ? JSON.stringify(value) : value
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return String(value)
  return JSON.stringify(value)
}

function scopeFor(record: Record<string, unknown>) {
  const target = typeof record.target === 'string' ? record.target : 'stack'
  if (target === 'stack::task' && typeof record['stack.role'] === 'string') return record['stack.role']
  if (target === 'stack::window' && typeof record['stack.window'] === 'string') return record['stack.window']
  const parts = target.split('::')
  return parts[parts.length - 1] || 'stack'
}

function scopeColor(scope: string) {
  switch (scope) {
    case 'bootstrap': return '36'
    case 'server':
    case 'http': return '35'
    case 'seed': return '33'
    case 'browser':
    case 'terminal': return '32'
    default: return '34'
  }
}

function statusColor(code: number) {
  if (code >= 500) return '1;31'
  if (code >= 400) return '33'
  return '32'
}

function levelStyle(level: string, message: string, httpStatus?: number) {
  if (level === 'ERROR') return '1;31'
  if (level === 'WARN') return '33'
  if (level === 'DEBUG' || level === 'TRACE') return '2;34'
  if (httpStatus !== undefined) {
    if (httpStatus >= 500) return '1;31'
    if (httpStatus >= 400) return '33'
    return '32'
  }
  if (/(ready|completed|attached|passed|loaded|seeded)$/.test(message)) return '32'
  return '36'
}

export function formatPretty(record: Record<string, unknown>, color = false) {
  const target = typeof record.target === 'string' ? record.target : 'stack'
  const level = String(record.level).toUpperCase()
  const message = String(record.message)

  if (target === 'stack::task' && message === 'task output' && typeof record.line === 'string') {
    const isErr = record['stack.stream'] === 'stderr'
    const bar = paint('|', isErr ? '33' : '2', color)
    const text = isErr ? paint(record.line, '33', color) : paint(record.line, '2', color)
    return `${bar} ${text}`
  }

  const time = shortTime(record.timestamp)
  const scope = scopeFor(record)
  const consumed = new Set<string>(omitPrettyKeys)
  if (target === 'stack::task' && typeof record['stack.role'] === 'string') consumed.add('stack.role')
  if (target === 'stack::window' && typeof record['stack.window'] === 'string') consumed.add('stack.window')
  if (typeof record['stack.role'] === 'string' && record['stack.phase'] === 'startup') consumed.add('stack.role')

  const httpMethod = typeof record['http.request.method'] === 'string' ? record['http.request.method'] : undefined
  const urlPath = typeof record['url.path'] === 'string' ? record['url.path'] : undefined
  const httpStatus = typeof record['http.response.status_code'] === 'number' ? record['http.response.status_code'] : undefined

  let body = message
  const inlineParts: string[] = []

  if (httpMethod && urlPath) {
    consumed.add('http.request.method')
    consumed.add('url.path')
    if (httpStatus !== undefined) consumed.add('http.response.status_code')
    const statusText = httpStatus !== undefined ? ' ' + paint(String(httpStatus), statusColor(httpStatus), color) : ''
    body = `${paint(httpMethod, '1', color)} ${urlPath}${statusText}`
  } else if (target === 'stack::task' && message === 'task started' && typeof record['stack.task'] === 'string') {
    consumed.add('stack.task')
    body = record['stack.task']
  } else if (target === 'stack::task' && message === 'task completed') {
    consumed.add('stack.task')
    body = 'completed'
  } else if (target === 'stack::task' && message === 'task failed') {
    consumed.add('stack.task')
    body = paint('failed', '1;31', color)
  } else if (target === 'stack::server' && message === 'server starting' && typeof record['stack.task'] === 'string') {
    consumed.add('stack.task')
    body = record['stack.task']
  } else if (target === 'stack::server' && message === 'server ready') {
    consumed.add('stack.task')
    body = 'ready'
  } else if (target === 'stack::window' && message.startsWith('window ')) {
    body = message.slice('window '.length)
  }

  if (typeof record['stack.url'] === 'string') {
    consumed.add('stack.url')
    inlineParts.push(paint(record['stack.url'], '4;36', color))
  }
  if (typeof record['stack.root'] === 'string') {
    consumed.add('stack.root')
    inlineParts.push(paint(shortPath(record['stack.root']), '2', color))
  }

  for (const [key, value] of Object.entries(record)) {
    if (consumed.has(key) || value === undefined) continue
    if (key === 'error') {
      inlineParts.push(`${paint('error', '31', color)}=${paint(formatFieldValue(value), '31', color)}`)
    } else {
      inlineParts.push(`${paint(key, '2', color)}=${formatFieldValue(value)}`)
    }
  }

  const duration = formatDuration(record.duration_ms)
  if (duration) inlineParts.push(paint(duration, '2', color))

  const prefix = `${paint(time, '2', color)} ${paint(level, levelStyle(level, message, httpStatus), color)} ${paint(scope + ':', scopeColor(scope), color)}`
  const renderedBody = level === 'ERROR' ? paint(body, '1;31', color) : body
  const extras = inlineParts.length ? ' ' + inlineParts.join(' ') : ''
  return `${prefix} ${renderedBody}${extras}`
}

export function createLineFormatter(
  format: LogFormat,
  { target, id, color = false }: { target: string, id: string, color?: boolean }
) {
  let currentFile: string | undefined
  return (rawLine: string): string | undefined => {
    const header = /^==> (.+) <==$/.exec(rawLine)
    if (header) {
      currentFile = header[1]
      return format === 'json' ? undefined : rawLine
    }
    if (format === 'json' && rawLine === '') return undefined
    const parsed = parseStructuredLine(rawLine)
    if (parsed) {
      if (isLogEvent(parsed)) {
        return format === 'json' ? JSON.stringify(parsed) : formatPretty(parsed, color)
      }
      return format === 'json' ? JSON.stringify(parsed) : rawLine
    }
    if (format === 'pretty') return rawLine
    return JSON.stringify(makeRecord('INFO', target, 'log line', {
      'stack.id': id,
      ...(currentFile ? { 'stack.file': currentFile } : {}),
      line: rawLine
    }))
  }
}
