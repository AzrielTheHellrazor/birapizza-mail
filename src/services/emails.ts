import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, gt, inArray, lt, or } from 'drizzle-orm'
import addressparser from 'nodemailer/lib/addressparser/index.js'
import MailComposer from 'nodemailer/lib/mail-composer/index.js'
import { z } from 'zod'
import type { Db } from '../db/client.js'
import {
  type App,
  emailEvents,
  mailAccounts,
  type OutboundMessage,
  outboundMessages,
  outboundRecipients,
} from '../db/schema.js'
import { ApiError, notFound } from '../lib/errors.js'
import type { Logger } from '../lib/logger.js'
import type { OutboundQueue } from '../outbound/queue.js'
import { addTracking, type TrackingTokens } from '../tracking/tracking.js'
import type { UnsubscribeTokens } from '../unsubscribe/token.js'
import { recordEmailEvents } from '../webhooks/events.js'
import { assertOwnAddress, domainOf } from './domains.js'
import type { MessageStore } from './messages.js'

export const MAX_RECIPIENTS = 50
export const MAX_BATCH = 100
export const MAX_SCHEDULE_DAYS = 30

const ADDRESS =
  /^[^\s@<>()",;:\\]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i
const TAG_PART = /^[A-Za-z0-9_-]{1,256}$/
/** Headers the composer owns; setting them through `headers` would produce a broken message. */
const RESERVED_HEADERS = new Set([
  'from',
  'to',
  'cc',
  'bcc',
  'subject',
  'reply-to',
  'message-id',
  'date',
  'mime-version',
  'content-type',
  'content-transfer-encoding',
  'dkim-signature',
  'return-path',
])

const addressList = z.union([z.string(), z.array(z.string()).max(MAX_RECIPIENTS)])

const attachmentSchema = z.object({
  filename: z.string().min(1).max(255),
  /** Base64 encoded file content. */
  content: z.base64(),
  content_type: z.string().max(255).optional(),
})

const baseEmail = {
  from: z.string().min(3).max(320),
  to: addressList,
  cc: addressList.optional(),
  bcc: addressList.optional(),
  reply_to: addressList.optional(),
  subject: z.string().max(998),
  html: z.string().optional(),
  text: z.string().optional(),
  headers: z.record(z.string().max(100), z.string().max(998)).optional(),
  tags: z
    .array(
      z.object({
        name: z.string().regex(TAG_PART, 'only letters, digits, _ and -'),
        value: z.string().regex(TAG_PART, 'only letters, digits, _ and -'),
      }),
    )
    .max(50)
    .optional(),
  /**
   * Adds one-click List-Unsubscribe headers (RFC 8058) for newsletter-style mail. Needs exactly
   * one recipient, since the link names who unsubscribes.
   */
  unsubscribe: z.boolean().optional(),
  /**
   * Delivery TTL: seconds, or `30s`/`15m`/`2h`/`1d`. Recipients not delivered within it (counted
   * from `scheduled_at` when given) are dropped with `email.expired`; the message also gets an
   * `Expires:` header (RFC 4021).
   */
  ttl: z
    .union([
      z.number().int(),
      z.string().regex(/^\d+(s|m|h|d)$/, 'seconds or a duration like 15m, 2h, 1d'),
    ])
    .optional(),
  /** Open / click tracking of the HTML body; missing keys follow the app's defaults. */
  tracking: z.object({ opens: z.boolean().optional(), clicks: z.boolean().optional() }).optional(),
}

/** RFC 5322 date-time in UTC. */
const rfc5322Date = (d: Date) => d.toUTCString().replace('GMT', '+0000')

const TTL_UNITS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86_400 }
/** Shortest and longest delivery TTL. The queue gives up after 5 days anyway. */
export const MIN_TTL_SECONDS = 30
export const MAX_TTL_SECONDS = 5 * 86_400

/** `ttl` in seconds. */
export function ttlSeconds(ttl: number | string): number {
  if (typeof ttl === 'number') return ttl
  const m = /^(\d+)([smhd])$/.exec(ttl)
  return Number(m?.[1]) * (TTL_UNITS[m?.[2] ?? 's'] ?? 1)
}

const needsBody = (e: { html?: string; text?: string }) =>
  e.html !== undefined || e.text !== undefined
