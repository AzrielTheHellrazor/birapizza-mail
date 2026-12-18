import { and, eq, gte, inArray, isNull, sql } from 'drizzle-orm'
import type { Alerter } from '../alerts/alerter.js'
import type { Db } from '../db/client.js'
import { apps, emailEvents, outboundMessages, outboundRecipients } from '../db/schema.js'
import { tf } from '../i18n/index.js'
import type { Logger } from '../lib/logger.js'
import { isBlockReply } from './throttle.js'

export interface GuardOptions {
  /** Pause an app when more than this share of its deliveries bounced in 24 hours. */
  maxBounceRate: number
  /** Pause an app when more than this share of its deliveries drew a spam complaint. */
  maxComplaintRate: number
  /** Rates are only judged once an app made at least this many delivery attempts. */
  minSample: number
  /** Alert when an app or account sends this many times its usual hourly volume... */
  spikeFactor: number
  /** ...and at least this many recipients in the last hour. */
  spikeMin: number
  intervalMs: number
}

export const DEFAULT_GUARD: GuardOptions = {
  maxBounceRate: 0.05,
  maxComplaintRate: 0.001,
  minSample: 20,
  spikeFactor: 10,
  spikeMin: 100,
  intervalMs: 5 * 60_000,
}

export interface AppRates {
  appId: string
  attempts: number
  bounces: number
  complaints: number
}

/**
 * Watches every app's sending reputation (Batu, 2026-12-15): an app whose bounce or complaint
 * rate crosses the limit is paused automatically and only an admin resumes it; a sudden volume
 * spike only raises an alert.
 */
export class ReputationGuard {
  private timer: NodeJS.Timeout | null = null
  readonly o: GuardOptions

  constructor(
    private readonly db: Db,
    private readonly alerter: Alerter,
    private readonly logger: Logger,
    opts: Partial<GuardOptions> = {},
    private readonly now: () => Date = () => new Date(),
  ) {
    this.o = { ...DEFAULT_GUARD, ...opts }
  }

  start(): void {
    const loop = async () => {
      await this.check().catch((err) =>
        this.logger.error('reputation check failed', { error: String(err) }),
      )
      if (this.timer !== null) this.timer = setTimeout(loop, this.o.intervalMs)
    }
    this.timer = setTimeout(loop, 30_000)
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  async check(): Promise<void> {
    await this.checkRates()
    await this.checkSpikes()
  }

  /** Delivery attempts, bounces and complaints per active app over the last 24 hours. */
  async rates(): Promise<AppRates[]> {
    const since = new Date(this.now().getTime() - 86_400_000)
    const active = await this.db
      .select({ id: apps.id, resumedAt: apps.sendingResumedAt })
      .from(apps)
      .where(isNull(apps.sendingPausedAt))
    const out: AppRates[] = []
    for (const app of active) {
      // Events from before the last resume were already judged.
      const from = app.resumedAt && app.resumedAt > since ? app.resumedAt : since
      const rows = await this.db
        .select({ type: emailEvents.type, detail: emailEvents.detail })
        .from(emailEvents)
        .where(
          and(
            eq(emailEvents.appId, app.id),
            gte(emailEvents.createdAt, from),
            inArray(emailEvents.type, ['delivered', 'bounced', 'complained']),
          ),
        )
      let attempts = 0
      let bounces = 0
      let complaints = 0
      for (const r of rows) {
        if (r.type === 'complained') complaints++
        else {
          attempts++
          // A blocklist refusal is about our IP, not the app's recipient list.
          if (r.type === 'bounced' && !isBlockReply(r.detail ?? '')) bounces++
        }
      }
      out.push({ appId: app.id, attempts, bounces, complaints })
    }
    return out
  }

  private async checkRates() {
    for (const r of await this.rates()) {
      if (r.attempts < this.o.minSample) continue
      const bounceRate = r.bounces / r.attempts
      const complaintRate = r.complaints / r.attempts
      let reason: string | null = null
      if (bounceRate > this.o.maxBounceRate) {
        reason = `bounce rate ${pct(bounceRate)} (${r.bounces}/${r.attempts}) over ${pct(this.o.maxBounceRate)} in 24h`
      } else if (complaintRate > this.o.maxComplaintRate) {
        reason = `complaint rate ${pct(complaintRate)} (${r.complaints}/${r.attempts}) over ${pct(this.o.maxComplaintRate)} in 24h`
      }
      if (reason) await this.pause(r.appId, reason)
    }
  }

  private async pause(appId: string, reason: string) {
    const [app] = await this.db
      .update(apps)
      .set({ sendingPausedAt: this.now(), sendingPausedReason: `auto: ${reason}` })
      .where(and(eq(apps.id, appId), isNull(apps.sendingPausedAt)))
      .returning()
    if (!app) return
    this.logger.warn('app sending paused', { app_id: appId, reason })
    await this.alerter.send({
      title: tf('Sending paused: {slug}', { slug: app.slug }),
      message: tf(
        '{name} ({domain}) was paused automatically: {reason}. The queue waits; check it and resume with POST /admin/apps/{id}/resume.',
        { name: app.name, domain: app.mailDomain, reason, id: app.id },
      ),
      priority: 'urgent',
      tags: ['rotating_light'],
    })
  }

  /** Recipients queued per app and account: last hour vs. the hourly average of the last week. */
  private async checkSpikes() {
    const now = this.now()
    const hourAgo = new Date(now.getTime() - 3600_000)
    const weekAgo = new Date(now.getTime() - 7 * 86_400_000)
    const rows = await this.db
      .select({
        appId: outboundMessages.appId,
        accountId: outboundMessages.accountId,
        slug: apps.slug,
        lastHour: sql<number>`count(*) filter (where ${outboundMessages.createdAt} >= ${hourAgo.toISOString()}::timestamptz)`,
        week: sql<number>`count(*)`,
      })
      .from(outboundRecipients)
      .innerJoin(outboundMessages, eq(outboundRecipients.messageId, outboundMessages.id))
      .innerJoin(apps, eq(apps.id, outboundMessages.appId))
      .where(gte(outboundMessages.createdAt, weekAgo))
      .groupBy(outboundMessages.appId, outboundMessages.accountId, apps.slug)
    for (const r of rows) {
      const lastHour = Number(r.lastHour)
      // Hourly average of the week before this hour; a brand-new sender counts as 1/hour.
      const usual = Math.max(1, (Number(r.week) - lastHour) / (7 * 24 - 1))
      if (lastHour < this.o.spikeMin || lastHour < usual * this.o.spikeFactor) continue
      const who = r.accountId
        ? tf('{slug} account {account}', { slug: r.slug, account: r.accountId })
        : r.slug
      this.logger.warn('outbound volume spike', {
        app_id: r.appId,
        account_id: r.accountId,
        last_hour: lastHour,
        usual_per_hour: Math.round(usual),
      })
      await this.alerter.send({
        title: tf('Sudden sending spike: {slug}', { slug: r.slug }),
        message: tf(
          '{who} sent to {count} recipients in the last hour (usually ~{usual} an hour). It may be a stolen account or key; sending was not stopped.',
          { who, count: lastHour, usual: Math.round(usual) },
        ),
        priority: 'high',
        tags: ['warning'],
        key: `spike:${r.appId}:${r.accountId ?? '-'}`,
        repeatMs: 6 * 3600_000,
      })
    }
  }
}

function pct(x: number): string {
  return `${(x * 100).toFixed(x < 0.01 ? 2 : 1)}%`
}
