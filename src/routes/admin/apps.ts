import { Hono } from 'hono'
import { z } from 'zod'
import { appSlugSchema } from '../../lib/slug.js'
import { parseBody, parseWith } from '../../lib/validation.js'
import { type AppService, serializeApp, serializeKey } from '../../services/apps.js'
import type { AppEnv } from '../../types.js'

const nameSchema = z.string().trim().min(1).max(100)
const CreateAppBody = z.object({ slug: appSlugSchema, name: nameSchema })
const UpdateAppBody = z
  .object({ name: nameSchema.optional(), status: z.enum(['active', 'suspended']).optional() })
  .refine((b) => b.name !== undefined || b.status !== undefined, 'nothing to update')
const CreateKeyBody = z.object({ name: nameSchema })
const IdParam = z.uuid()

export function adminAppRoutes(apps: AppService) {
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
      return c.json({ app: serializeApp(await apps.update(id(c.req.param('id')), body)) })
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
