import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { emailEvents, outboundMessages, outboundRecipients } from '../src/db/schema.js'
import { silentLogger } from '../src/lib/logger.js'
import type { DeliveryAttempt, RecipientResult } from '../src/outbound/smtp-client.js'
import { DeliveryWorker } from '../src/outbound/worker.js'
import { MessageStore } from '../src/services/messages.js'
import { templateTtl } from '../src/templates/expand.js'
import { setupTestApp } from './helpers.js'

let t: Awaited<ReturnType<typeof setupTestApp>>
beforeAll(async () => {
  t = await setupTestApp()
})
beforeEach(() => t.reset())
afterAll(() => t.close())

const DOMAIN = 'shop.mail.example.test'
const basic = {
  from: `Shop <hello@${DOMAIN}>`,
  to: 'ayse@example.com',
  subject: 'Kodunuz',
  text: '123456',
}

async function setup() {
  const a = await t.appWithKey('shop')
  const send = (body: unknown) => t.request('POST', '/v1/emails', { token: a.key, body })
  return { ...a, send }
}

function worker(now: Date, outcome: RecipientResult['outcome'] = 'ok') {
  const attempts: DeliveryAttempt[] = []
  const w = new DeliveryWorker({
    db: t.db,
    blobs: t.blobs,
    store: new MessageStore(t.db, t.blobs),
    logger: silentLogger,
    resolveMx: async () => [{ host: 'mx.example.com', priority: 10 }],
    helo: 'mx.example.test',
    now: () => now,
    deliver: async (a) => {
      attempts.push(a)
      return a.recipients.map((address) => ({ address, outcome, response: `${outcome} reply` }))
    },
  })
  return { w, attempts }
}

const statusOf = async (id: string) =>
  (await t.db.select().from(outboundRecipients).where(eq(outboundRecipients.messageId, id)))[0]

describe('delivery TTL', () => {
  it('stamps expires_at and an Expires header', async () => {
    const { send, key } = await setup()
    const before = Date.now()
    const res = await send({ ...basic, ttl: '15m' })
    expect(res.status).toBe(200)
    const { id } = await res.json()
    const got = await (await t.request('GET', `/v1/emails/${id}`, { token: key })).json()
    const expires = new Date(got.expires_at).getTime()
    expect(expires).toBeGreaterThanOrEqual(before + 15 * 60_000 - 1000)
    expect(expires).toBeLessThanOrEqual(Date.now() + 15 * 60_000 + 1000)
    const [m] = await t.db.select().from(outboundMessages).where(eq(outboundMessages.id, id))
    const raw = (await t.blobs.get(m?.blobId ?? ''))?.toString() ?? ''
    expect(raw).toMatch(/^Expires: \w{3}, \d{2} \w{3} \d{4} \d{2}:\d{2}:\d{2} \+0000\r$/m)
  })

  it('counts from scheduled_at', async () => {
    const { send } = await setup()
    const at = new Date(Date.now() + 3600_000)
    const { id } = await (await send({ ...basic, ttl: 600, scheduled_at: at.toISOString() })).json()
    const [m] = await t.db.select().from(outboundMessages).where(eq(outboundMessages.id, id))
    expect(m?.expiresAt?.getTime()).toBe(at.getTime() + 600_000)
  })

  it('drops undelivered recipients once the TTL is over', async () => {
    const { send } = await setup()
    const { id } = await (await send({ ...basic, ttl: 60 })).json()
    const { w, attempts } = worker(new Date(Date.now() + 120_000))
    expect(await w.tick()).toBe(1)
    expect(attempts).toHaveLength(0)
    expect(await statusOf(id)).toMatchObject({ status: 'expired' })
    const events = await t.db.select().from(emailEvents).where(eq(emailEvents.messageId, id))
    expect(events.map((e) => e.type)).toContain('expired')
  })

  it('expires instead of retrying past the TTL', async () => {
    const { send } = await setup()
    const { id } = await (await send({ ...basic, ttl: 60 })).json()
    const { w, attempts } = worker(new Date(Date.now() + 5000), 'temp')
    await w.tick()
    expect(attempts).toHaveLength(1)
    // The first retry is 60 s later, after the TTL.
    expect(await statusOf(id)).toMatchObject({ status: 'expired', attempts: 1 })
  })

  it('validates ttl', async () => {
    const { send } = await setup()
    expect((await send({ ...basic, ttl: 5 })).status).toBe(422)
    expect((await send({ ...basic, ttl: '9d' })).status).toBe(422)
    expect((await send({ ...basic, ttl: 'soon' })).status).toBe(400)
  })

  it('gives short-lived templates a default TTL', async () => {
    const { send } = await setup()
    const res = await send({
      from: basic.from,
      to: basic.to,
      template: { name: 'verification_code', variables: { code: '123456' } },
    })
    expect(res.status).toBe(200)
    const { id } = await res.json()
    const [m] = await t.db.select().from(outboundMessages).where(eq(outboundMessages.id, id))
    const left = (m?.expiresAt?.getTime() ?? 0) - Date.now()
    expect(left).toBeGreaterThan(590_000)
    expect(left).toBeLessThanOrEqual(600_000)
    expect(templateTtl('magic_link', { expires_in_minutes: 5 })).toBe(300)
    expect(templateTtl('notice', {})).toBeUndefined()
  })

  it('gives magic link mails the link lifetime', async () => {
    const { key } = await setup()
    const res = await t.request('POST', '/v1/magic-links', {
      token: key,
      body: {
        email: 'user@example.com',
        redirect_url: 'https://shop.example.com/auth',
        expires_in_minutes: 20,
      },
    })
    expect(res.status).toBe(201)
    const [m] = await t.db.select().from(outboundMessages)
    const left = (m?.expiresAt?.getTime() ?? 0) - Date.now()
    expect(left).toBeGreaterThan(19 * 60_000)
    expect(left).toBeLessThanOrEqual(20 * 60_000)
  })
})
