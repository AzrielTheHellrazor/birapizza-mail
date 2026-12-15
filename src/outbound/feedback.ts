import { eq } from 'drizzle-orm'
import { simpleParser } from 'mailparser'
import type { Db } from '../db/client.js'
import { outboundMessages, outboundRecipients, suppressions } from '../db/schema.js'
import { recordEmailEvents } from '../webhooks/events.js'

/** A parsed ARF (RFC 5965) complaint, as sent by Microsoft JMRP, Yahoo CFL and others. */
export interface Complaint {
  feedbackType: string
  /** Who complained, when the report says so (Yahoo redacts it, Microsoft keeps it). */
  recipient: string | null
  /** Message-ID of our original message, without angle brackets. */
  originalMessageId: string | null
  userAgent: string | null
}

function field(block: string, name: string): string | null {
  const m = block.match(new RegExp(`^${name}:[ \\t]*(.+(?:\\r?\\n[ \\t].+)*)`, 'im'))
  return m?.[1]?.replace(/\r?\n[ \t]+/g, ' ').trim() ?? null
}

const bare = (v: string | null) =>
  v
    ?.replace(/^.*?<([^<>]+)>.*$/, '$1')
    .trim()
    .toLowerCase() ?? null

/** Cheap pre-check on the raw bytes before a full parse. */
export function looksLikeArf(raw: Buffer): boolean {
  return /report-type\s*=\s*"?feedback-report/i.test(raw.subarray(0, 64 * 1024).toString('latin1'))
}

/** Returns null when the message is not an ARF report. */
export async function parseComplaint(raw: Buffer | string): Promise<Complaint | null> {
  const mail = await simpleParser(raw)
  const report = mail.attachments.find((a) => a.contentType === 'message/feedback-report')
  if (!report) return null
  const block = report.content.toString('utf8')
  const original = mail.attachments.find(
    (a) => a.contentType === 'message/rfc822' || a.contentType === 'text/rfc822-headers',
  )
  const headers = original?.content.toString('utf8').split(/\r?\n\r?\n/)[0] ?? ''
  const msgId = field(headers, 'Message-ID')?.match(/<([^<>\s]+)>/)?.[1] ?? null
  const rcpt = field(block, 'Original-Rcpt-To') ?? field(headers, 'To')
  return {
    feedbackType: (field(block, 'Feedback-Type') ?? 'abuse').toLowerCase(),
    recipient: rcpt && /@/.test(rcpt) && !/redacted/i.test(rcpt) ? bare(rcpt) : null,
    originalMessageId: msgId,
    userAgent: field(block, 'User-Agent'),
  }
}

export type ComplaintResult =
  | { matched: true; messageId: string; appId: string; recipients: string[] }
  | { matched: false; reason: string }

/**
 * Applies a complaint to the message we sent: the complaining recipients go on the app's
 * suppression list and an `email.complained` webhook is queued. When the report hides the
 * recipient, a single-recipient message still identifies them; otherwise only the event is kept.
 */
export async function handleComplaint(db: Db, c: Complaint): Promise<ComplaintResult> {
  if (!c.originalMessageId) return { matched: false, reason: 'no original Message-ID' }
  const [message] = await db
    .select()
    .from(outboundMessages)
    .where(eq(outboundMessages.messageIdHeader, c.originalMessageId))
  if (!message) return { matched: false, reason: 'unknown message' }
  const all = await db
    .select({ address: outboundRecipients.address })
    .from(outboundRecipients)
    .where(eq(outboundRecipients.messageId, message.id))
  const addresses = all.map((r) => r.address)
  const recipients =
    c.recipient && addresses.includes(c.recipient)
      ? [c.recipient]
      : addresses.length === 1
        ? addresses
        : []

  await db.transaction(async (tx) => {
    if (recipients.length > 0) {
      await tx
        .insert(suppressions)
        .values(
          recipients.map((address) => ({
            appId: message.appId,
            address,
            reason: 'complaint',
            detail: `${c.feedbackType}${c.userAgent ? ` via ${c.userAgent}` : ''}`,
          })),
        )
        .onConflictDoNothing()
    }
    await recordEmailEvents(
      tx,
      (recipients.length ? recipients : ['unknown']).map((recipient) => ({
        appId: message.appId,
        messageId: message.id,
        recipient,
        type: 'complained',
        detail: c.feedbackType,
      })),
    )
  })
  return { matched: true, messageId: message.id, appId: message.appId, recipients }
}
