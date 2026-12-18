import { Hono } from 'hono'
import { z } from 'zod'
import { requireFeature } from '../../lib/features.js'
import { parseBody, parseWith } from '../../lib/validation.js'
import {
  serializeDelivery,
  serializeWebhook,
  type WebhookService,
} from '../../services/webhooks.js'
import type { AppEnv } from '../../types.js'
import { WEBHOOK_EVENTS } from '../../webhooks/events.js'

const url = z.url({ protocol: /^https?$/ }).max(2000)
const events = z.array(z.enum(WEBHOOK_EVENTS)).min(1)
const CreateBody = z.object({ url, events })
const UpdateBody = z
  .object({ url: url.optional(), events: events.optional(), enabled: z.boolean().optional() })
  .refine((b) => Object.values(b).some((v) => v !== undefined), 'nothing to update')
const DeliveriesQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) })
const IdParam = z.uuid()

/** `/v1/webhooks`: endpoints that receive signed event notifications. */
export function v1WebhookRoutes(service: WebhookService) {
  const id = (raw: string | undefined) => parseWith(IdParam, raw)
  return new Hono<AppEnv>()
    .use(requireFeature('webhooks'))
    .post('/', async (c) => {
      const body = await parseBody(c, CreateBody)
      const { webhook, secret } = await service.create(c.get('app'), body)
      return c.json({ webhook: serializeWebhook(webhook), secret }, 201)
    })
    .get('/', async (c) =>
      c.json({ webhooks: (await service.list(c.get('app'))).map(serializeWebhook) }),
    )
    .get('/:id', async (c) =>
      c.json({ webhook: serializeWebhook(await service.get(c.get('app'), id(c.req.param('id')))) }),
    )
    .patch('/:id', async (c) => {
      const body = await parseBody(c, UpdateBody)
      const w = await service.update(c.get('app'), id(c.req.param('id')), body)
      return c.json({ webhook: serializeWebhook(w) })
    })
    .post('/:id/rotate-secret', async (c) =>
      c.json({ secret: await service.rotateSecret(c.get('app'), id(c.req.param('id'))) }),
    )
    .delete('/:id', async (c) => {
      await service.delete(c.get('app'), id(c.req.param('id')))
      return c.body(null, 204)
    })
    .get('/:id/deliveries', async (c) => {
      const q = parseWith(DeliveriesQuery, c.req.query())
      const rows = await service.deliveries(c.get('app'), id(c.req.param('id')), q.limit)
      return c.json({ deliveries: rows.map(serializeDelivery) })
    })
}