const bodyIssue = { message: 'Provide html, text or both', path: ['html'] }

export const sendEmailSchema = z
  .object({
    ...baseEmail,
    attachments: z.array(attachmentSchema).max(20).optional(),
    scheduled_at: z.iso.datetime({ offset: true }).optional(),
  })
  .refine(needsBody, bodyIssue)

/** Batch entries: no attachments and no scheduling (same rule as Resend). */
export const batchEmailSchema = z
  .array(z.object(baseEmail).strict().refine(needsBody, bodyIssue))
  .min(1)
  .max(MAX_BATCH)

export type SendEmailInput = z.infer<typeof sendEmailSchema>

export interface EmailCursor {
  createdAt: Date
  id: string
}

function encodeCursor(m: Pick<OutboundMessage, 'createdAt' | 'id'>): string {
  return Buffer.from(`${m.createdAt.toISOString()}|${m.id}`).toString('base64url')
}

function decodeCursor(cursor: string): EmailCursor {
  const [at, id] = Buffer.from(cursor, 'base64url').toString().split('|')
  const createdAt = new Date(at ?? '')
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  if (!id || !uuid.test(id) || Number.isNaN(createdAt.getTime())) {
    throw new ApiError(400, 'validation_error', 'Invalid cursor')
  }
  return { createdAt, id }
}

function invalid(path: string, message: string): ApiError {
  return new ApiError(422, 'validation_error', message, [{ path, message }])
}

/** Parses `"Name <a@b>"` style input into normalized `{ name, address }` entries. */
function parseAddresses(path: string, value: string | string[] | undefined) {
  const items = value === undefined ? [] : Array.isArray(value) ? value : [value]
  const out: { name: string; address: string }[] = []
  for (const item of items) {
    const parsed = addressparser(item, { flatten: true })
    if (parsed.length !== 1 || !parsed[0] || !ADDRESS.test(parsed[0].address)) {
      throw invalid(path, `Invalid address: ${item}`)
    }
    out.push({ name: parsed[0].name, address: parsed[0].address.toLowerCase() })
  }
  return out
}

const formatAddress = (a: { name: string; address: string }) =>
  a.name ? `"${a.name.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}" <${a.address}>` : a.address

export interface BuiltEmail {
  /** Outbound message id, fixed in advance when tracking links need it. */
  id?: string
  raw: Buffer
  mailFrom: string
  recipients: string[]
  scheduledAt: Date | null
  expiresAt: Date | null
  summary: {
    fromHeader: string
    subject: string
    to: string[]
    cc: string[]
    bcc: string[]
    replyTo: string[]
    tags: { name: string; value: string }[]
  }
}

/**
 * Resend-style sending: turns API requests into MIME messages, hands them to the outbound queue,
 * keeps a copy in the sender's Sent mailbox and answers status queries.
 */
export class EmailService {
  constructor(
    private readonly db: Db,
    private readonly queue: OutboundQueue,
    private readonly store: MessageStore,
    private readonly logger: Logger,
    private readonly now: () => Date = () => new Date(),
    private readonly unsubscribe?: { tokens: UnsubscribeTokens; baseUrl: string },
    private readonly tracking?: { tokens: TrackingTokens; baseUrl: string },
  ) {}

