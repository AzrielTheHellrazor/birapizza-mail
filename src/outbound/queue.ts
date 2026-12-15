import { and, count, eq, gte, inArray, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import {
  type App,
  type OutboundMessage,
  outboundMessages,
  outboundRecipients,
  suppressions,
} from '../db/schema.js'
import { ApiError } from '../lib/errors.js'
import { assertOwnAddress } from '../services/domains.js'
import type { BlobStore } from '../store/blobs.js'
import { parseMessage } from '../store/parse.js'
import { recordEmailEvents } from '../webhooks/events.js'
import { ensureDkimKey, signMessage } from './dkim.js'

export interface EnqueueInput {
  app: App
  accountId?: string | null
  /** SMTP MAIL FROM. Must be an address of the app's mail domain. */
  mailFrom: string
  recipients: string[]
  /** Complete RFC 5322 message, unsigned. */
  raw: Buffer
  /** Delivery starts at this time instead of now. */
  scheduledAt?: Date | null
  /** Summary stored for status queries (send API). */
  summary?: MessageSummary
}

export interface MessageSummary {
  fromHeader: string
  subject: string
  to: string[]
  cc: string[]
  bcc: string[]
  replyTo: string[]
  tags: { name: string; value: string }[]
}

export interface EnqueueResult {
  message: OutboundMessage
  queued: string[]
  suppressed: string[]
}

function domainOf(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1).toLowerCase()
}

/**
 * Accepts messages for outbound delivery: enforces the app's sending rules, DKIM-signs with the
 * app domain's key, stores the signed bytes and creates one queue row per recipient.
 */
export class OutboundQueue {
  constructor(
    private readonly db: Db,
    private readonly blobs: BlobStore,
  ) {}

  /**
   * Throws 429 unless the app may send to `count` more recipients within its 24 hour limit.
   * Recipients count, not messages: one message to 500 people uses 500 of the limit.
   */
  async assertWithinLimit(app: App, count = 1): Promise<void> {
    const sentToday = await this.countLast24h(app.id)
    if (sentToday + count > app.dailySendLimit) {
      throw new ApiError(
        429,
        'daily_limit_reached',
        `This app may send to ${app.dailySendLimit} recipients per 24 hours`,
      )
    }
  }

  async enqueue(input: EnqueueInput): Promise<EnqueueResult> {
    const { app } = input
    const mailFrom = input.mailFrom.toLowerCase()
    await assertOwnAddress(this.db, app, mailFrom)
    const recipients = [...new Set(input.recipients.map((r) => r.trim().toLowerCase()))]
    if (recipients.length === 0) throw new ApiError(422, 'no_recipients', 'No recipients')

    await this.assertWithinLimit(app, recipients.length)
    const scheduledAt = input.scheduledAt ?? null

    const suppressed = new Set(
      (
        await this.db
          .select({ address: suppressions.address })
          .from(suppressions)
          .where(and(eq(suppressions.appId, app.id), inArray(suppressions.address, recipients)))
      ).map((r) => r.address),
    )

    // Signed by the sender's domain, so DKIM aligns with the From header for DMARC.
    const key = await ensureDkimKey(this.db, app, domainOf(mailFrom))
    const signed = await signMessage(input.raw, key)
    const parsed = await parseMessage(input.raw)
    const blobId = await this.blobs.put(signed)

    return this.db.transaction(async (tx) => {
      const [message] = await tx
        .insert(outboundMessages)
        .values({
          appId: app.id,
          accountId: input.accountId ?? null,
          mailFrom,
          blobId,
          size: signed.length,
          messageIdHeader: parsed.messageIdHeader,
          scheduledAt,
          ...input.summary,
        })
        .returning()
      if (!message) throw new Error('insert returned no row')
      await tx.insert(outboundRecipients).values(
        recipients.map((address) => ({
          messageId: message.id,
          address,
          domain: domainOf(address),
          status: suppressed.has(address) ? ('suppressed' as const) : ('queued' as const),
          ...(scheduledAt ? { nextAttemptAt: scheduledAt } : {}),
        })),
      )
      await recordEmailEvents(
        tx,
        recipients.map((recipient) => ({
          appId: app.id,
          messageId: message.id,
          recipient,
          type: suppressed.has(recipient) ? 'suppressed' : scheduledAt ? 'scheduled' : 'queued',
        })),
      )
      return {
        message,
        queued: recipients.filter((r) => !suppressed.has(r)),
        suppressed: recipients.filter((r) => suppressed.has(r)),
      }
    })
  }

  private async countLast24h(appId: string): Promise<number> {
    const [row] = await this.db
      .select({ n: count() })
      .from(outboundRecipients)
      .innerJoin(outboundMessages, eq(outboundRecipients.messageId, outboundMessages.id))
      .where(
        and(
          eq(outboundMessages.appId, appId),
          gte(outboundMessages.createdAt, sql`now() - interval '24 hours'`),
        ),
      )
    return Number(row?.n ?? 0)
  }
}
