import { randomUUID } from 'node:crypto'
import { and, eq, lt } from 'drizzle-orm'
import MailComposer from 'nodemailer/lib/mail-composer/index.js'
import type { Db } from '../db/client.js'
import {
  type App,
  type MailAccount,
  type VacationResponse,
  vacationReplies,
  vacationResponses,
} from '../db/schema.js'
import type { Logger } from '../lib/logger.js'
import { splitPlus } from '../lib/plus.js'
import type { OutboundQueue } from '../outbound/queue.js'
import type { ParsedMessage } from '../store/parse.js'
import { domainOf } from './domains.js'

/** One reply per sender in this period (RFC 3834 2: "at least several days"). */
export const VACATION_REPLY_INTERVAL_DAYS = 7

/** Senders that never get an automatic reply: robots and lists (RFC 3834 2, 3.1). */
const ROBOT_LOCAL =
  /^(mailer-daemon|postmaster|noreply|no-reply|donotreply|do-not-reply|bounces?|listserv|majordomo|owner-.*|.*-request|.*-bounces?)$/i

export type VacationPatch = Partial<
  Pick<VacationResponse, 'isEnabled' | 'fromDate' | 'toDate' | 'subject' | 'textBody' | 'htmlBody'>
>

const EMPTY = (accountId: string): VacationResponse => ({
  accountId,
  isEnabled: false,
  fromDate: null,
  toDate: null,
  subject: null,
  textBody: null,
  htmlBody: null,
  updatedAt: new Date(0),
})

/** Why a message gets no automatic reply, or null when it gets one. */
export function vacationSkipReason(input: {
  vacation: VacationResponse
  account: Pick<MailAccount, 'address'>
  /** The address the mail was delivered to (may be a plus or catch-all address). */
  recipient: string
  sender: string
  headers: Map<string, string[]>
  parsed: Pick<ParsedMessage, 'to' | 'cc'>
  junk: boolean
  now: Date
}): string | null {
  const { vacation: v, headers } = input
  if (!v.isEnabled) return 'disabled'
  if (v.fromDate && input.now < v.fromDate) return 'not_started'
  if (v.toDate && input.now >= v.toDate) return 'ended'
  if (input.junk) return 'junk'
  const sender = input.sender.toLowerCase()
  if (!sender) return 'null_sender'
  const auto = headers.get('auto-submitted')?.[0]?.toLowerCase()
  if (auto && !auto.startsWith('no')) return 'auto_submitted'
  if (/^(bulk|list|junk)\b/i.test(headers.get('precedence')?.[0] ?? '')) return 'bulk'
  if (headers.has('list-id') || headers.has('list-unsubscribe')) return 'list'
  if (ROBOT_LOCAL.test(sender.slice(0, sender.lastIndexOf('@')))) return 'robot'
  const own = input.account.address.toLowerCase()
  const base = (a: string) => {
    const at = a.lastIndexOf('@')
    return `${splitPlus(a.slice(0, at)).base}${a.slice(at)}`.toLowerCase()
  }
  if (base(sender) === own) return 'self'
  // Only mail addressed to us personally, not Bcc copies of mass mail (RFC 3834 3.1.1).
  const named = [...input.parsed.to, ...input.parsed.cc].map((a) => a.email.toLowerCase())
  if (!named.some((a) => a === input.recipient.toLowerCase() || base(a) === own)) {
    return 'not_addressed'
  }
  return null
}

/** Out-of-office replies (JMAP VacationResponse) with RFC 3834 safeguards. */
export class VacationService {
  constructor(
    private readonly db: Db,
    private readonly queue?: OutboundQueue,
    private readonly logger?: Logger,
  ) {}

  async get(accountId: string): Promise<VacationResponse> {
    const [row] = await this.db
      .select()
      .from(vacationResponses)
      .where(eq(vacationResponses.accountId, accountId))
    return row ?? EMPTY(accountId)
  }

