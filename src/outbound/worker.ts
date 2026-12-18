import { randomUUID } from 'node:crypto'
import { and, count, eq, gte, inArray, sql } from 'drizzle-orm'
import type { Alerter } from '../alerts/alerter.js'
import type { Db } from '../db/client.js'
import {
  apps,
  emailEvents,
  type OutboundMessage,
  type OutboundRecipient,
  outboundMessages,
  outboundRecipients,
  suppressions,
} from '../db/schema.js'
import { tf } from '../i18n/index.js'
import type { Logger } from '../lib/logger.js'
import { mxMatches } from '../protocols/mta-sts.js'
import type { MessageStore } from '../services/messages.js'
import type { BlobStore } from '../store/blobs.js'
import { recordEmailEvents } from '../webhooks/events.js'
import type { MtaStsResolver } from './mta-sts.js'
import { type MxResolver, NoMxError } from './mx.js'
import { type DeliveryAttempt, deliverToHost, type RecipientResult } from './smtp-client.js'
import { isBlockReply, providerOf, type Throttle } from './throttle.js'

/** Seconds to wait after the n-th failed attempt; the last value repeats. */
export const RETRY_SCHEDULE = [60, 300, 900, 1800, 3600, 7200, 14_400, 28_800]
/** Give up and bounce after this long (RFC 5321 suggests 4-5 days). */
export const MAX_QUEUE_AGE_MS = 5 * 24 * 3600 * 1000
const LEASE_SECONDS = 600
/** Final soft bounces (expired, mailbox full, ...) to one address before it is suppressed. */
export const SOFT_BOUNCE_LIMIT = 3
const SOFT_BOUNCE_WINDOW_MS = 30 * 24 * 3600 * 1000

export interface WorkerOptions {
  db: Db
  blobs: BlobStore
  store: MessageStore
  logger: Logger
  resolveMx: MxResolver
  /** HELO name; must match our PTR record in production. */
  helo: string
  /** Remote SMTP port, 25 in production. */
  port?: number
  batchSize?: number
  concurrency?: number
  pollIntervalMs?: number
  deliver?: (a: DeliveryAttempt) => Promise<RecipientResult[]>
  now?: () => Date
  /** Warm-up and per-provider pacing; none means unlimited. */
  throttle?: Throttle
  /** Connect over IPv4 only (warm-up builds reputation on one address). */
  ipv4Only?: boolean
  /** Operator alerts (reputation blocks). */
  alerter?: Alerter
  /** Recipient domains' MTA-STS policies. Unset: TLS stays opportunistic everywhere. */
  mtaSts?: { resolver: Pick<MtaStsResolver, 'policyFor'>; enforce: boolean }
}

/** Enhanced status codes that mean the address itself is bad: stop sending to it. */
function isHardBounce(response: string): boolean {
  return (
    /\b5\.1\.(1|2|3|6|10)\b/.test(response) ||
    /^55[03]\b.*(no such|unknown|does not exist|invalid)/i.test(response)
  )
}

/**
 * Delivers queued messages: claims due recipients with a lease, groups them per message and
 * destination domain, tries the domain's MX hosts in order and records the outcome per recipient.
 */
export class DeliveryWorker {
  private timer: NodeJS.Timeout | null = null
  private running: Promise<void> | null = null
  private readonly o: Required<
    Omit<WorkerOptions, 'deliver' | 'now' | 'throttle' | 'alerter' | 'mtaSts'>
  > &
    Pick<WorkerOptions, 'deliver' | 'now' | 'throttle' | 'alerter' | 'mtaSts'>

  constructor(opts: WorkerOptions) {
    this.o = {
      port: 25,
      batchSize: 50,
      concurrency: 4,
      pollIntervalMs: 2000,
      ipv4Only: false,
      ...opts,
    }
  }

  /**
   * Applies the recipient domain's MTA-STS policy: in enforce mode only matching MX hosts are
   * tried, with verified TLS. Testing mode, and enforce while enforcement is off, only log.
   */
  private async stsFor(
    domain: string,
    hosts: { host: string }[],
    appId: string,
  ): Promise<{ hosts: { host: string }[]; enforce: boolean }> {
    if (!this.o.mtaSts) return { hosts, enforce: false }
    const policy = await this.o.mtaSts.resolver.policyFor(domain).catch(() => null)
    if (!policy || policy.mode === 'none') return { hosts, enforce: false }
    const matching = hosts.filter((h) => mxMatches(h.host, policy.mx))
    const enforce = policy.mode === 'enforce' && this.o.mtaSts.enforce
    if (!enforce && matching.length < hosts.length) {
      this.o.logger.warn('outbound mta-sts mismatch (not enforced)', {
        app_id: appId,
        recipient_domain: domain,
        mode: policy.mode,
        mx: hosts.filter((h) => !matching.includes(h)).map((h) => h.host),
      })
    }
    return enforce ? { hosts: matching, enforce } : { hosts, enforce }
  }

