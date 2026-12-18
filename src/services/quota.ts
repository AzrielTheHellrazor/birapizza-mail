import { randomUUID } from 'node:crypto'
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { type App, apps, type MailAccount, mailAccounts } from '../db/schema.js'
import type { Logger } from '../lib/logger.js'
import { recordAccountEvent } from '../webhooks/events.js'
import type { MessageStore } from './messages.js'

/** Quota of an account when neither it nor its app sets one (decision Y4: 1 GB). */
export const DEFAULT_QUOTA_BYTES = 1024 ** 3
/** Share of the quota at which the account is warned once. */
export const QUOTA_WARN_RATIO = 0.9
/** Below this share the warning is re-armed. */
const QUOTA_REARM_RATIO = 0.8

export interface QuotaUsage {
  usedBytes: number
  messageCount: number
  limitBytes: number
}

/** The account's effective limit: its own, else the app default, else 1 GiB. */
export function quotaLimit(
  account: Pick<MailAccount, 'quotaBytes'>,
  app: Pick<App, 'defaultQuotaBytes'>,
): number {
  return account.quotaBytes ?? app.defaultQuotaBytes ?? DEFAULT_QUOTA_BYTES
}

export class QuotaExceededError extends Error {
  constructor(readonly scope: 'account' | 'app') {
    super(scope === 'account' ? 'Mailbox is full' : 'The app storage is full')
    this.name = 'QuotaExceededError'
  }
}

/**
 * Storage quotas: per account (its own limit, the app default or 1 GiB) and, optionally, for all
 * of an app's accounts together. Usage is kept by a database trigger on `messages`.
 */
export class QuotaService {
  constructor(
    private readonly db: Db,
    private readonly logger?: Logger,
  ) {}

  /** Fresh usage and limit of an account. */
  async usage(accountId: string): Promise<QuotaUsage & { app: App; account: MailAccount }> {
    const [row] = await this.db
      .select({ account: mailAccounts, app: apps })
      .from(mailAccounts)
      .innerJoin(apps, eq(apps.id, mailAccounts.appId))
      .where(eq(mailAccounts.id, accountId))
    if (!row) throw new Error(`account ${accountId} not found`)
    return {
      ...row,
      usedBytes: row.account.usedBytes,
      messageCount: row.account.messageCount,
      limitBytes: quotaLimit(row.account, row.app),
    }
  }

  /** Storage used by all accounts of an app. */
  async appUsage(appId: string): Promise<number> {
    const [row] = await this.db
      .select({ used: sql<string>`coalesce(sum(${mailAccounts.usedBytes}), 0)::text` })
      .from(mailAccounts)
      .where(eq(mailAccounts.appId, appId))
    return Number(row?.used ?? 0)
  }

  /**
   * Throws QuotaExceededError when storing `addBytes` more would pass the account's limit or
   * the app's total. With addBytes 0 it checks whether the account is already full.
   */
  async assertRoom(accountId: string, addBytes = 0): Promise<void> {
    const u = await this.usage(accountId)
    const over = (used: number, limit: number) =>
      addBytes > 0 ? used + addBytes > limit : used >= limit
    if (over(u.usedBytes, u.limitBytes)) throw new QuotaExceededError('account')
    if (
      u.app.maxStorageBytes !== null &&
      over(await this.appUsage(u.app.id), u.app.maxStorageBytes)
    ) {
      throw new QuotaExceededError('app')
    }
  }

  /**
   * After mail arrived: at 90% of the limit the account gets one notice in its inbox and the app
   * an `account.quota_warning` webhook. The warning is re-armed below 80%.
   */
  async checkWarning(accountId: string, store: MessageStore): Promise<void> {
    const u = await this.usage(accountId)
    const ratio = u.limitBytes > 0 ? u.usedBytes / u.limitBytes : 1
    if (ratio < QUOTA_REARM_RATIO && u.account.quotaWarnedAt) {
      await this.db
        .update(mailAccounts)
        .set({ quotaWarnedAt: null })
        .where(and(eq(mailAccounts.id, accountId), isNotNull(mailAccounts.quotaWarnedAt)))
      return
    }
    if (ratio < QUOTA_WARN_RATIO || u.account.quotaWarnedAt) return
    // Only the first caller past the line sends the warning.
    const claimed = await this.db
      .update(mailAccounts)
      .set({ quotaWarnedAt: new Date() })
      .where(and(eq(mailAccounts.id, accountId), isNull(mailAccounts.quotaWarnedAt)))
      .returning({ id: mailAccounts.id })
    if (claimed.length === 0) return
    const percent = Math.min(100, Math.round(ratio * 100))
    await store.deliver(accountId, warningMail(u.account.address, percent, u), {})
    await recordAccountEvent(this.db, u.app.id, 'account.quota_warning', {
      account_id: accountId,
      address: u.account.address,
      used_bytes: u.usedBytes,
      limit_bytes: u.limitBytes,
      percent,
    })
    this.logger?.warn('account quota warning', {
      app_id: u.app.id,
      account_id: accountId,
      used_bytes: u.usedBytes,
      limit_bytes: u.limitBytes,
    })
  }
}

const mb = (n: number) => `${(n / 1024 ** 2).toFixed(n < 10 * 1024 ** 2 ? 1 : 0)} MB`

/** The notice put into a nearly full mailbox (Turkish and English). */
function warningMail(address: string, percent: number, u: QuotaUsage): Buffer {
  const domain = address.slice(address.indexOf('@') + 1)
  const used = `${mb(u.usedBytes)} / ${mb(u.limitBytes)}`
  return Buffer.from(
    [
      `From: Mail System <postmaster@${domain}>`,
      `To: <${address}>`,
      `Subject: =?UTF-8?B?${Buffer.from(`Posta kutunuz %${percent} dolu / Mailbox ${percent}% full`).toString('base64')}?=`,
      `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
      `Message-ID: <${randomUUID()}@${domain}>`,
      'Auto-Submitted: auto-generated',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      `Posta kutunuzun %${percent}'i dolu (${used}).`,
      'Kutu dolunca yeni mailler kabul edilmez; gönderenler bir süre sonra yeniden dener.',
      'Yer açmak için eski mailleri ve büyük ekleri silin.',
      '',
      `Your mailbox is ${percent}% full (${used}).`,
      'When it is full, new mail is refused for a while and senders retry later.',
      'Delete old messages and large attachments to make room.',
      '',
    ].join('\r\n'),
  )
}
