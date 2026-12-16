import { and, desc, eq, gte, ilike, inArray, lt, lte, or, type SQL, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Db } from '../db/client.js'
import { type LogEvent, logEvents } from '../db/schema.js'
import { LOG_CATEGORIES, LOG_LEVELS } from './sink.js'

export const LogQuerySchema = z.object({
  /** Lowest level to show: `warn` shows warn and error. */
  level: z.enum(['info', 'warn', 'error']).optional(),
  category: z
    .string()
    .transform((v) =>
      v
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.enum(LOG_CATEGORIES)).min(1))
    .optional(),
  app_id: z.uuid().optional(),
  account_id: z.uuid().optional(),
  /** Substring of the message or any field value. */
  q: z.string().trim().min(1).max(200).optional(),
  since: z.iso.datetime({ offset: true }).optional(),
  until: z.iso.datetime({ offset: true }).optional(),
  /** Cursor: only events with a smaller id (the previous page's `next_before`). */
  before: z.coerce.number().int().positive().optional(),
  /** Only events with a larger id, oldest first (for live tailing). */
  after: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
})
export type LogQuery = z.infer<typeof LogQuerySchema>

/** `onlyApps` limits the result to these apps (a guest's own apps). */
export async function queryLogs(db: Db, q: LogQuery, onlyApps?: string[]) {
  const where: SQL[] = []
  if (onlyApps) where.push(onlyApps.length ? inArray(logEvents.appId, onlyApps) : sql`false`)
  if (q.level) where.push(inArray(logEvents.level, LOG_LEVELS.slice(LOG_LEVELS.indexOf(q.level))))
  if (q.category) where.push(inArray(logEvents.category, q.category))
  if (q.app_id) where.push(eq(logEvents.appId, q.app_id))
  if (q.account_id) where.push(eq(logEvents.accountId, q.account_id))
  if (q.since) where.push(gte(logEvents.time, new Date(q.since)))
  if (q.until) where.push(lte(logEvents.time, new Date(q.until)))
  if (q.before) where.push(lt(logEvents.id, q.before))
  if (q.after !== undefined) where.push(sql`${logEvents.id} > ${q.after}`)
  if (q.q) {
    const pattern = `%${q.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`
    where.push(
      or(ilike(logEvents.message, pattern), sql`${logEvents.fields}::text ilike ${pattern}`) as SQL,
    )
  }
  const tailing = q.after !== undefined
  const rows = await db
    .select()
    .from(logEvents)
    .where(and(...where))
    .orderBy(tailing ? logEvents.id : desc(logEvents.id))
    .limit(q.limit)
  return {
    events: rows.map(serializeLogEvent),
    next_before: !tailing && rows.length === q.limit ? rows[rows.length - 1]?.id : null,
  }
}

export function serializeLogEvent(e: LogEvent) {
  return {
    id: e.id,
    time: e.time.toISOString(),
    level: e.level,
    category: e.category,
    message: e.message,
    app_id: e.appId,
    account_id: e.accountId,
    fields: e.fields,
  }
}

/** Counts per level and category over the last `hours`, for the overview. */
export async function logStats(db: Db, hours = 24) {
  const since = new Date(Date.now() - hours * 3_600_000)
  const rows = await db
    .select({
      level: logEvents.level,
      category: logEvents.category,
      count: sql<number>`count(*)::int`,
    })
    .from(logEvents)
    .where(gte(logEvents.time, since))
    .groupBy(logEvents.level, logEvents.category)
  return { since: since.toISOString(), counts: rows }
}