  private now() {
    return this.o.now?.() ?? new Date()
  }

  start(): void {
    const loop = async () => {
      this.running = this.tick()
        .then(() => {})
        .catch((err) => this.o.logger.error('outbound tick failed', { error: String(err) }))
      await this.running
      if (this.timer !== null) this.timer = setTimeout(loop, this.o.pollIntervalMs)
    }
    this.timer = setTimeout(loop, 0)
  }

  async stop(): Promise<void> {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    await this.running
  }

  /** Processes one batch of due recipients. Returns how many were processed. */
  async tick(): Promise<number> {
    const claimed = await this.claim()
    if (claimed.length === 0) return 0
    const groups = new Map<string, OutboundRecipient[]>()
    for (const r of claimed) {
      const k = `${r.messageId}|${r.domain}`
      groups.set(k, [...(groups.get(k) ?? []), r])
    }
    const queue = [...groups.values()]
    const workers = Array.from({ length: Math.min(this.o.concurrency, queue.length) }, async () => {
      for (let g = queue.shift(); g; g = queue.shift()) {
        await this.deliverGroup(g).catch(async (err) => {
          this.o.logger.error('outbound group failed', { error: String(err) })
          await this.release(g)
        })
      }
    })
    await Promise.all(workers)
    return claimed.length
  }

  private async claim(): Promise<OutboundRecipient[]> {
    const now = this.now().toISOString()
    const rows = await this.o.db.execute<{ id: string }>(sql`
      update ${outboundRecipients}
      set locked_until = ${now}::timestamptz + make_interval(secs => ${LEASE_SECONDS})
      where id in (
        select id from ${outboundRecipients}
        where status = 'queued'
          and next_attempt_at <= ${now}::timestamptz
          and (locked_until is null or locked_until < ${now}::timestamptz)
          and not exists (
            select 1 from ${outboundMessages} m join ${apps} a on a.id = m.app_id
            where m.id = ${outboundRecipients}.message_id and a.sending_paused_at is not null
          )
        order by next_attempt_at
        limit ${this.o.batchSize}
        for update skip locked
      )
      returning id`)
    const ids = [...rows].map((r) => r.id)
    if (ids.length === 0) return []
    return this.o.db.select().from(outboundRecipients).where(inArray(outboundRecipients.id, ids))
  }

  /** Throttled: unlock and retry at `at`, without counting an attempt. */
  private async postpone(group: OutboundRecipient[], at: Date, reason: string) {
    await this.o.db
      .update(outboundRecipients)
      .set({ lockedUntil: null, nextAttemptAt: at, lastResponse: `throttled: ${reason}` })
      .where(
        inArray(
          outboundRecipients.id,
          group.map((r) => r.id),
        ),
      )
    this.o.logger.info('outbound throttled', { reason, recipients: group.length })
  }

  /** After an unexpected error: unlock and try the group again in 5 minutes (no hot loop). */
  private async release(group: OutboundRecipient[]) {
    await this.o.db
      .update(outboundRecipients)
      .set({ lockedUntil: null, nextAttemptAt: new Date(this.now().getTime() + 300_000) })
      .where(
        inArray(
          outboundRecipients.id,
          group.map((r) => r.id),
        ),
      )
  }