  /** Validates and composes one message. Throws 422 on semantic errors. */
  async build(app: App, input: SendEmailInput, scheduling = true): Promise<BuiltEmail> {
    const from = parseAddresses('from', input.from)
    const sender = from[0]
    if (from.length !== 1 || !sender) throw invalid('from', 'Provide exactly one sender')
    await assertOwnAddress(this.db, app, sender.address)
    const to = parseAddresses('to', input.to)
    const cc = parseAddresses('cc', input.cc)
    const bcc = parseAddresses('bcc', input.bcc)
    const replyTo = parseAddresses('reply_to', input.reply_to)
    const recipients = [...new Set([...to, ...cc, ...bcc].map((a) => a.address))]
    if (recipients.length === 0) throw invalid('to', 'No recipients')
    if (recipients.length > MAX_RECIPIENTS) {
      throw invalid('to', `At most ${MAX_RECIPIENTS} recipients per message (to, cc and bcc)`)
    }

    for (const name of Object.keys(input.headers ?? {})) {
      if (!/^[\x21-\x39\x3b-\x7e]+$/.test(name))
        throw invalid(`headers.${name}`, 'Invalid header name')
      if (RESERVED_HEADERS.has(name.toLowerCase())) {
        throw invalid(`headers.${name}`, `Header ${name} is set by the service`)
      }
    }

    const headers: Record<string, string> = { ...input.headers }
    if (input.unsubscribe) {
      const lower = Object.keys(headers).map((h) => h.toLowerCase())
      if (lower.includes('list-unsubscribe') || lower.includes('list-unsubscribe-post')) {
        throw invalid('unsubscribe', 'Use either unsubscribe or your own List-Unsubscribe headers')
      }
      const only = recipients[0]
      if (recipients.length !== 1 || !only) {
        throw invalid('unsubscribe', 'unsubscribe needs exactly one recipient per message')
      }
      if (!this.unsubscribe) throw invalid('unsubscribe', 'Unsubscribe links are not configured')
      const url = `${this.unsubscribe.baseUrl.replace(/\/+$/, '')}/unsubscribe/${this.unsubscribe.tokens.create(app.id, only)}`
      headers['List-Unsubscribe'] = `<${url}>`
      headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click'
    }

    let scheduledAt: Date | null = null
    if (scheduling && input.scheduled_at) {
      scheduledAt = new Date(input.scheduled_at)
      const now = this.now().getTime()
      if (scheduledAt.getTime() > now + MAX_SCHEDULE_DAYS * 86_400_000) {
        throw invalid('scheduled_at', `Can be at most ${MAX_SCHEDULE_DAYS} days in the future`)
      }
      // A time in the past simply means "send now".
      if (scheduledAt.getTime() <= now) scheduledAt = null
    }

    let expiresAt: Date | null = null
    if (input.ttl !== undefined) {
      const seconds = ttlSeconds(input.ttl)
      if (!Number.isFinite(seconds) || seconds < MIN_TTL_SECONDS || seconds > MAX_TTL_SECONDS) {
        throw invalid(
          'ttl',
          `Between ${MIN_TTL_SECONDS} seconds and ${MAX_TTL_SECONDS / 86_400} days`,
        )
      }
      expiresAt = new Date((scheduledAt ?? this.now()).getTime() + seconds * 1000)
      for (const name of Object.keys(headers)) {
        if (name.toLowerCase() === 'expires') delete headers[name]
      }
      headers.Expires = rfc5322Date(expiresAt)
    }

    // Open / click tracking (decision Y5): per send, else the app default; HTML bodies only.
    const opens = input.tracking?.opens ?? app.trackOpens
    const clicks = input.tracking?.clicks ?? app.trackClicks
    let html = input.html
    let id: string | undefined
    if ((opens || clicks) && html !== undefined && this.tracking) {
      id = randomUUID()
      html = addTracking(html, {
        messageId: id,
        recipient: recipients.length === 1 ? (recipients[0] as string) : '*',
        opens,
        clicks,
        tokens: this.tracking.tokens,
        baseUrl: this.tracking.baseUrl,
      })
    }

    const raw = await new MailComposer({
      from: formatAddress(sender),
      to: to.map(formatAddress),
      cc: cc.map(formatAddress),
      replyTo: replyTo.map(formatAddress),
      subject: input.subject,
      text: input.text,
      html,
      headers,
      messageId: `<${randomUUID()}@${domainOf(sender.address)}>`,
      date: scheduledAt ?? this.now(),
      attachments: input.attachments?.map((a) => ({
        filename: a.filename,
        content: Buffer.from(a.content, 'base64'),
        contentType: a.content_type,
      })),
    })
      .compile()
      .build()

    return {
      ...(id ? { id } : {}),
      raw,
      mailFrom: sender.address,
      recipients,
      scheduledAt,
      expiresAt,
      summary: {
        fromHeader: formatAddress(sender),
        subject: input.subject,
        to: to.map((a) => a.address),
        cc: cc.map((a) => a.address),
        bcc: bcc.map((a) => a.address),
        replyTo: replyTo.map((a) => a.address),
        tags: input.tags ?? [],
      },
    }
  }

