import { and, count, gte, inArray, like, or, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { emailEvents, outboundRecipients } from '../db/schema.js'

/**
 * IP warm-up and per-provider pacing for direct delivery (approved by Batu, 2026-12-15; see the
 * "IP itibarı ve ısınma planı" doc). All values are configurable.
 */

/** `[day, cap]` steps: from `day` (1 = warm-up start) on, at most `cap` delivery attempts / 24h. */
export type WarmupSchedule = [day: number, cap: number][]

export const DEFAULT_WARMUP_SCHEDULE: WarmupSchedule = [
  [1, 50],
  [2, 100],
  [3, 200],
  [4, 300],
  [5, 500],
  [7, 1000],
  [10, 2000],
  [14, 4000],
  [21, 8000],
  [28, 15000],
  [35, 25000],
]

/** Parses `"1:50,2:100,..."`. */
export function parseWarmupSchedule(text: string): WarmupSchedule {
  const steps = text
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const [d, c] = part.split(':').map((x) => Number(x.trim()))
      if (!Number.isInteger(d) || !Number.isInteger(c) || (d ?? 0) < 1 || (c ?? 0) < 1) {
        throw new Error(`invalid warm-up step "${part}" (expected day:cap)`)
      }
      return [d, c] as [number, number]
    })
    .sort((a, b) => a[0] - b[0])
  if (steps.length === 0 || steps[0]?.[0] !== 1)
    throw new Error('warm-up schedule must start at day 1')
  return steps
}

/** The daily cap for `now`, or null when there is no warm-up (unset, or before it starts). */
export function dailyCap(schedule: WarmupSchedule, start: Date | null, now: Date): number | null {
  if (!start) return null
  const day = Math.floor((now.getTime() - start.getTime()) / 86_400_000) + 1
  if (day < 1) return schedule[0]?.[1] ?? null
  let cap: number | null = null
  for (const [d, c] of schedule) if (day >= d) cap = c
  return cap
}

export type Provider = 'google' | 'microsoft' | 'yahoo' | 'other'

const PROVIDER_SUFFIXES: [Provider, string[]][] = [
  ['google', ['google.com', 'googlemail.com']],
  ['microsoft', ['outlook.com', 'hotmail.com', 'office365.us']],
  ['yahoo', ['yahoodns.net', 'yahoo.com', 'aol.com']],
]

/** Groups receiving MX hosts by mailbox provider, since they rate-limit per sending IP. */
export function providerOf(mxHost: string): Provider {
  const h = mxHost.toLowerCase().replace(/\.$/, '')
  for (const [p, suffixes] of PROVIDER_SUFFIXES) {
    if (suffixes.some((s) => h === s || h.endsWith(`.${s}`))) return p
  }
  return 'other'
}

function mxPatterns(p: Provider): string[] {
  return PROVIDER_SUFFIXES.find(([x]) => x === p)?.[1].flatMap((s) => [s, `%.${s}`]) ?? []
}

export interface ThrottleOptions {
  schedule: WarmupSchedule
  /** Warm-up day 1; null disables the daily cap and the hourly provider caps. */
  warmupStart: Date | null
  /** Hourly cap per big provider as a fraction of the daily cap. */
  providerHourlyFraction: number
  /** Parallel SMTP sessions per provider. */
  maxConnectionsPerProvider: number
  /** First pause after a 421 / 4.7.x; doubles on repeats up to `maxPauseMs`. */
  pauseMs: number
  maxPauseMs: number
}

export const DEFAULT_THROTTLE: ThrottleOptions = {
  schedule: DEFAULT_WARMUP_SCHEDULE,
  warmupStart: null,
  providerHourlyFraction: 0.1,
  maxConnectionsPerProvider: 2,
  pauseMs: 15 * 60_000,
  maxPauseMs: 4 * 3600_000,
}

/** Answer of `Throttle.acquire`: go ahead (call `release` afterwards) or wait until `retryAt`. */
export type Admission =
  { ok: true; release: () => void } | { ok: false; retryAt: Date; reason: string }