  private async deliverGroup(group: OutboundRecipient[]): Promise<void> {
    const first = group[0]
    if (!first) return
    const [message] = await this.o.db
      .select()
      .from(outboundMessages)
      .where(eq(outboundMessages.id, first.messageId))
    if (!message) return
    if (message.expiresAt && message.expiresAt.getTime() <= this.now().getTime()) {
      await this.expire(message, group, 'TTL reached before delivery')
      return
    }
    const raw = await this.o.blobs.get(message.blobId)
    if (!raw) throw new Error(`blob ${message.blobId} missing`)

    let results: RecipientResult[]
    let mxHost: string | null = null
    let release: (() => void) | null = null
    try {
      const hosts = await this.o.resolveMx(first.domain)
      const provider = providerOf(hosts[0]?.host ?? first.domain)
      if (this.o.throttle) {
        const admission = await this.o.throttle.acquire(provider, this.now(), first.domain)
        if (!admission.ok) {
          // Not an attempt: no event, no attempt count; just come back later.
          await this.postpone(group, admission.retryAt, admission.reason)
          return
        }
        release = admission.release
      }
      results = group.map((r) => ({
        address: r.address,
        outcome: 'temp',
        response: 'not attempted',
      }))
      const sts = await this.stsFor(first.domain, hosts, message.appId)
      if (sts.enforce && sts.hosts.length === 0) {
        results = results.map((r) => ({
          ...r,
          response: `4.7.5 MTA-STS: no MX of ${first.domain} matches its policy`,
        }))
      }
      for (const h of sts.hosts) {
        mxHost = h.host
        results = await (this.o.deliver ?? deliverToHost)({
          host: h.host,
          port: this.o.port,
          helo: this.o.helo,
          mailFrom: message.mailFrom,
          recipients: group.map((r) => r.address),
          raw,
          ipv4Only: this.o.ipv4Only,
          requireTls: sts.enforce,
        })
        const signal = this.o.throttle?.report(
          provider,
          results.map((r) => r.response),
          this.now(),
          first.domain,
        )
        if (signal === 'blocked' || results.some((r) => isBlockReply(r.response))) {
          const response = results.find((r) => isBlockReply(r.response))?.response.slice(0, 300)
          this.o.logger.warn('outbound blocked by receiver (IP/domain reputation)', {
            app_id: message.appId,
            provider,
            recipient_domain: first.domain,
            mx: h.host,
            response,
          })
          const who = provider === 'other' ? first.domain : provider
          void this.o.alerter?.send({
            title: tf('IP blocked: {who}', { who }),
            message:
              tf('{host} refused for reputation: {response}.', {
                host: h.host,
                response: response ?? '',
              }) +
              (this.o.throttle
                ? ` ${tf('Sending to {who} waits {hours} hours.', {
                    who,
                    hours: Math.round(this.o.throttle.o.maxPauseMs / 3600_000),
                  })}`
                : ''),
            priority: 'urgent',
            tags: ['no_entry'],
            key: `block:${who}`,
            repeatMs: 6 * 3600_000,
          })
        }
        // Try the next MX only when this one could not be reached or answered 4xx for everyone.
        if (results.some((r) => r.outcome !== 'temp')) break
      }
    } catch (err) {
      const perm = err instanceof NoMxError
      results = group.map((r) => ({
        address: r.address,
        outcome: perm ? 'perm' : 'temp',
        response: perm ? `5.1.2 ${(err as Error).message}` : `DNS: ${(err as Error).message}`,
      }))
    } finally {
      release?.()
    }

    for (const r of group) {
      const res = results.find((x) => x.address === r.address)
      if (res) await this.record(message, r, res, mxHost)
    }
  }

  private async record(
    message: OutboundMessage,
    r: OutboundRecipient,
    res: RecipientResult,
    mxHost: string | null,
  ) {
    const now = this.now()
    const attempts = r.attempts + 1
    const queuedSince = message.scheduledAt ?? message.createdAt
    const expired = now.getTime() - queuedSince.getTime() >= MAX_QUEUE_AGE_MS
    const bounced = res.outcome === 'perm' || (res.outcome === 'temp' && expired)
    const response = res.outcome === 'temp' && expired ? `expired: ${res.response}` : res.response

    const status = res.outcome === 'ok' ? 'delivered' : bounced ? 'bounced' : 'queued'
    const delay = RETRY_SCHEDULE[Math.min(attempts - 1, RETRY_SCHEDULE.length - 1)] ?? 3600
    // A retry that would come after the delivery TTL will not happen: expire now.
    if (
      status === 'queued' &&
      message.expiresAt &&
      now.getTime() + delay * 1000 >= message.expiresAt.getTime()
    ) {
      await this.expire(message, [r], `TTL reached; last: ${res.response}`, attempts, mxHost)
      return
    }
    await this.o.db.transaction(async (tx) => {
      await tx
        .update(outboundRecipients)
        .set({
          status,
          attempts,
          lastResponse: response.slice(0, 1000),
          mxHost,
          lockedUntil: null,
          updatedAt: now,
          ...(status === 'queued' ? { nextAttemptAt: new Date(now.getTime() + delay * 1000) } : {}),
        })
        .where(eq(outboundRecipients.id, r.id))
      await recordEmailEvents(tx, [
        {
          appId: message.appId,
          messageId: message.id,
          recipient: r.address,
          type: status === 'queued' ? 'deferred' : status,
          detail: response.slice(0, 1000),
        },
      ])
      if (bounced && res.outcome === 'perm' && isHardBounce(response)) {
        await tx
          .insert(suppressions)
          .values({
            appId: message.appId,
            address: r.address,
            reason: 'hard_bounce',
            detail: response,
          })
          .onConflictDoNothing()
      } else if (bounced && !isBlockReply(response)) {
        // Soft bounces (expired after retries, mailbox full, ...): suppress once they repeat.
        const [row] = await tx
          .select({ n: count() })
          .from(emailEvents)
          .where(
            and(
              eq(emailEvents.appId, message.appId),
              eq(emailEvents.recipient, r.address),
              eq(emailEvents.type, 'bounced'),
              gte(emailEvents.createdAt, new Date(now.getTime() - SOFT_BOUNCE_WINDOW_MS)),
            ),
          )
        if (Number(row?.n ?? 0) >= SOFT_BOUNCE_LIMIT) {
          await tx
            .insert(suppressions)
            .values({
              appId: message.appId,
              address: r.address,
              reason: 'soft_bounce',
              detail: `${SOFT_BOUNCE_LIMIT} bounces in 30 days; last: ${response}`.slice(0, 1000),
            })
            .onConflictDoNothing()
        }
      }
    })
    this.o.logger[status === 'bounced' ? 'warn' : 'info']('outbound result', {
      app_id: message.appId,
      account_id: message.accountId ?? undefined,
      message_id: message.id,
      from: message.mailFrom,
      to: r.address,
      recipient_domain: r.domain,
      mx: mxHost,
      status,
      attempts,
      response: response.slice(0, 300),
    })
    if (bounced && message.accountId) {
      await this.notifySender(message, r.address, response).catch((err) =>
        this.o.logger.error('bounce notification failed', { error: String(err) }),
      )
    }
  }

