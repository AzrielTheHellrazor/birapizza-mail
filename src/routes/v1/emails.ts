import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { z } from 'zod'
import type { Db } from '../../db/client.js'
import { ApiError } from '../../lib/errors.js'
import { withIdempotency } from '../../lib/idempotency.js'
import { parseWith } from '../../lib/validation.js'
import { batchEmailSchema, type EmailService, sendEmailSchema } from '../../services/emails.js'
import { withTemplates } from '../../templates/expand.js'
import type { AppEnv } from '../../types.js'

const ListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().max(200).optional(),
})
const UpdateBody = z.object({ scheduled_at: z.iso.datetime({ offset: true }) })
const IdParam = z.uuid()

async function readJson<T extends z.ZodType>(c: Context, schema: T) {
  const text = await c.req.text()
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new ApiError(400, 'invalid_json', 'Request body must be valid JSON')
  }
  return { text, body: parseWith(schema, raw) }
}

/**
 * `/v1/emails`: Resend-compatible sending. `POST /` sends one email, `POST /batch` up to 100,
 * `GET /:id` returns its status. An `Idempotency-Key` header makes POSTs safe to retry.
 */
export function v1EmailRoutes(emails: EmailService, db: Db, maxMessageBytes: number) {
  // Attachments arrive base64 encoded: allow for the 4/3 overhead plus the JSON around them.
  const maxBody = Math.ceil((maxMessageBytes * 4) / 3) + 64 * 1024
  const limit = bodyLimit({
    maxSize: maxBody,
    onError: () => {
      throw new ApiError(413, 'payload_too_large', `Request bodies are limited to ${maxBody} bytes`)
    },
  })
  const id = (raw: string | undefined) => parseWith(IdParam, raw)

  const idempotent = async <T extends z.ZodType>(
    c: Context<AppEnv>,
    schema: T,
    run: (body: z.infer<T>) => Promise<{ status: ContentfulStatusCode; body: unknown }>,
  ) => {
    const { text, body } = await readJson(c, schema)
    const result = await withIdempotency(
      db,
      c.get('app').id,
      c.req.header('Idempotency-Key'),
      `${c.req.method} ${c.req.path}\n${text}`,
      () => run(body),
    )
    if (result.replayed) c.header('Idempotent-Replayed', 'true')
    return c.json(result.body as object, result.status as ContentfulStatusCode)
  }

  return new Hono<AppEnv>()
    .post('/', limit, (c) =>
      idempotent(c, withTemplates(sendEmailSchema, c.get('app').name), async (input) => {
        const message = await emails.send(c.get('app'), input)
        return { status: 200, body: { id: message.id } }
      }),
    )
    .post('/batch', limit, (c) =>
      idempotent(c, withTemplates(batchEmailSchema, c.get('app').name, true), async (inputs) => {
        const sent = await emails.sendBatch(c.get('app'), inputs)
        return { status: 200, body: { data: sent.map((m) => ({ id: m.id })) } }
      }),
    )
    .get('/', async (c) => {
      const q = parseWith(ListQuery, c.req.query())
      return c.json({ object: 'list', ...(await emails.list(c.get('app'), q)) })
    })
    .get('/:id', async (c) => c.json(await emails.get(c.get('app'), id(c.req.param('id')))))
    .patch('/:id', async (c) => {
      const { body } = await readJson(c, UpdateBody)
      return c.json(await emails.reschedule(c.get('app'), id(c.req.param('id')), body.scheduled_at))
    })
    .post('/:id/cancel', async (c) =>
      c.json(await emails.cancel(c.get('app'), id(c.req.param('id')))),
    )
}