  /** Changes the response; any change starts the per-sender reply memory afresh. */
  async set(accountId: string, patch: VacationPatch): Promise<VacationResponse> {
    const current = await this.get(accountId)
    const next = { ...current, ...patch, accountId, updatedAt: new Date() }
    if (next.fromDate && next.toDate && next.toDate <= next.fromDate) {
      throw new RangeError('toDate must be after fromDate')
    }
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(vacationResponses)
        .values(next)
        .onConflictDoUpdate({ target: vacationResponses.accountId, set: next })
        .returning()
      await tx.delete(vacationReplies).where(eq(vacationReplies.accountId, accountId))
      return row ?? next
    })
  }

  /** Sends the automatic reply for one delivered message when the rules allow it. */
  async maybeReply(input: {
    app: App
    account: MailAccount
    recipient: string
    sender: string
    headers: Map<string, string[]>
    parsed: ParsedMessage
    junk: boolean
    now?: Date
  }): Promise<{ sent: boolean; reason?: string }> {
    if (!this.queue) return { sent: false, reason: 'no_queue' }
    const now = input.now ?? new Date()
    const vacation = await this.get(input.account.id)
    const reason = vacationSkipReason({ ...input, vacation, now })
    if (reason) return { sent: false, reason }
    const sender = input.sender.toLowerCase()
    // Claim the sender for this period; a concurrent delivery loses the race.
    const cutoff = new Date(now.getTime() - VACATION_REPLY_INTERVAL_DAYS * 86_400_000)
    const claimed = await this.db
      .insert(vacationReplies)
      .values({ accountId: input.account.id, sender, sentAt: now })
      .onConflictDoUpdate({
        target: [vacationReplies.accountId, vacationReplies.sender],
        set: { sentAt: now },
        where: lt(vacationReplies.sentAt, cutoff),
      })
      .returning({ sender: vacationReplies.sender })
    if (claimed.length === 0) return { sent: false, reason: 'already_replied' }

    const original = input.parsed
    const refs = [
      ...original.references,
      ...(original.messageIdHeader ? [original.messageIdHeader] : []),
    ]
    const subject = vacation.subject?.trim() || `Auto: ${original.subject ?? ''}`.trim()
    const text = vacation.textBody ?? (vacation.htmlBody ? undefined : subject)
    const from = input.account.displayName
      ? { name: input.account.displayName, address: input.account.address }
      : input.account.address
    const raw = await new MailComposer({
      from,
      to: sender,
      subject,
      text,
      html: vacation.htmlBody ?? undefined,
      messageId: `<${randomUUID()}@${domainOf(input.account.address)}>`,
      inReplyTo: original.messageIdHeader ? `<${original.messageIdHeader}>` : undefined,
      references: refs.length ? refs.map((r) => `<${r}>`).join(' ') : undefined,
      date: now,
      headers: { 'Auto-Submitted': 'auto-replied', 'X-Auto-Response-Suppress': 'All' },
    })
      .compile()
      .build()
    try {
      const res = await this.queue.enqueue({
        app: input.app,
        accountId: input.account.id,
        mailFrom: input.account.address,
        recipients: [sender],
        raw,
        summary: {
          fromHeader: input.account.address,
          subject,
          to: [sender],
          cc: [],
          bcc: [],
          replyTo: [],
          tags: [{ name: 'type', value: 'vacation' }],
        },
      })
      this.logger?.info('vacation reply queued', {
        app_id: input.app.id,
        account_id: input.account.id,
        outbound_id: res.message.id,
      })
      return { sent: true }
    } catch (err) {
      // Typically the app's daily limit; forget the claim so a later mail can try again.
      await this.db
        .delete(vacationReplies)
        .where(
          and(eq(vacationReplies.accountId, input.account.id), eq(vacationReplies.sender, sender)),
        )
      this.logger?.warn('vacation reply failed', {
        account_id: input.account.id,
        error: String(err),
      })
      return { sent: false, reason: 'enqueue_failed' }
    }
  }
}

/** JMAP VacationResponse representation (RFC 8621 8.1). */
export function jmapVacation(v: VacationResponse) {
  const date = (d: Date | null) => (d ? `${d.toISOString().slice(0, 19)}Z` : null)
  return {
    id: 'singleton',
    isEnabled: v.isEnabled,
    fromDate: date(v.fromDate),
    toDate: date(v.toDate),
    subject: v.subject,
    textBody: v.textBody,
    htmlBody: v.htmlBody,
  }
}

/** REST representation. */
export function serializeVacation(v: VacationResponse) {
  return {
    enabled: v.isEnabled,
    from_date: v.fromDate?.toISOString() ?? null,
    to_date: v.toDate?.toISOString() ?? null,
    subject: v.subject,
    text_body: v.textBody,
    html_body: v.htmlBody,
    updated_at: v.updatedAt.getTime() === 0 ? null : v.updatedAt.toISOString(),
  }
}
