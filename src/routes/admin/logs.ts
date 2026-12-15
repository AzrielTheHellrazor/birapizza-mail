import { Hono } from 'hono'
import type { Db } from '../../db/client.js'
import { parseWith } from '../../lib/validation.js'
import { LogQuerySchema, logStats, queryLogs } from '../../logs/query.js'

/**
 * `GET /admin/logs`: filterable operational log, newest first.
 * Filters: level (minimum), category (comma list), app_id, account_id, q, since, until.
 * Paging: `before=<next_before>`; live tail: `after=<last id>` (oldest first).
 * `GET /admin/logs/stats?hours=24`: counts per level and category.
 */
export function adminLogRoutes(db: Db) {
  return new Hono()
    .get('/', async (c) => c.json(await queryLogs(db, parseWith(LogQuerySchema, c.req.query()))))
    .get('/stats', async (c) => {
      const hours = Math.min(Math.max(Number(c.req.query('hours') ?? 24) || 24, 1), 24 * 90)
      return c.json(await logStats(db, hours))
    })
}
