import { Hono } from 'hono'
import { z } from 'zod'
import { requireFeature } from '../../lib/features.js'
import { parseBody, parseWith } from '../../lib/validation.js'
import { type DomainService, serializeDomain } from '../../services/domains.js'
import type { AppEnv } from '../../types.js'

const CreateBody = z.object({ domain: z.string().trim().min(4).max(253) })
const IdParam = z.uuid()

/** `/v1/domains`: the calling app's own mail domains. */
export function v1DomainRoutes(domains: DomainService) {
  const id = (raw: string | undefined) => parseWith(IdParam, raw)
  return new Hono<AppEnv>()
    .use(requireFeature('custom_domains'))
    .post('/', async (c) => {
      const app = c.get('app')
      const d = await domains.add(app, (await parseBody(c, CreateBody)).domain)
      return c.json({ domain: serializeDomain(d), records: await domains.records(app, d) }, 201)
    })
    .get('/', async (c) =>
      c.json({ domains: (await domains.list(c.get('app'))).map(serializeDomain) }),
    )
    .get('/:id', async (c) => {
      const app = c.get('app')
      const d = await domains.get(app, id(c.req.param('id')))
      return c.json({ domain: serializeDomain(d), records: await domains.records(app, d) })
    })
    .post('/:id/verify', async (c) => {
      const { domain, checks } = await domains.verify(c.get('app'), id(c.req.param('id')))
      return c.json({ domain: serializeDomain(domain), checks })
    })
    .delete('/:id', async (c) => {
      await domains.remove(c.get('app'), id(c.req.param('id')))
      return c.body(null, 204)
    })
}
