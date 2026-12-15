import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { type App, apps, emailEvents, outboundRecipients, suppressions } from '../src/db/schema.js'
import { silentLogger } from '../src/lib/logger.js'
import { OutboundQueue } from '../src/outbound/queue.js'
import type { DeliveryAttempt, RecipientResult } from '../src/outbound/smtp-client.js'
import {
  DEFAULT_WARMUP_SCHEDULE,
  dailyCap,
  isBlockReply,
  isRateLimitReply,
  parseWarmupSchedule,
  providerOf,
  Throttle,
} from '../src/outbound/throttle.js'
import { DeliveryWorker, SOFT_BOUNCE_LIMIT } from '../src/outbound/worker.js'
import { MessageStore } from '../src/services/messages.js'
import { setupTestApp } from './helpers.js'

describe('warm-up schedule', () => {
  const start = new Date('2026-12-15T00:00:00Z')
  const at = (day: number) => new Date(start.getTime() + (day - 1) * 86_400_000 + 3600_000)

  it('steps up by day and stays at the last cap', () => {
    expect(dailyCap(DEFAULT_WARMUP_SCHEDULE, start, at(1))).toBe(50)
    expect(dailyCap(DEFAULT_WARMUP_SCHEDULE, start, at(6))).toBe(500)
    expect(dailyCap(DEFAULT_WARMUP_SCHEDULE, start, at(7))).toBe(1000)
    expect(dailyCap(DEFAULT_WARMUP_SCHEDULE, start, at(35))).toBe(25000)
    expect(dailyCap(DEFAULT_WARMUP_SCHEDULE, start, at(400))).toBe(25000)
    expect(dailyCap(DEFAULT_WARMUP_SCHEDULE, null, at(1))).toBeNull()
  })

  it('parses day:cap lists', () => {
    expect(parseWarmupSchedule('3:20, 1:10')).toEqual([
      [1, 10],
      [3, 20],
    ])
    expect(() => parseWarmupSchedule('2:10')).toThrow(/day 1/)
    expect(() => parseWarmupSchedule('1:x')).toThrow(/invalid/)
  })

  it('groups MX hosts by provider and spots rate-limit replies', () => {
    expect(providerOf('gmail-smtp-in.l.google.com.')).toBe('google')
    expect(providerOf('example-com.mail.protection.outlook.com')).toBe('microsoft')
    expect(providerOf('mta5.am0.yahoodns.net')).toBe('yahoo')
    expect(providerOf('mx.example.org')).toBe('other')
    expect(isRateLimitReply('421 4.7.28 Our system has detected an unusual rate')).toBe(true)
    expect(isRateLimitReply('451 4.7.500 Server busy (S3150)')).toBe(true)
    expect(isRateLimitReply('451 4.3.0 Temporary failure')).toBe(false)
    expect(isRateLimitReply('550 5.1.1 User unknown')).toBe(false)
  })

  it('spots reputation blocks but not bad addresses', () => {
    expect(
      isBlockReply(
        '554 5.7.1 Service unavailable; Client host [1.2.3.4] blocked using zen.spamhaus.org',
      ),
    ).toBe(true)
    expect(
      isBlockReply(
        '550 5.7.1 [1.2.3.4] Our system has detected that this message is likely unsolicited mail',
      ),
    ).toBe(true)
    expect(
      isBlockReply("550 5.7.1 Unfortunately, messages from [1.2.3.4] weren't sent. (S3140)"),
    ).toBe(true)
    expect(isBlockReply('550 5.7.511 Access denied, banned sender')).toBe(true)
    expect(isBlockReply('550 5.1.1 User unknown')).toBe(false)
    expect(isBlockReply('421 4.7.0 Try again later, closing connection')).toBe(false)
    expect(isBlockReply('550 5.7.1 Relaying denied')).toBe(false)
  })
})

let t: Awaited<ReturnType<typeof setupTestApp>>
let clock = new Date()
beforeAll(async () => {
  t = await setupTestApp()
})
beforeEach(async () => {
  await t.reset()
  clock = new Date(Date.now() + 5000)
})
afterAll(() => t.close())

