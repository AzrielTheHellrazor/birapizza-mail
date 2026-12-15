import { and, desc, eq } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import {
  type App,
  type Webhook,
  type WebhookDelivery,
  webhookDeliveries,
  webhooks,
} from '../db/schema.js'
import { ApiError, notFound } from '../lib/errors.js'
import { generateWebhookSecret } from '../webhooks/signature.js'

export const MAX_WEBHOOKS_PER_APP = 10

export function serializeWebhook(w: Webhook) {
  return {
    id: w.id,
    url: w.url,
    events: w.events,
    enabled: w.enabled,
    created_at: w.createdAt.toISOString(),
    updated_at: w.updatedAt.toISOString(),
  }
}

export function serializeDelivery(d: WebhookDelivery) {
  return {
    id: d.id,
    event_type: d.eventType,
    status: d.status,
    attempts: d.attempts,
    last_status_code: d.lastStatusCode,
    last_error: d.lastError,
    next_attempt_at: d.status === 'pending' ? d.nextAttemptAt.toISOString() : null,
    created_at: d.createdAt.toISOString(),
    payload: d.payload,
  }
}

/** Webhook endpoints of an app; every query is scoped to the calling app. */
export class WebhookService {
  constructor(private readonly db: Db) {}

  async create(app: App, input: { url: string; events: string[] }) {
    const existing = await this.db.$count(webhooks, eq(webhooks.appId, app.id))
    if (existing >= MAX_WEBHOOKS_PER_APP) {
      throw new ApiError(
        422,
        'too_many_webhooks',
        `At most ${MAX_WEBHOOKS_PER_APP} webhooks per app`,
      )
    }
    const secret = generateWebhookSecret()
    const [webhook] = await this.db
      .insert(webhooks)
      .values({ appId: app.id, url: input.url, events: [...new Set(input.events)], secret })
      .returning()
    if (!webhook) throw new Error('insert returned no row')
    return { webhook, secret }
  }

  list(app: App) {
    return this.db
      .select()
      .from(webhooks)
      .where(eq(webhooks.appId, app.id))
      .orderBy(webhooks.createdAt)
  }

  async get(app: App, id: string): Promise<Webhook> {
    const [w] = await this.db
      .select()
      .from(webhooks)
      .where(and(eq(webhooks.appId, app.id), eq(webhooks.id, id)))
    if (!w) throw notFound('Webhook')
    return w
  }

  async update(
    app: App,
    id: string,
    patch: { url?: string; events?: string[]; enabled?: boolean },
  ): Promise<Webhook> {
    await this.get(app, id)
    const [w] = await this.db
      .update(webhooks)
      .set({
        ...(patch.url !== undefined ? { url: patch.url } : {}),
        ...(patch.events !== undefined ? { events: [...new Set(patch.events)] } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(webhooks.appId, app.id), eq(webhooks.id, id)))
      .returning()
    if (!w) throw notFound('Webhook')
    return w
  }

  /** New signing secret; the old one stops working at once. */
  async rotateSecret(app: App, id: string) {
    await this.get(app, id)
    const secret = generateWebhookSecret()
    await this.db
      .update(webhooks)
      .set({ secret, updatedAt: new Date() })
      .where(and(eq(webhooks.appId, app.id), eq(webhooks.id, id)))
    return secret
  }

  async delete(app: App, id: string) {
    const deleted = await this.db
      .delete(webhooks)
      .where(and(eq(webhooks.appId, app.id), eq(webhooks.id, id)))
      .returning({ id: webhooks.id })
    if (deleted.length === 0) throw notFound('Webhook')
  }

  async deliveries(app: App, id: string, limit: number) {
    await this.get(app, id)
    return this.db
      .select()
      .from(webhookDeliveries)
      .where(and(eq(webhookDeliveries.appId, app.id), eq(webhookDeliveries.webhookId, id)))
      .orderBy(desc(webhookDeliveries.createdAt), desc(webhookDeliveries.id))
      .limit(limit)
  }
}
