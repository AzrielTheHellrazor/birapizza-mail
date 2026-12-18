import { randomUUID } from 'node:crypto'
import { and, count, eq, gte, inArray, sql } from 'drizzle-orm'
import type { Alerter } from '../alerts/alerter.js'
import type { Db } from '../db/client.js'
import {
  type App,
  type OutboundMessage,
  outboundMessages,
  outboundRecipients,
  suppressions,
} from '../db/schema.js'
import { tf } from '../i18n/index.js'
import { ApiError } from '../lib/errors.js'
import type { Logger } from '../lib/logger.js'
import { assertOwnAddress } from '../services/domains.js'
import type { SpamChecker, SpamResult } from '../smtp/spam.js'
import type { BlobStore } from '../store/blobs.js'
import { parseMessage } from '../store/parse.js'
import { recordEmailEvents } from '../webhooks/events.js'
import { signingKey, signMessage } from './dkim.js'

export interface EnqueueInput {
  /** Message id chosen in advance (tracking links carry it); default a new one. */
  id?: string
  app: App
  accountId?: string | null
  /** SMTP MAIL FROM. Must be an address of the app's mail domain. */
  mailFrom: string
  recipients: string[]
  /** Complete RFC 5322 message, unsigned. */
  raw: Buffer
  /** Delivery starts at this time instead of now. */
  scheduledAt?: Date | null
  /** Delivery TTL: undelivered recipients are dropped at this time. */
  expiresAt?: Date | null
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
export interface OutboundScanOptions {
  spam: SpamChecker
  /** Refuse mail scoring at least this much, or that Rspamd itself wants rejected. */
  rejectScore: number
  /** Host name passed to Rspamd. */
  mta: string
  logger: Logger
  alerter?: Alerter
}

export class OutboundQueue {
  constructor(
    private readonly db: Db,
    private readonly blobs: BlobStore,
    private readonly scan?: OutboundScanOptions,
  ) {}

  /**
   * Scans outgoing mail with Rspamd (Batu, 2026-12-15: high score → refuse, nothing is sent).
   * Fails open: if Rspamd is down the mail goes out, since a missed scan is better than lost mail.
   */
  private async assertNotSpam(app: App, mailFrom: string, recipients: string[], raw: Buffer) {
    const s = this.scan
    if (!s) return
    let result: SpamResult
    try {
      result = await s.spam.check({
        raw,
        ip: '127.0.0.1',
        helo: s.mta,
        from: mailFrom,
        rcpt: recipients,
        queueId: randomUUID(),
        mta: s.mta,
        user: mailFrom,
      })
    } catch (err) {
      s.logger.warn('outbound spam scan failed, sending unscanned', { error: String(err) })
      return
    }
    if (result.action !== 'reject' && result.score < s.rejectScore) return
    const symbols = result.symbols
      .filter((x) => x.score > 0)
      .slice(0, 5)
      .map((x) => x.name)
    s.logger.warn('outbound mail rejected as spam', {
      app_id: app.id,
      mail_from: mailFrom,
      score: result.score,
      symbols,
    })
    void s.alerter?.send({
      title: tf('Spam blocked: {slug}', { slug: app.slug }),
      message: tf('Mail from {from} scored {score} and was not sent ({symbols}).', {
        from: mailFrom,
        score: result.score.toFixed(1),
        symbols: symbols.join(', '),
      }),
      priority: 'high',
      tags: ['no_entry_sign'],
      key: `outbound-spam:${app.id}`,
    })
    throw new ApiError(
      422,
      'rejected_as_spam',
      `Message looks like spam (score ${result.score.toFixed(1)}) and was not sent`,
      { score: result.score, symbols },
    )
  }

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

    if (app.sendingPausedAt) {
      throw new ApiError(
        403,
        'sending_paused',
        `Sending is paused for this app: ${app.sendingPausedReason ?? 'paused by admin'}`,
      )
    }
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
    await this.assertNotSpam(app, mailFrom, recipients, input.raw)

    const key = await signingKey(this.db, app, domainOf(mailFrom))
    const signed = await signMessage(input.raw, key)
    const parsed = await parseMessage(input.raw)
    const blobId = await this.blobs.put(signed)

    return this.db.transaction(async (tx) => {
      const [message] = await tx
        .insert(outboundMessages)
        .values({
          ...(input.id ? { id: input.id } : {}),
          appId: app.id,
          accountId: input.accountId ?? null,
          mailFrom,
          blobId,
          size: signed.length,
          messageIdHeader: parsed.messageIdHeader,
          scheduledAt,
          expiresAt: input.expiresAt ?? null,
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
