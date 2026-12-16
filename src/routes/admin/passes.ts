import { Hono } from 'hono'
import { z } from 'zod'
import { parseBody, parseWith } from '../../lib/validation.js'
import { serializeApp } from '../../services/apps.js'
import {
  createPassSchema,
  type PassService,
  serializePass,
  updatePassSchema,
} from '../../services/passes.js'
import type { AppEnv } from '../../types.js'

const IdParam = z.uuid()

/** `/admin/passes`: developer invites. The code is returned once, on create. */
export function adminPassRoutes(passes: PassService) {
  const id = (raw: string | undefined) => parseWith(IdParam, raw)
  return new Hono<AppEnv>()
    .post('/', async (c) => {
      const { pass, code } = await passes.create(await parseBody(c, createPassSchema))
      return c.json({ pass: serializePass(pass, 0), code }, 201)
    })
    .get('/', async (c) =>
      c.json({ passes: (await passes.list()).map((r) => serializePass(r.pass, r.apps)) }),
    )
    .get('/:id', async (c) => {
      const pass = await passes.get(id(c.req.param('id')))
      const apps = await passes.appsOf(pass.id)
      return c.json({ pass: serializePass(pass, apps.length), apps: apps.map(serializeApp) })
    })
    .patch('/:id', async (c) => {
      const pass = await passes.update(id(c.req.param('id')), await parseBody(c, updatePassSchema))
      return c.json({ pass: serializePass(pass) })
    })
}
