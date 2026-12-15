import { Hono } from 'hono'
import { z } from 'zod'
import { localPartSchema, passwordSchema } from '../../lib/local-part.js'
import { parseBody, parseWith } from '../../lib/validation.js'
import { type AccountService, serializeAccount } from '../../services/accounts.js'
import type { AppEnv } from '../../types.js'

const displayNameSchema = z.string().trim().min(1).max(200).nullable()

const CreateBody = z.object({
  local_part: localPartSchema,
  display_name: displayNameSchema.optional(),
  /** Omit to let the service generate one; it is returned once. */
  password: passwordSchema.optional(),
})
const UpdateBody = z
  .object({ display_name: displayNameSchema.optional(), password: passwordSchema.optional() })
  .refine((b) => b.display_name !== undefined || b.password !== undefined, 'nothing to update')
const ListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(320).optional(),
})
const IdParam = z.uuid()

/** `/v1/accounts`: mailboxes under the calling app's mail domain. */
export function v1AccountRoutes(accounts: AccountService) {
  const id = (raw: string | undefined) => parseWith(IdParam, raw)

  return new Hono<AppEnv>()
    .post('/', async (c) => {
      const body = await parseBody(c, CreateBody)
      const { account, generatedPassword } = await accounts.create(c.get('app'), {
        localPart: body.local_part,
        displayName: body.display_name,
        password: body.password,
      })
      return c.json(
        {
          account: serializeAccount(account),
          ...(generatedPassword ? { password: generatedPassword } : {}),
        },
        201,
      )
    })
    .get('/', async (c) => {
      const q = parseWith(ListQuery, c.req.query())
      const rows = await accounts.list(c.get('app'), { limit: q.limit + 1, after: q.cursor })
      const page = rows.slice(0, q.limit)
      const next = rows.length > q.limit ? page.at(-1)?.address : undefined
      return c.json({ accounts: page.map(serializeAccount), next_cursor: next ?? null })
    })
    .get('/:id', async (c) =>
      c.json({
        account: serializeAccount(await accounts.get(c.get('app'), id(c.req.param('id')))),
      }),
    )
    .patch('/:id', async (c) => {
      const body = await parseBody(c, UpdateBody)
      const account = await accounts.update(c.get('app'), id(c.req.param('id')), {
        displayName: body.display_name,
        password: body.password,
      })
      return c.json({ account: serializeAccount(account) })
    })
    .delete('/:id', async (c) => {
      await accounts.delete(c.get('app'), id(c.req.param('id')))
      return c.body(null, 204)
    })
}