async function setup() {
  const a = await t.appWithKey('shop')
  const [app] = await t.db.select().from(apps).where(eq(apps.id, a.app.id))
  const queue = new OutboundQueue(t.db, t.blobs)
  const send = (to: string) =>
    queue.enqueue({
      app: app as App,
      mailFrom: 'ali@shop.mail.example.test',
      recipients: [to],
      raw: Buffer.from(
        `From: ali@shop.mail.example.test\r\nTo: ${to}\r\nSubject: x\r\nMessage-ID: <${Math.random()}@x>\r\n\r\nx\r\n`,
      ),
    })
  return { send }
}

const mx: Record<string, string> = {
  'gmail.com': 'gmail-smtp-in.l.google.com',
  'outlook.com': 'outlook-com.olc.protection.outlook.com',
  'example.org': 'mx.example.org',
}

function worker(
  throttle: Throttle,
  deliver: (a: DeliveryAttempt) => Promise<RecipientResult[]>,
  concurrency = 4,
) {
  return new DeliveryWorker({
    db: t.db,
    blobs: t.blobs,
    store: new MessageStore(t.db, t.blobs),
    logger: silentLogger,
    resolveMx: async (domain) => [{ host: mx[domain] ?? `mx.${domain}`, priority: 10 }],
    helo: 'mx.example.test',
    concurrency,
    deliver,
    throttle,
    now: () => clock,
  })
}

const ok = async (a: DeliveryAttempt) =>
  a.recipients.map((address) => ({ address, outcome: 'ok' as const, response: '250 OK' }))

