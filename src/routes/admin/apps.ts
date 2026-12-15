import { Hono } from 'hono'
import { z } from 'zod'
import type { Db } from '../../db/client.js'
import { appSlugSchema } from '../../lib/slug.js'
import { parseBody, parseWith } from '../../lib/validation.js'
import { dkimTxt, ensureDkimKey } from '../../outbound/dkim.js'
import { type AppService, serializeApp, serializeKey } from '../../services/apps.js'
import type { AppEnv } from '../../types.js'

const nameSchema = z.string().trim().min(1).max(100)
const CreateAppBody = z.object({ slug: appSlugSchema, name: nameSchema })
const UpdateAppBody = z
  .object({
    name: nameSchema.optional(),
    status: z.enum(['active', 'suspended']).optional(),
    daily_send_limit: z.number().int().min(0).max(1_000_000).optional(),
  })
  .refine(
    (b) => b.name !== undefined || b.status !== undefined || b.daily_send_limit !== undefined,
    'nothing to update',
  )
const CreateKeyBody = z.object({ name: nameSchema })
const PauseBody = z.object({ reason: z.string().trim().min(1).max(500).optional() })
const IdParam = z.uuid()

export function adminAppRoutes(apps: AppService, db: Db, mxHost: string) {
  const id = (raw: string | undefined) => parseWith(IdParam, raw)

  return new Hono<AppEnv>()
    .post('/', async (c) => {
      const body = await parseBody(c, CreateAppBody)
      return c.json({ app: serializeApp(await apps.create(body)) }, 201)
    })
    .get('/', async (c) => c.json({ apps: (await apps.list()).map(serializeApp) }))
    .get('/:id', async (c) => c.json({ app: serializeApp(await apps.get(id(c.req.param('id')))) }))
    .patch('/:id', async (c) => {
      const body = await parseBody(c, UpdateAppBody)
      const app = await apps.update(id(c.req.param('id')), {
        name: body.name,
        status: body.status,
        dailySendLimit: body.daily_send_limit,
      })
      return c.json({ app: serializeApp(app) })
    })
    .post('/:id/pause', async (c) => {
      const body = await parseBody(c, PauseBody)
      const app = await apps.pauseSending(
        id(c.req.param('id')),
        `admin: ${body.reason ?? 'paused by admin'}`,
      )
      return c.json({ app: serializeApp(app) })
    })
    .post('/:id/resume', async (c) => {
      const app = await apps.resumeSending(id(c.req.param('id')))
      return c.json({ app: serializeApp(app) })
    })
    .get('/:id/dns', async (c) => {
      // DNS records the app's mail domain needs; creates its DKIM key on first use.
      const app = await apps.get(id(c.req.param('id')))
      const key = await ensureDkimKey(db, app)
      const d = app.mailDomain
      return c.json({
        records: [
          { type: 'MX', name: d, value: mxHost, priority: 10 },
          { type: 'TXT', name: d, value: 'v=spf1 mx ~all' },
          { type: 'TXT', name: `${key.selector}._domainkey.${d}`, value: dkimTxt(key) },
          { type: 'TXT', name: `_dmarc.${d}`, value: `v=DMARC1; p=none; adkim=s; aspf=r` },
        ],
      })
    })
    .post('/:id/keys', async (c) => {
      const body = await parseBody(c, CreateKeyBody)
      const { key, record } = await apps.createKey(id(c.req.param('id')), body.name)
      // The plain key is returned exactly once.
      return c.json({ api_key: { ...serializeKey(record), key } }, 201)
    })
    .get('/:id/keys', async (c) =>
      c.json({ api_keys: (await apps.listKeys(id(c.req.param('id')))).map(serializeKey) }),
    )
    .delete('/:id/keys/:keyId', async (c) => {
      const record = await apps.revokeKey(id(c.req.param('id')), id(c.req.param('keyId')))
      return c.json({ api_key: serializeKey(record) })
    })
}
