import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { webhookDeliveries } from '../src/db/schema.js'
import { silentLogger } from '../src/lib/logger.js'
import { MessageStore } from '../src/services/messages.js'
import { WEBHOOK_RETRY_SCHEDULE, WebhookDispatcher } from '../src/webhooks/dispatcher.js'
import { recordReceived } from '../src/webhooks/events.js'
import { signWebhook, verifyWebhook } from '../src/webhooks/signature.js'
import { setupTestApp } from './helpers.js'

let t: Awaited<ReturnType<typeof setupTestApp>>
let server: Server
let endpoint: string
let replyStatus = 200
const hits: { headers: IncomingHttpHeaders; body: string }[] = []

beforeAll(async () => {
  t = await setupTestApp()
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      hits.push({ headers: req.headers, body: Buffer.concat(chunks).toString() })
      res.statusCode = replyStatus
      res.end('ok')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`
})
beforeEach(async () => {
  await t.reset()
  hits.length = 0
  replyStatus = 200
})
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await t.close()
})

const DOMAIN = 'shop.mail.example.test'
const email = {
  from: `Shop <hello@${DOMAIN}>`,
  to: 'ayse@example.com',
  subject: 'Siparişiniz',
  text: 'Merhaba',
}

async function setup(events = ['email.sent', 'email.delivered']) {
  const a = await t.appWithKey('shop')
  const res = await t.request('POST', '/v1/webhooks', {
    token: a.key,
    body: { url: endpoint, events },
  })
  expect(res.status).toBe(201)
  const { webhook, secret } = await res.json()
  return { ...a, webhook, secret: secret as string }
}

// Rows get next_attempt_at = now() from Postgres (microseconds); a JS Date in the same millisecond
// is slightly earlier, so tests run the dispatcher a second ahead.
const dispatcher = (now = () => new Date(Date.now() + 1000)) =>
  new WebhookDispatcher({ db: t.db, logger: silentLogger, now })

describe('/v1/webhooks', () => {
  it('creates, lists, updates and deletes endpoints; the secret is shown once', async () => {
    const { key, webhook, secret } = await setup()
    expect(secret).toMatch(/^whsec_/)
    expect(webhook).toMatchObject({ url: endpoint, events: ['email.sent', 'email.delivered'] })

    const list = await (await t.request('GET', '/v1/webhooks', { token: key })).json()
    expect(list.webhooks).toHaveLength(1)
    expect(JSON.stringify(list)).not.toContain(secret)

    const patched = await t.request('PATCH', `/v1/webhooks/${webhook.id}`, {
      token: key,
      body: { enabled: false, events: ['email.bounced'] },
    })
    expect((await patched.json()).webhook).toMatchObject({
      enabled: false,
      events: ['email.bounced'],
    })

    const rotated = await (
      await t.request('POST', `/v1/webhooks/${webhook.id}/rotate-secret`, { token: key })
    ).json()
    expect(rotated.secret).not.toBe(secret)

    expect((await t.request('DELETE', `/v1/webhooks/${webhook.id}`, { token: key })).status).toBe(
      204,
    )
    expect((await t.request('GET', `/v1/webhooks/${webhook.id}`, { token: key })).status).toBe(404)
  })

  it('validates url and event names', async () => {
    const a = await t.appWithKey('shop')
    const bad = (body: unknown) => t.request('POST', '/v1/webhooks', { token: a.key, body })
    expect((await bad({ url: 'ftp://x.test/h', events: ['email.sent'] })).status).toBe(400)
    expect((await bad({ url: endpoint, events: ['email.unknown'] })).status).toBe(400)
    expect((await bad({ url: endpoint, events: [] })).status).toBe(400)
  })

  it('keeps endpoints apart per app', async () => {
    const { webhook } = await setup()
    const other = await t.appWithKey('blog')
    const res = await t.request('GET', `/v1/webhooks/${webhook.id}`, { token: other.key })
    expect(res.status).toBe(404)
  })
})

describe('event fan-out and delivery', () => {
  it('posts a signed email.sent event when an email is queued', async () => {
    const { key, secret, webhook } = await setup()
    const sent = await t.request('POST', '/v1/emails', { token: key, body: email })
    const { id } = await sent.json()

    expect(await dispatcher().tick()).toBe(1)
    expect(hits).toHaveLength(1)
    const hit = hits[0]
    if (!hit) throw new Error('no hit')
    const payload = JSON.parse(hit.body)
    expect(payload).toMatchObject({
      type: 'email.sent',
      data: {
        email_id: id,
        to: ['ayse@example.com'],
        subject: 'Siparişiniz',
        recipient: 'ayse@example.com',
      },
    })
    const headers = {
      id: String(hit.headers['webhook-id']),
      timestamp: String(hit.headers['webhook-timestamp']),
      signature: String(hit.headers['webhook-signature']),
    }
    expect(verifyWebhook(secret, headers, hit.body)).toBe(true)
    expect(hit.headers['svix-signature']).toBe(headers.signature)

    const deliveries = await (
      await t.request('GET', `/v1/webhooks/${webhook.id}/deliveries`, { token: key })
    ).json()
    expect(deliveries.deliveries[0]).toMatchObject({
      status: 'succeeded',
      attempts: 1,
      last_status_code: 200,
    })
  })

  it('only sends subscribed event types and skips disabled endpoints', async () => {
    const { key, webhook } = await setup(['email.bounced'])
    await t.request('POST', '/v1/emails', { token: key, body: email })
    expect(await t.db.select().from(webhookDeliveries)).toHaveLength(0)

    await t.request('PATCH', `/v1/webhooks/${webhook.id}`, {
      token: key,
      body: { events: ['email.sent'], enabled: false },
    })
    await t.request('POST', '/v1/emails', { token: key, body: email })
    expect(await t.db.select().from(webhookDeliveries)).toHaveLength(0)
  })

  it('retries failed posts and gives up after the schedule', async () => {
    const { key } = await setup()
    await t.request('POST', '/v1/emails', { token: key, body: email })
    replyStatus = 500
    const start = Date.now() + 1000 // ahead of the row's next_attempt_at, see dispatcher()
    await dispatcher(() => new Date(start)).tick()
    let [d] = await t.db.select().from(webhookDeliveries)
    expect(d).toMatchObject({ status: 'pending', attempts: 1, lastStatusCode: 500 })
    expect(d?.nextAttemptAt.getTime()).toBe(start + (WEBHOOK_RETRY_SCHEDULE[0] ?? 0) * 1000)

    // Not due yet: nothing happens.
    expect(await dispatcher(() => new Date(start + 1000)).tick()).toBe(0)

    await t.db
      .update(webhookDeliveries)
      .set({ attempts: WEBHOOK_RETRY_SCHEDULE.length })
      .where(eq(webhookDeliveries.status, 'pending'))
    await dispatcher(() => new Date(start + 86_400_000)).tick()
    ;[d] = await t.db.select().from(webhookDeliveries)
    expect(d).toMatchObject({ status: 'failed', lastError: 'HTTP 500' })
  })

  it('emits email.scheduled and email.canceled', async () => {
    const { key } = await setup(['email.scheduled', 'email.canceled'])
    const at = new Date(Date.now() + 3600_000).toISOString()
    const { id } = await (
      await t.request('POST', '/v1/emails', { token: key, body: { ...email, scheduled_at: at } })
    ).json()
    await t.request('POST', `/v1/emails/${id}/cancel`, { token: key })
    const rows = await t.db.select().from(webhookDeliveries)
    expect(rows.map((r) => r.eventType).sort()).toEqual(['email.canceled', 'email.scheduled'])
  })

  it('emits email.received for mail stored by the inbound MX', async () => {
    const { key } = await setup(['email.received'])
    const acc = await t.request('POST', '/v1/accounts', { token: key, body: { local_part: 'ali' } })
    const { account } = await acc.json()
    const store = new MessageStore(t.db, t.blobs)
    const raw = Buffer.from(
      'From: Ayşe <ayse@example.com>\r\nTo: ali@shop.mail.example.test\r\nSubject: Selam\r\nMessage-ID: <r1@example.com>\r\n\r\nNaber\r\n',
    )
    const message = await store.deliver(account.id, raw)
    await recordReceived(t.db, account.id, message.id)
    await dispatcher().tick()
    const payload = JSON.parse(hits[0]?.body ?? '{}')
    expect(payload).toMatchObject({
      type: 'email.received',
      data: {
        account_id: account.id,
        message_id: message.id,
        to: 'ali@shop.mail.example.test',
        subject: 'Selam',
      },
    })
  })
})

describe('signature', () => {
  it('matches the Standard Webhooks / Svix reference vector', () => {
    const sig = signWebhook(
      'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
      'msg_p5jXN8AQM9LWM0D4loKWxJek',
      1614265330,
      '{"test": 2432232314}',
    )
    expect(sig).toBe('v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=')
  })

  it('rejects tampered bodies, wrong secrets and old timestamps', () => {
    const secret = `whsec_${Buffer.from('0123456789abcdef0123').toString('base64')}`
    const now = 1_800_000_000
    const body = '{"a":1}'
    const headers = {
      id: 'msg_1',
      timestamp: String(now),
      signature: signWebhook(secret, 'msg_1', now, body),
    }
    expect(verifyWebhook(secret, headers, body, { now })).toBe(true)
    expect(verifyWebhook(secret, headers, '{"a":2}', { now })).toBe(false)
    expect(verifyWebhook('whsec_b3RoZXI=', headers, body, { now })).toBe(false)
    expect(verifyWebhook(secret, headers, body, { now: now + 3600 })).toBe(false)
    // Several signatures (during secret rotation) are separated by spaces.
    expect(
      verifyWebhook(secret, { ...headers, signature: `v1,bogus ${headers.signature}` }, body, {
        now,
      }),
    ).toBe(true)
  })
})