  /**
   * Drops recipients whose delivery TTL ran out (`email.expired`). No bounce, no suppression and
   * no DSN: the sender chose to let the message lapse.
   */
  private async expire(
    message: OutboundMessage,
    group: OutboundRecipient[],
    detail: string,
    attempts?: number,
    mxHost: string | null = null,
  ) {
    const now = this.now()
    await this.o.db.transaction(async (tx) => {
      await tx
        .update(outboundRecipients)
        .set({
          status: 'expired',
          lockedUntil: null,
          updatedAt: now,
          lastResponse: detail.slice(0, 1000),
          ...(attempts !== undefined ? { attempts, mxHost } : {}),
        })
        .where(
          inArray(
            outboundRecipients.id,
            group.map((r) => r.id),
          ),
        )
      await recordEmailEvents(
        tx,
        group.map((r) => ({
          appId: message.appId,
          messageId: message.id,
          recipient: r.address,
          type: 'expired',
          detail: detail.slice(0, 1000),
        })),
      )
    })
    for (const r of group) {
      this.o.logger.info('outbound expired', {
        app_id: message.appId,
        message_id: message.id,
        to: r.address,
        recipient_domain: r.domain,
        expires_at: message.expiresAt?.toISOString(),
      })
    }
  }

  /** Puts a delivery status notification (RFC 3464) into the sending account's inbox. */
  private async notifySender(message: OutboundMessage, recipient: string, response: string) {
    if (!message.accountId) return
    const boundary = `bm-${randomUUID()}`
    const domain = message.mailFrom.slice(message.mailFrom.indexOf('@') + 1)
    const dsn = [
      `From: Mail Delivery System <mailer-daemon@${domain}>`,
      `To: <${message.mailFrom}>`,
      `Subject: Undelivered Mail Returned to Sender`,
      `Date: ${this.now().toUTCString().replace('GMT', '+0000')}`,
      `Message-ID: <${randomUUID()}@${domain}>`,
      'Auto-Submitted: auto-replied',
      'MIME-Version: 1.0',
      `Content-Type: multipart/report; report-type=delivery-status; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=utf-8',
      '',
      `Your message${message.messageIdHeader ? ` <${message.messageIdHeader}>` : ''} could not be delivered to ${recipient}.`,
      '',
      `Remote response: ${response}`,
      '',
      `--${boundary}`,
      'Content-Type: message/delivery-status',
      '',
      `Reporting-MTA: dns; ${this.o.helo}`,
      '',
      `Final-Recipient: rfc822; ${recipient}`,
      'Action: failed',
      `Status: ${/\b([245]\.\d{1,3}\.\d{1,3})\b/.exec(response)?.[1] ?? '5.0.0'}`,
      `Diagnostic-Code: smtp; ${response.replace(/\r?\n/g, ' ')}`,
      '',
      `--${boundary}--`,
      '',
    ].join('\r\n')
    await this.o.store.deliver(message.accountId, Buffer.from(dsn))
  }
}
