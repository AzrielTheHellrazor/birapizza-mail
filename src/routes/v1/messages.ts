import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import type { Mailbox, Message } from '../../db/schema.js'
import { ApiError } from '../../lib/errors.js'
import { requireFeature } from '../../lib/features.js'
import { parseBody, parseWith } from '../../lib/validation.js'
import type { AccountService } from '../../services/accounts.js'
import { decodeCursor, encodeCursor, type MessageStore } from '../../services/messages.js'
import { QuotaExceededError } from '../../services/quota.js'
import type { AppEnv } from '../../types.js'

/** JMAP keyword syntax (RFC 8621 4.1.1): 1-255 printable ASCII except `( ) { ] % * " \`. */
const keywordSchema = z
  .string()
  .regex(/^[\x21-\x7e]{1,255}$/, 'invalid keyword')
  .refine((k) => !/[(){\]%*"\\]/.test(k), 'invalid keyword')
const IdParam = z.uuid()
const ListQuery = z.object({
  mailbox: z.string().max(64).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(200).optional(),
})
const ImportQuery = z.object({
  mailbox: z.string().max(64).default('inbox'),
  keywords: z
    .string()
    .optional()
    .transform((s) => (s ? s.split(',').filter(Boolean) : []))
    .pipe(z.array(keywordSchema).max(50)),
})
const UpdateBody = z
  .object({
    keywords: z.array(keywordSchema).max(50).optional(),
    mailbox_ids: z.array(z.uuid()).min(1).max(50).optional(),
  })
  .refine((b) => b.keywords !== undefined || b.mailbox_ids !== undefined, 'nothing to update')

export function serializeMailbox(m: Mailbox & { total: number; unread: number }) {
  return {
    id: m.id,
    name: m.name,
    role: m.role,
    parent_id: m.parentId,
    sort_order: m.sortOrder,
    total: m.total,
    unread: m.unread,
  }
}

export function serializeMessage(m: Message, mailboxIds: string[]) {
  return {
    id: m.id,
    thread_id: m.threadId,
    mailbox_ids: mailboxIds,
    keywords: m.keywords,
    size: m.size,
    received_at: m.receivedAt.toISOString(),
    sent_at: m.sentAt?.toISOString() ?? null,
    message_id: m.messageIdHeader,
    in_reply_to: m.inReplyTo,
    references: m.references,
    subject: m.subject,
    from: m.from,
    to: m.to,
    cc: m.cc,
    bcc: m.bcc,
    reply_to: m.replyTo,
    preview: m.preview,
    has_attachment: m.hasAttachment,
  }
}

/** `/v1/accounts/:accountId/{mailboxes,messages}`: stored mail of one of the app's accounts. */
export function v1MessageRoutes(
  accounts: AccountService,
  store: MessageStore,
  maxMessageBytes: number,
) {
  const id = (raw: string | undefined) => parseWith(IdParam, raw)

  return new Hono<AppEnv>()
    .use(requireFeature('mailboxes'))
    .get('/:accountId/mailboxes', async (c) => {
      const account = await accounts.get(c.get('app'), id(c.req.param('accountId')))
      const list = await store.listMailboxes(account.id)
      return c.json({ mailboxes: list.map(serializeMailbox) })
    })
    .get('/:accountId/messages', async (c) => {
      const account = await accounts.get(c.get('app'), id(c.req.param('accountId')))
      const q = parseWith(ListQuery, c.req.query())
      const mailboxId = q.mailbox
        ? (await store.resolveMailbox(account.id, q.mailbox)).id
        : undefined
      const rows = await store.list(account.id, {
        mailboxId,
        limit: q.limit + 1,
        cursor: q.cursor ? decodeCursor(q.cursor) : undefined,
      })
      const page = rows.slice(0, q.limit)
      const last = page.at(-1)
      const boxes = await store.mailboxIdsOf(page.map((m) => m.id))
      return c.json({
        messages: page.map((m) => serializeMessage(m, boxes.get(m.id) ?? [])),
        next_cursor: rows.length > q.limit && last ? encodeCursor(last) : null,
      })
    })
    .post(
      '/:accountId/messages',
      bodyLimit({
        maxSize: maxMessageBytes,
        onError: () => {
          throw new ApiError(
            413,
            'message_too_large',
            `Messages are limited to ${maxMessageBytes} bytes`,
          )
        },
      }),
      async (c) => {
        const account = await accounts.get(c.get('app'), id(c.req.param('accountId')))
        const q = parseWith(ImportQuery, c.req.query())
        const contentType = c.req.header('content-type') ?? ''
        if (!contentType.toLowerCase().startsWith('message/rfc822')) {
          throw new ApiError(
            415,
            'unsupported_media_type',
            'Send the raw message as message/rfc822',
          )
        }
        const raw = Buffer.from(await c.req.arrayBuffer())
        if (raw.length === 0) throw new ApiError(400, 'validation_error', 'Message is empty')
        const mailbox = await store.resolveMailbox(account.id, q.mailbox)
        const message = await store
          .deliver(account.id, raw, {
            mailboxIds: [mailbox.id],
            keywords: q.keywords,
            enforceQuota: true,
          })
          .catch((err) => {
            if (err instanceof QuotaExceededError) {
              throw new ApiError(507, 'over_quota', err.message, { scope: err.scope })
            }
            throw err
          })
        return c.json({ message: serializeMessage(message, [mailbox.id]) }, 201)
      },
    )
    .get('/:accountId/messages/:messageId', async (c) => {
      const account = await accounts.get(c.get('app'), id(c.req.param('accountId')))
      const message = await store.get(account.id, id(c.req.param('messageId')))
      const [boxes, content] = await Promise.all([
        store.mailboxIdsOf([message.id]),
        store.content(message),
      ])
      return c.json({
        message: {
          ...serializeMessage(message, boxes.get(message.id) ?? []),
          text: content.text,
          html: content.html,
          attachments: content.attachments.map((a) => ({
            filename: a.filename,
            content_type: a.contentType,
            size: a.size,
            content_id: a.contentId,
          })),
        },
      })
    })
    .get('/:accountId/messages/:messageId/raw', async (c) => {
      const account = await accounts.get(c.get('app'), id(c.req.param('accountId')))
      const message = await store.get(account.id, id(c.req.param('messageId')))
      const raw = await store.raw(message)
      return c.body(new Uint8Array(raw), 200, { 'content-type': 'message/rfc822' })
    })
    .patch('/:accountId/messages/:messageId', async (c) => {
      const account = await accounts.get(c.get('app'), id(c.req.param('accountId')))
      const body = await parseBody(c, UpdateBody)
      const message = await store.update(account.id, id(c.req.param('messageId')), {
        keywords: body.keywords,
        mailboxIds: body.mailbox_ids,
      })
      const boxes = await store.mailboxIdsOf([message.id])
      return c.json({ message: serializeMessage(message, boxes.get(message.id) ?? []) })
    })
    .delete('/:accountId/messages/:messageId', async (c) => {
      const account = await accounts.get(c.get('app'), id(c.req.param('accountId')))
      await store.delete(account.id, id(c.req.param('messageId')))
      return c.body(null, 204)
    })
}
