import { lt, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { logEvents } from '../db/schema.js'
import type { Logger } from '../lib/logger.js'

export type LogLevel = 'info' | 'warn' | 'error'
export const LOG_LEVELS: readonly LogLevel[] = ['info', 'warn', 'error']
export const LOG_CATEGORIES = [
  'http',
  'smtp_in',
  'outbound',
  'webhook',
  'jmap',
  'imap',
  'system',
] as const
export type LogCategory = (typeof LOG_CATEGORIES)[number]

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Requests that would only flood the log: health probes, the panel's pages and its reads.
 * Admin writes (POST, PATCH, DELETE) stay in as an audit trail.
 */
const QUIET_PATHS = /^\/(health(\/|$)|admin\/ui(\/|$))/
const isQuietRequest = (fields: Record<string, unknown>) =>
  typeof fields.path === 'string' &&
  (QUIET_PATHS.test(fields.path) || (fields.method === 'GET' && fields.path.startsWith('/admin/')))

export function categoryOf(msg: string): LogCategory {
  const word = msg.split(' ', 1)[0]
  switch (word) {
    case 'request':
      return 'http'
    case 'smtp':
      return 'smtp_in'
    case 'outbound':
    case 'submission':
    case 'bounce':
    case 'blocklist':
    case 'guard':
      return 'outbound'
    case 'webhook':
      return 'webhook'
    case 'jmap':
      return 'jmap'
    case 'imap':
      return 'imap'
    default:
      return 'system'
  }
}

interface Pending {
  time: Date
  level: LogLevel
  category: string
  message: string
  appId: string | null
  accountId: string | null
  fields: Record<string, unknown>
}

export interface LogSinkOptions {
  /** Flush at least this often. */
  flushMs?: number
  /** Drop new events (and count them) above this many unflushed ones. */
  maxBuffer?: number
  /** Delete events older than this many days. 0 keeps them forever. */
  retentionDays?: number
  /** Where the sink reports its own failures (never back into itself). */
  fallback?: Logger
}

/**
 * Buffers log events in memory and writes them to `log_events` in batches. Logging never
 * waits for or fails because of the database: on errors the batch is dropped and reported
 * on stdout.
 */
export class LogSink {
  private buffer: Pending[] = []
  private dropped = 0
  private flushing: Promise<void> | null = null
  private timer: NodeJS.Timeout | null = null
  private pruneTimer: NodeJS.Timeout | null = null
  private readonly flushMs: number
  private readonly maxBuffer: number
  private readonly retentionDays: number

  constructor(
    private readonly db: Db,
    private readonly o: LogSinkOptions = {},
  ) {
    this.flushMs = o.flushMs ?? 1000
    this.maxBuffer = o.maxBuffer ?? 5000
    this.retentionDays = o.retentionDays ?? 30
  }

  push(level: LogLevel, message: string, fields: Record<string, unknown> = {}) {
    const category = categoryOf(message)
    if (category === 'http' && isQuietRequest(fields)) return
    if (this.buffer.length >= this.maxBuffer) {
      this.dropped++
      return
    }
    const { app_id, account_id, ...rest } = fields
    this.buffer.push({
      time: new Date(),
      level,
      category,
      message: message.slice(0, 500),
      appId: typeof app_id === 'string' && UUID.test(app_id) ? app_id : null,
      accountId: typeof account_id === 'string' && UUID.test(account_id) ? account_id : null,
      fields: jsonSafe(rest),
    })
  }

  /** Writes everything buffered so far. Safe to call concurrently. */
  async flush(): Promise<void> {
    while (this.flushing) await this.flushing
    if (this.buffer.length === 0 && this.dropped === 0) return
    const batch = this.buffer.splice(0, 500)
    if (this.dropped > 0) {
      batch.push({
        time: new Date(),
        level: 'warn',
        category: 'system',
        message: 'log events dropped (buffer full)',
        appId: null,
        accountId: null,
        fields: { count: this.dropped },
      })
      this.dropped = 0
    }
    this.flushing = this.db
      .insert(logEvents)
      .values(batch)
      .then(() => undefined)
      .catch((err) => {
        this.o.fallback?.error('log sink write failed', { error: String(err), lost: batch.length })
      })
      .finally(() => {
        this.flushing = null
      })
    await this.flushing
    if (this.buffer.length > 0) await this.flush()
  }

  /** Deletes events older than the retention window; returns how many. */
  async prune(now = new Date()): Promise<number> {
    if (this.retentionDays <= 0) return 0
    const cutoff = new Date(now.getTime() - this.retentionDays * 86_400_000)
    let total = 0
    for (;;) {
      // Small batches: no long lock on a big table.
      const rows = await this.db.execute<{ n: number }>(sql`
        with gone as (
          delete from ${logEvents} where ${logEvents.id} in (
            select ${logEvents.id} from ${logEvents} where ${lt(logEvents.time, cutoff)} limit 5000
          ) returning 1
        ) select count(*)::int as n from gone`)
      const n = Number(rows[0]?.n ?? 0)
      total += n
      if (n < 5000) return total
    }
  }

  start() {
    this.timer = setInterval(() => void this.flush(), this.flushMs)
    this.timer.unref()
    const prune = () =>
      this.prune().catch((err) =>
        this.o.fallback?.error('log prune failed', { error: String(err) }),
      )
    void prune()
    this.pruneTimer = setInterval(prune, 3_600_000)
    this.pruneTimer.unref()
  }

  async stop() {
    if (this.timer) clearInterval(this.timer)
    if (this.pruneTimer) clearInterval(this.pruneTimer)
    await this.flush()
  }
}

/** Makes fields storable as JSON: errors to strings, buffers and long strings shortened. */
function jsonSafe(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue
    if (v instanceof Error) out[k] = v.message
    else if (Buffer.isBuffer(v)) out[k] = `<${v.length} bytes>`
    else if (typeof v === 'string') out[k] = v.length > 2000 ? `${v.slice(0, 2000)}…` : v
    else if (typeof v === 'bigint') out[k] = v.toString()
    else out[k] = v
  }
  // Drop anything JSON can't represent (cycles, functions) instead of failing the batch.
  try {
    return JSON.parse(JSON.stringify(out))
  } catch {
    return { unserializable: true }
  }
}

/** A logger that writes to `base` and also stores info+ events in `sink`. */
export function teeLogger(base: Logger, sink: LogSink): Logger {
  return {
    debug: base.debug,
    info(msg, fields) {
      base.info(msg, fields)
      sink.push('info', msg, fields)
    },
    warn(msg, fields) {
      base.warn(msg, fields)
      sink.push('warn', msg, fields)
    },
    error(msg, fields) {
      base.error(msg, fields)
      sink.push('error', msg, fields)
    },
  }
}