/** A reply from a provider that means "you are sending too fast" (Gmail 4.7.28, MS S3150, 421). */
export function isRateLimitReply(response: string): boolean {
  return /^421\b/.test(response) || /\b4\.7\.\d+\b/.test(response) || /\bS3150\b/.test(response)
}

/**
 * Decides whether a delivery to a provider may start now. Counts come from the database (so they
 * survive restarts); connection slots and pauses are per process, which is fine for one worker.
 */
export class Throttle {
  private readonly active = new Map<Provider, number>()
  private readonly paused = new Map<Provider, { until: number; lastMs: number }>()
  readonly o: ThrottleOptions

  constructor(
    private readonly db: Db,
    opts: Partial<ThrottleOptions> = {},
  ) {
    this.o = { ...DEFAULT_THROTTLE, ...opts }
  }

  async acquire(provider: Provider, now: Date): Promise<Admission> {
    const pause = this.paused.get(provider)
    if (pause && pause.until > now.getTime()) {
      return {
        ok: false,
        retryAt: new Date(pause.until),
        reason: `${provider} paused after rate limit`,
      }
    }
    const cap = dailyCap(this.o.schedule, this.o.warmupStart, now)
    if (cap !== null) {
      const day = await this.attemptsSince(new Date(now.getTime() - 86_400_000))
      if (day >= cap) {
        return {
          ok: false,
          retryAt: new Date(now.getTime() + 15 * 60_000),
          reason: `warm-up daily cap ${cap} reached`,
        }
      }
      if (provider !== 'other') {
        const hourlyCap = Math.max(1, Math.floor(cap * this.o.providerHourlyFraction))
        const hour = await this.attemptsSince(new Date(now.getTime() - 3600_000), provider)
        if (hour >= hourlyCap) {
          return {
            ok: false,
            retryAt: new Date(now.getTime() + 10 * 60_000),
            reason: `${provider} hourly cap ${hourlyCap} reached`,
          }
        }
      }
    }
    const busy = this.active.get(provider) ?? 0
    if (busy >= this.o.maxConnectionsPerProvider) {
      return {
        ok: false,
        retryAt: new Date(now.getTime() + 60_000),
        reason: `${provider} connection limit`,
      }
    }
    this.active.set(provider, busy + 1)
    let released = false
    return {
      ok: true,
      release: () => {
        if (released) return
        released = true
        this.active.set(provider, Math.max(0, (this.active.get(provider) ?? 1) - 1))
      },
    }
  }

  /** Call with the replies of a session: pauses the provider on rate-limit signals. */
  report(provider: Provider, responses: string[], now: Date) {
    if (responses.some(isRateLimitReply)) {
      const prev = this.paused.get(provider)
      const ms = prev ? Math.min(prev.lastMs * 2, this.o.maxPauseMs) : this.o.pauseMs
      this.paused.set(provider, { until: now.getTime() + ms, lastMs: ms })
    } else if (responses.length > 0) {
      this.paused.delete(provider)
    }
  }

  /** Delivery attempts (delivered, bounced, deferred) since `since`, optionally to one provider. */
  private async attemptsSince(since: Date, provider?: Provider): Promise<number> {
    const types = ['delivered', 'bounced', 'deferred']
    if (!provider) {
      const [row] = await this.db
        .select({ n: count() })
        .from(emailEvents)
        .where(and(inArray(emailEvents.type, types), gte(emailEvents.createdAt, since)))
      return Number(row?.n ?? 0)
    }
    const patterns = mxPatterns(provider)
    const [row] = await this.db
      .select({ n: count() })
      .from(emailEvents)
      .innerJoin(
        outboundRecipients,
        and(
          sql`${outboundRecipients.messageId} = ${emailEvents.messageId}`,
          sql`${outboundRecipients.address} = ${emailEvents.recipient}`,
        ),
      )
      .where(
        and(
          inArray(emailEvents.type, types),
          gte(emailEvents.createdAt, since),
          or(...patterns.map((p) => like(sql`lower(${outboundRecipients.mxHost})`, p))),
        ),
      )
    return Number(row?.n ?? 0)
  }
}