describe('throttled delivery', () => {
  it('stops at the daily cap without counting an attempt', async () => {
    const { send } = await setup()
    for (const to of ['a@example.org', 'b@example.org', 'c@example.org']) await send(to)
    const throttle = new Throttle(t.db, {
      warmupStart: new Date(clock.getTime() - 3600_000),
      schedule: [[1, 2]],
    })
    await worker(throttle, ok, 1).tick()

    const rows = await t.db.select().from(outboundRecipients)
    expect(rows.filter((r) => r.status === 'delivered')).toHaveLength(2)
    const held = rows.find((r) => r.status === 'queued')
    expect(held).toMatchObject({ attempts: 0, lockedUntil: null })
    expect(held?.lastResponse).toMatch(/daily cap 2/)
    expect(held?.nextAttemptAt.getTime()).toBeGreaterThan(clock.getTime())
    const events = await t.db.select().from(emailEvents)
    expect(events.filter((e) => e.type === 'deferred')).toHaveLength(0)
  })

  it('applies an hourly cap per big provider but not to others', async () => {
    const { send } = await setup()
    for (const to of ['a@gmail.com', 'b@gmail.com', 'c@example.org', 'd@example.org'])
      await send(to)
    // Daily cap 10 -> Gmail may get 1 per hour.
    const throttle = new Throttle(t.db, {
      warmupStart: new Date(clock.getTime() - 3600_000),
      schedule: [[1, 10]],
    })
    await worker(throttle, ok, 1).tick()
    const rows = await t.db.select().from(outboundRecipients)
    const gmail = rows.filter((r) => r.domain === 'gmail.com')
    expect(gmail.filter((r) => r.status === 'delivered')).toHaveLength(1)
    expect(gmail.find((r) => r.status === 'queued')?.lastResponse).toMatch(/google hourly cap 1/)
    expect(rows.filter((r) => r.domain === 'example.org' && r.status === 'delivered')).toHaveLength(
      2,
    )
  })

  it('pauses a provider after a rate-limit reply and backs off', async () => {
    const { send } = await setup()
    await send('a@gmail.com')
    const throttle = new Throttle(t.db)
    const limited = async (a: DeliveryAttempt) =>
      a.recipients.map((address) => ({
        address,
        outcome: 'temp' as const,
        response: '421 4.7.28 Unusual rate of unsolicited mail',
      }))
    await worker(throttle, limited).tick()
    expect((await t.db.select().from(outboundRecipients))[0]).toMatchObject({ attempts: 1 })

    await send('b@gmail.com')
    await send('c@example.org')
    let delivered = 0
    const count = async (a: DeliveryAttempt) => {
      delivered++
      return ok(a)
    }
    await worker(throttle, count).tick()
    // Gmail is paused for 15 minutes; example.org is not.
    expect(delivered).toBe(1)
    const b = (await t.db.select().from(outboundRecipients)).find(
      (r) => r.address === 'b@gmail.com',
    )
    expect(b?.lastResponse).toMatch(/google paused/)
    expect(b?.nextAttemptAt.getTime()).toBe(clock.getTime() + 15 * 60_000)
    expect(throttle.o.pauseMs).toBe(15 * 60_000)
  })

  it('pauses only the recipient domain of a small receiver', async () => {
    const { send } = await setup()
    await send('a@example.org')
    const throttle = new Throttle(t.db)
    await worker(throttle, async (a) =>
      a.recipients.map((address) => ({
        address,
        outcome: 'temp' as const,
        response: '421 4.7.0 Slow down',
      })),
    ).tick()
    await send('b@example.org')
    await send('c@example.net')
    const seen: string[] = []
    await worker(throttle, async (a) => {
      seen.push(...a.recipients)
      return ok(a)
    }).tick()
    expect(seen).toEqual(['c@example.net'])
  })

  it('treats a reputation block as a long pause without suppressing the address', async () => {
    const { send } = await setup()
    await send('a@outlook.com')
    const throttle = new Throttle(t.db)
    await worker(throttle, async (a) =>
      a.recipients.map((address) => ({
        address,
        outcome: 'perm' as const,
        response: "550 5.7.1 Unfortunately, messages from [1.2.3.4] weren't sent. (S3140)",
      })),
    ).tick()
    expect(await t.db.select().from(suppressions)).toHaveLength(0)
    await send('b@outlook.com')
    await worker(throttle, ok).tick()
    const b = (await t.db.select().from(outboundRecipients)).find(
      (r) => r.address === 'b@outlook.com',
    )
    expect(b?.status).toBe('queued')
    expect(b?.nextAttemptAt.getTime()).toBe(clock.getTime() + throttle.o.maxPauseMs)
  })

  it('suppresses an address after repeated soft bounces', async () => {
    const { send } = await setup()
    const full = async (a: DeliveryAttempt) =>
      a.recipients.map((address) => ({
        address,
        outcome: 'perm' as const,
        response: '552 5.2.2 Mailbox full',
      }))
    for (let i = 0; i < SOFT_BOUNCE_LIMIT; i++) {
      expect(await t.db.select().from(suppressions)).toHaveLength(0)
      await send('full@example.org')
      await worker(new Throttle(t.db), full).tick()
    }
    const [s] = await t.db.select().from(suppressions)
    expect(s).toMatchObject({ address: 'full@example.org', reason: 'soft_bounce' })
  })

  it('limits parallel sessions per provider', async () => {
    const { send } = await setup()
    for (let i = 0; i < 5; i++) await send(`u${i}@gmail.com`)
    const throttle = new Throttle(t.db, { maxConnectionsPerProvider: 2 })
    let open = 0
    let peak = 0
    const slow = async (a: DeliveryAttempt) => {
      open++
      peak = Math.max(peak, open)
      await new Promise((r) => setTimeout(r, 20))
      open--
      return ok(a)
    }
    await worker(throttle, slow, 5).tick()
    expect(peak).toBeLessThanOrEqual(2)
    const rows = await t.db.select().from(outboundRecipients)
    expect(rows.filter((r) => r.status === 'delivered').length).toBeGreaterThanOrEqual(2)
    expect(rows.filter((r) => r.lastResponse?.includes('connection limit')).length).toBe(
      5 - rows.filter((r) => r.status === 'delivered').length,
    )
  })
})
