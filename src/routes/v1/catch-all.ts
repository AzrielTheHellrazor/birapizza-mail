import { Hono } from 'hono'
import { z } from 'zod'
import { requireFeature } from '../../lib/features.js'
import { parseBody } from '../../lib/validation.js'
import { type CatchAllService, serializeCatchAll } from '../../services/catch-all.js'
import type { AppEnv } from '../../types.js'

const SetBody = z.object({ domain: z.string().min(3).max(253), account_id: z.uuid() })

/** `/v1/catch-all`: which account receives mail for unknown addresses of each domain. */
export function v1CatchAllRoutes(catchAll: CatchAllService) {
  return new Hono<AppEnv>()
    .use(requireFeature('catch_all'))
    .get('/', async (c) =>
      c.json({ catch_all: (await catchAll.list(c.get('app'))).map(serializeCatchAll) }),
    )
    .put('/', async (c) => {
      const body = await parseBody(c, SetBody)
      const row = await catchAll.set(c.get('app'), body.domain, body.account_id)
      return c.json({ catch_all: serializeCatchAll(row) })
    })
    .delete('/:domain', async (c) => {
      await catchAll.remove(c.get('app'), c.req.param('domain'))
      return c.body(null, 204)
    })
}
