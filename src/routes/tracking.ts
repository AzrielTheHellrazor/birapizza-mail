import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import type { Db } from '../db/client.js'
import { outboundMessages } from '../db/schema.js'
import type { Logger } from '../lib/logger.js'
import { looksLikeMachine, PIXEL_GIF, type TrackingTokens } from '../tracking/tracking.js'
import type { AppEnv } from '../types.js'
import { recordEmailEvents } from '../webhooks/events.js'

/** `/t/o/:token` (open pixel) and `/t/c/:token` (click redirect): public, token-signed. */
export function trackingRoutes(db: Db, tokens: TrackingTokens, logger: Logger) {
  const record = async (
    token: string,
    kind: 'o' | 'c',
    req: { userAgent?: string; method: string },
  ) => {
    const t = tokens.verify(token)
    if (!t || t.kind !== kind) return null
    const [m] = await db
      .select({ id: outboundMessages.id, appId: outboundMessages.appId })
      .from(outboundMessages)
      .where(eq(outboundMessages.id, t.messageId))
    if (!m) return t
    const machine = looksLikeMachine(req.userAgent, req.method)
    await recordEmailEvents(db, [
      {
        appId: m.appId,
        messageId: m.id,
        recipient: t.recipient,
        type: kind === 'o' ? 'opened' : 'clicked',
        detail: kind === 'c' ? (t.url ?? null) : null,
        data: { machine, ...(kind === 'c' ? { link: t.url } : {}) },
      },
    ]).catch((err) => logger.error('tracking event failed', { error: String(err) }))
    return t
  }
  const meta = (c: { req: { header(n: string): string | undefined; method: string } }) => ({
    userAgent: c.req.header('user-agent'),
    method: c.req.method,
  })

  return new Hono<AppEnv>()
    .on(['GET', 'HEAD'], '/o/:token', async (c) => {
      // Always answer with the pixel, also for unknown tokens.
      await record(c.req.param('token').replace(/\.gif$/, ''), 'o', meta(c))
      return c.body(new Uint8Array(PIXEL_GIF), 200, {
        'content-type': 'image/gif',
        'cache-control': 'no-store, no-cache, must-revalidate, private',
      })
    })
    .on(['GET', 'HEAD'], '/c/:token', async (c) => {
      const t = await record(c.req.param('token'), 'c', meta(c))
      if (!t?.url) return c.text('Link not found', 404)
      return c.redirect(t.url, 302)
    })
}
