import { Hono } from 'hono'
import { z } from 'zod'
import { localPartSchema } from '../../lib/local-part.js'
import { parseBody, parseWith } from '../../lib/validation.js'
import { type BaseAddressService, serializeBaseAddress } from '../../services/base-addresses.js'
import type { AppEnv } from '../../types.js'

const ClaimBody = z.object({ local_part: localPartSchema })
const AvailabilityQuery = z.object({ local_part: localPartSchema })
const IdParam = z.uuid()

/** `/v1/addresses`: send addresses the app holds on the shared base domain (`@bira.pizza`). */
export function v1AddressRoutes(addresses: BaseAddressService) {
  return new Hono<AppEnv>()
    .get('/', async (c) =>
      c.json({ addresses: (await addresses.list(c.get('app'))).map(serializeBaseAddress) }),
    )
    .get('/availability', async (c) => {
      const q = parseWith(AvailabilityQuery, c.req.query())
      return c.json(await addresses.availability(c.get('app'), q.local_part))
    })
    .post('/', async (c) => {
      const body = await parseBody(c, ClaimBody)
      const row = await addresses.claim(c.get('app'), body.local_part)
      return c.json({ address: serializeBaseAddress(row) }, 201)
    })
    .delete('/:id', async (c) => {
      await addresses.release(c.get('app'), parseWith(IdParam, c.req.param('id')))
      return c.body(null, 204)
    })
}
