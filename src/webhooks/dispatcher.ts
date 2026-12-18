import { eq, inArray, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { type WebhookDelivery, webhookDeliveries, webhooks } from '../db/schema.js'
import { PRODUCT } from '../lib/brand.js'
import type { Logger } from '../lib/logger.js'
import { webhookHeaders } from './signature.js'

/** Seconds to wait before attempt n+1; after the last entry the delivery is marked failed. */
export const WEBHOOK_RETRY_SCHEDULE = [5, 30, 120, 600, 1800, 3600, 7200, 14400, 28800]
const LEASE_SECONDS = 120

export interface WebhookDispatcherOptions {
  db: Db
  logger: Logger
  fetch?: typeof fetch
  timeoutMs?: number
  batchSize?: number
  concurrency?: number
  pollIntervalMs?: number
  now?: () => Date
}

/** Posts queued webhook deliveries to their endpoints, with retries. */
export class WebhookDispatcher {
  private timer: NodeJS.Timeout | null = null
  private running: Promise<unknown> | null = null
  private stopped = false
  private readonly o: Required<Omit<WebhookDispatcherOptions, 'fetch'>> & { fetch: typeof fetch }

  constructor(opts: WebhookDispatcherOptions) {
    this.o = {
      fetch: opts.fetch ?? fetch,
      timeoutMs: 10_000,
      batchSize: 50,
      concurrency: 8,
      pollIntervalMs: 1000,
      now: () => new Date(),
      ...opts,
    }
  }

  start() {
    this.stopped = false
    const loop = async () => {
      if (this.stopped) return
      this.running = this.tick().catch((err) =>
        this.o.logger.error('webhook tick failed', { error: String(err) }),
      )
      const n = await this.running
      if (!this.stopped) this.timer = setTimeout(loop, n ? 0 : this.o.pollIntervalMs)
    }
    void loop()
  }

  async stop() {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    await this.running
  }

  /** Claims and sends one batch of due deliveries. Returns how many were claimed. */
  async tick(): Promise<number> {
    const now = this.o.now().toISOString()
    const rows = await this.o.db.execute<{ id: string }>(sql`
      update ${webhookDeliveries}
      set locked_until = ${now}::timestamptz + make_interval(secs => ${LEASE_SECONDS})
      where id in (
        select id from ${webhookDeliveries}
        where status = 'pending'
          and next_attempt_at <= ${now}::timestamptz
          and (locked_until is null or locked_until < ${now}::timestamptz)
        order by next_attempt_at
        limit ${this.o.batchSize}
        for update skip locked
      )
      returning id`)
    const ids = [...rows].map((r) => r.id)
    if (ids.length === 0) return 0
    const claimed = await this.o.db
      .select({ delivery: webhookDeliveries, webhook: webhooks })
      .from(webhookDeliveries)
      .innerJoin(webhooks, eq(webhooks.id, webhookDeliveries.webhookId))
      .where(inArray(webhookDeliveries.id, ids))
    const queue = [...claimed]
    await Promise.all(
      Array.from({ length: Math.min(this.o.concurrency, queue.length) }, async () => {
        for (let job = queue.shift(); job; job = queue.shift()) {
          await this.send(job.delivery, job.webhook).catch((err) =>
            this.o.logger.error('webhook delivery failed', { error: String(err) }),
          )
        }
      }),
    )
    return ids.length
  }

  private async send(d: WebhookDelivery, w: typeof webhooks.$inferSelect) {
    if (!w.enabled) {
      // Endpoint was disabled after the event was queued: drop it without posting.
      await this.finish(d, 'failed', null, 'endpoint disabled')
      return
    }
    const body = JSON.stringify(d.payload)
    const msgId = `msg_${d.id}`
    const ts = Math.floor(this.o.now().getTime() / 1000)
    let status: number | null = null
    let error: string | null = null
    try {
      const res = await this.o.fetch(w.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': `${PRODUCT}-webhooks/1`,
          ...webhookHeaders(w.secret, msgId, ts, body),
        },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(this.o.timeoutMs),
      })
      status = res.status
      await res.body?.cancel()
      if (res.ok) return await this.finish(d, 'succeeded', status, null)
      error = `HTTP ${status}`
    } catch (err) {
      error = String(err).slice(0, 500)
    }
    const attempts = d.attempts + 1
    const delay = WEBHOOK_RETRY_SCHEDULE[attempts - 1]
    if (delay === undefined) return await this.finish(d, 'failed', status, error)
    await this.o.db
      .update(webhookDeliveries)
      .set({
        attempts,
        lastStatusCode: status,
        lastError: error,
        lockedUntil: null,
        nextAttemptAt: new Date(this.o.now().getTime() + delay * 1000),
        updatedAt: this.o.now(),
      })
      .where(eq(webhookDeliveries.id, d.id))
  }

  private async finish(
    d: WebhookDelivery,
    status: 'succeeded' | 'failed',
    code: number | null,
    error: string | null,
  ) {
    await this.o.db
      .update(webhookDeliveries)
      .set({
        status,
        attempts: d.attempts + 1,
        lastStatusCode: code,
        lastError: error,
        lockedUntil: null,
        updatedAt: this.o.now(),
      })
      .where(eq(webhookDeliveries.id, d.id))
    if (status === 'failed') {
      this.o.logger.warn('webhook gave up', { delivery_id: d.id, webhook_id: d.webhookId, error })
    }
  }
}