  /** Queues a built message and files a copy in the sender's Sent mailbox, if it is an account. */
  async submit(app: App, email: BuiltEmail): Promise<OutboundMessage> {
    const [account] = await this.db
      .select({ id: mailAccounts.id })
      .from(mailAccounts)
      .where(and(eq(mailAccounts.appId, app.id), eq(mailAccounts.address, email.mailFrom)))
    const { message } = await this.queue.enqueue({
      id: email.id,
      app,
      accountId: account?.id ?? null,
      mailFrom: email.mailFrom,
      recipients: email.recipients,
      raw: email.raw,
      scheduledAt: email.scheduledAt,
      expiresAt: email.expiresAt,
      summary: email.summary,
    })
    if (account) {
      try {
        const sent = await this.store.resolveMailbox(account.id, 'sent')
        await this.store.deliver(account.id, email.raw, {
          mailboxIds: [sent.id],
          keywords: ['$seen'],
        })
      } catch (err) {
        // The message is already queued; a missing Sent copy must not turn into a failed send.
        this.logger.error('could not store sent copy', {
          messageId: message.id,
          error: String(err),
        })
      }
    }
    return message
  }

  async send(app: App, input: SendEmailInput): Promise<OutboundMessage> {
    return this.submit(app, await this.build(app, input))
  }

  /** All or nothing validation, then one queued message per entry. */
  async sendBatch(app: App, inputs: SendEmailInput[]): Promise<OutboundMessage[]> {
    const built: BuiltEmail[] = []
    for (const [i, input] of inputs.entries()) {
      try {
        built.push(await this.build(app, input, false))
      } catch (err) {
        if (err instanceof ApiError && Array.isArray(err.details)) {
          const details = (err.details as { path: string; message: string }[]).map((d) => ({
            ...d,
            path: `${i}.${d.path}`,
          }))
          throw new ApiError(err.status, err.code, err.message, details)
        }
        throw err
      }
    }
    await this.queue.assertWithinLimit(
      app,
      built.reduce((n, e) => n + new Set(e.recipients).size, 0),
    )
    const out: OutboundMessage[] = []
    for (const email of built) out.push(await this.submit(app, email))
    return out
  }

  async get(app: App, id: string) {
    const [message] = await this.db
      .select()
      .from(outboundMessages)
      .where(and(eq(outboundMessages.appId, app.id), eq(outboundMessages.id, id)))
    if (!message) throw notFound('Email')
    const [recipients, lastEvents] = await Promise.all([
      this.db
        .select()
        .from(outboundRecipients)
        .where(eq(outboundRecipients.messageId, id))
        .orderBy(asc(outboundRecipients.address)),
      this.lastEvents([id]),
    ])
    return serializeEmail(message, lastEvents.get(id) ?? null, recipients)
  }

  async list(app: App, opts: { limit: number; cursor?: string }) {
    const after = opts.cursor ? decodeCursor(opts.cursor) : null
    const rows = await this.db
      .select()
      .from(outboundMessages)
      .where(
        and(
          eq(outboundMessages.appId, app.id),
          after
            ? or(
                lt(outboundMessages.createdAt, after.createdAt),
                and(
                  eq(outboundMessages.createdAt, after.createdAt),
                  lt(outboundMessages.id, after.id),
                ),
              )
            : undefined,
        ),
      )
      .orderBy(desc(outboundMessages.createdAt), desc(outboundMessages.id))
      .limit(opts.limit + 1)
    const page = rows.slice(0, opts.limit)
    const lastEvents = await this.lastEvents(page.map((m) => m.id))
    const last = page.at(-1)
    return {
      data: page.map((m) => serializeEmail(m, lastEvents.get(m.id) ?? null)),
      next_cursor: rows.length > opts.limit && last ? encodeCursor(last) : null,
    }
  }

  /** Moves a scheduled message to another time, while none of its recipients was tried yet. */
  async reschedule(app: App, id: string, scheduledAtIso: string) {
    const message = await this.pendingScheduled(app, id)
    const scheduledAt = new Date(scheduledAtIso)
    const now = this.now().getTime()
    if (scheduledAt.getTime() > now + MAX_SCHEDULE_DAYS * 86_400_000) {
      throw invalid('scheduled_at', `Can be at most ${MAX_SCHEDULE_DAYS} days in the future`)
    }
    const at = scheduledAt.getTime() <= now ? new Date(now) : scheduledAt
    await this.db.transaction(async (tx) => {
      await tx
        .update(outboundMessages)
        .set({ scheduledAt: at })
        .where(eq(outboundMessages.id, message.id))
      await tx
        .update(outboundRecipients)
        .set({ nextAttemptAt: at, updatedAt: new Date() })
        .where(
          and(
            eq(outboundRecipients.messageId, message.id),
            eq(outboundRecipients.status, 'queued'),
          ),
        )
    })
    return this.get(app, id)
  }

  /** Cancels a scheduled message before its delivery started. */
  async cancel(app: App, id: string) {
    const message = await this.pendingScheduled(app, id)
    await this.db.transaction(async (tx) => {
      const canceled = await tx
        .update(outboundRecipients)
        .set({ status: 'canceled', updatedAt: new Date() })
        .where(
          and(
            eq(outboundRecipients.messageId, message.id),
            eq(outboundRecipients.status, 'queued'),
          ),
        )
        .returning({ address: outboundRecipients.address })
      await tx
        .update(outboundMessages)
        .set({ canceledAt: new Date() })
        .where(eq(outboundMessages.id, message.id))
      if (canceled.length > 0) {
        await recordEmailEvents(
          tx,
          canceled.map((r) => ({
            appId: app.id,
            messageId: message.id,
            recipient: r.address,
            type: 'canceled',
          })),
        )
      }
    })
    return this.get(app, id)
  }

  /**
   * A message that is scheduled, not canceled, and whose recipients were neither attempted nor
   * locked by a worker. Anything else answers 409, because delivery may already be under way.
   */
  private async pendingScheduled(app: App, id: string): Promise<OutboundMessage> {
    const [message] = await this.db
      .select()
      .from(outboundMessages)
      .where(and(eq(outboundMessages.appId, app.id), eq(outboundMessages.id, id)))
    if (!message) throw notFound('Email')
    const now = this.now()
    if (!message.scheduledAt || message.canceledAt || message.scheduledAt <= now) {
      throw new ApiError(
        409,
        'not_scheduled',
        'Only a scheduled email that has not started can be changed',
      )
    }
    const started = await this.db
      .select({ id: outboundRecipients.id })
      .from(outboundRecipients)
      .where(
        and(
          eq(outboundRecipients.messageId, id),
          or(gt(outboundRecipients.attempts, 0), gt(outboundRecipients.lockedUntil, now)),
        ),
      )
      .limit(1)
    if (started.length > 0) {
      throw new ApiError(
        409,
        'not_scheduled',
        'Only a scheduled email that has not started can be changed',
      )
    }
    return message
  }

  /** The newest event type per message. */
  private async lastEvents(ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map()
    const rows = await this.db
      .selectDistinctOn([emailEvents.messageId], {
        messageId: emailEvents.messageId,
        type: emailEvents.type,
      })
      .from(emailEvents)
      .where(inArray(emailEvents.messageId, ids))
      .orderBy(emailEvents.messageId, desc(emailEvents.createdAt), desc(emailEvents.id))
    return new Map(rows.map((r) => [r.messageId, r.type]))
  }
}

export function serializeEmail(
  m: OutboundMessage,
  lastEvent: string | null,
  recipients?: (typeof outboundRecipients.$inferSelect)[],
) {
  return {
    object: 'email' as const,
    id: m.id,
    from: m.fromHeader ?? m.mailFrom,
    to: m.to,
    cc: m.cc,
    bcc: m.bcc,
    reply_to: m.replyTo,
    subject: m.subject,
    tags: m.tags,
    message_id: m.messageIdHeader,
    created_at: m.createdAt.toISOString(),
    scheduled_at: m.scheduledAt?.toISOString() ?? null,
    expires_at: m.expiresAt?.toISOString() ?? null,
    last_event: lastEvent,
    ...(recipients
      ? {
          recipients: recipients.map((r) => ({
            address: r.address,
            status: r.status,
            attempts: r.attempts,
            last_response: r.lastResponse,
            updated_at: r.updatedAt.toISOString(),
          })),
        }
      : {}),
  }
}
