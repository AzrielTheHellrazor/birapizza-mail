import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  emailEvents,
  outboundMessages,
  outboundRecipients,
  suppressions,
} from '../src/db/schema.js'
import { setupTestApp } from './helpers.js'

let t: Awaited<ReturnType<typeof setupTestApp>>
beforeAll(async () => {
  t = await setupTestApp()
})
beforeEach(() => t.reset())
afterAll(() => t.close())

const DOMAIN = 'shop.mail.example.test'

async function setup() {
  const a = await t.appWithKey('shop')
  const send = (body: unknown, headers?: Record<string, string>) =>
    t.request('POST', '/v1/emails', { token: a.key, body, headers })
  return { ...a, send }
}

const basic = {
  from: `Shop <hello@${DOMAIN}>`,
  to: 'ayse@example.com',
  subject: 'Siparişiniz',
  html: '<p>Merhaba</p>',
  text: 'Merhaba',
}

async function rawOf(id: string) {
  const [m] = await t.db.select().from(outboundMessages).where(eq(outboundMessages.id, id))
  if (!m) throw new Error('no message')
  const raw = await t.blobs.get(m.blobId)
  if (!raw) throw new Error('no blob')
  return raw.toString()
}

describe('POST /v1/emails', () => {
  it('queues a signed message and returns its id', async () => {
    const { send } = await setup()
    const res = await send({
      ...basic,
      cc: ['Ali <ali@example.org>'],
      bcc: 'gizli@example.net',
      reply_to: `destek@${DOMAIN}`,
      headers: { 'X-Order': '42' },
      tags: [{ name: 'category', value: 'order' }],
      attachments: [{ filename: 'fatura.txt', content: Buffer.from('fatura').toString('base64') }],
    })
    expect(res.status).toBe(200)
    const { id } = await res.json()

    const recipients = await t.db
      .select()
      .from(outboundRecipients)
      .where(eq(outboundRecipients.messageId, id))
    expect(recipients.map((r) => r.address).sort()).toEqual([
      'ali@example.org',
      'ayse@example.com',
      'gizli@example.net',
    ])
    const raw = await rawOf(id)
    expect(raw).toMatch(/^DKIM-Signature: /)
    expect(raw).toContain(`From: Shop <hello@${DOMAIN}>`)
    expect(raw).toContain('X-Order: 42')
    expect(raw).toContain('filename=fatura.txt')
    expect(raw).not.toMatch(/^Bcc:/im)
    expect(raw).toContain(`Reply-To: destek@${DOMAIN}`)
  })

  it('rejects senders outside the app domain and bad input', async () => {
    const { send } = await setup()
    const foreign = await send({ ...basic, from: 'x@example.com' })
    expect(foreign.status).toBe(422)
    expect((await foreign.json()).error.code).toBe('invalid_sender')

    const noBody = await send({ ...basic, html: undefined, text: undefined })
    expect(noBody.status).toBe(400)
    const badTo = await send({ ...basic, to: 'not an address' })
    expect(badTo.status).toBe(422)
    const reserved = await send({ ...basic, headers: { From: `x@${DOMAIN}` } })
    expect(reserved.status).toBe(422)
    const badTag = await send({ ...basic, tags: [{ name: 'a b', value: 'x' }] })
    expect(badTag.status).toBe(400)
    const tooMany = await send({
      ...basic,
      to: Array.from({ length: 30 }, (_, i) => `a${i}@example.com`),
      cc: Array.from({ length: 30 }, (_, i) => `b${i}@example.com`),
    })
    expect(tooMany.status).toBe(422)
  })

  it('does not let subject or header values inject headers', async () => {
    const { send } = await setup()
    const res = await send({
      ...basic,
      subject: 'Merhaba\r\nBcc: evil@example.com',
      headers: { 'X-Order': '42\r\nX-Injected: yes' },
    })
    expect(res.status).toBe(200)
    const raw = await rawOf((await res.json()).id)
    const head = raw.split('\r\n\r\n')[0] ?? ''
    expect(head).not.toMatch(/^Bcc:/im)
    expect(head).not.toMatch(/^X-Injected:/im)
  })

  it('keeps a copy in the Sent mailbox when the sender is an account', async () => {
    const { key, send } = await setup()
    const acc = await t.request('POST', '/v1/accounts', { token: key, body: { local_part: 'ali' } })
    const { account } = await acc.json()
    const res = await send({ ...basic, from: `Ali <ali@${DOMAIN}>` })
    expect(res.status).toBe(200)
    const list = await t.request('GET', `/v1/accounts/${account.id}/messages?mailbox=sent`, {
      token: key,
    })
    const { messages } = await list.json()
    expect(messages).toHaveLength(1)
    expect(messages[0].subject).toBe('Siparişiniz')
    expect(messages[0].keywords).toContain('$seen')
  })

  it('marks suppressed recipients and reports them in the status', async () => {
    const { app, key, send } = await setup()
    await t.db
      .insert(suppressions)
      .values({ appId: app.id, address: 'ayse@example.com', reason: 'bounce' })
    const { id } = await (await send(basic)).json()
    const res = await t.request('GET', `/v1/emails/${id}`, { token: key })
    const email = await res.json()
    expect(email).toMatchObject({
      object: 'email',
      id,
      from: `"Shop" <hello@${DOMAIN}>`,
      to: ['ayse@example.com'],
      subject: 'Siparişiniz',
      last_event: 'suppressed',
      scheduled_at: null,
    })
    expect(email.recipients[0]).toMatchObject({ address: 'ayse@example.com', status: 'suppressed' })
  })

  it('enforces the daily send limit', async () => {
    const { app, send } = await setup()
    await t.admin('PATCH', `/admin/apps/${app.id}`, { daily_send_limit: 1 })
    expect((await send(basic)).status).toBe(200)
    const res = await send(basic)
    expect(res.status).toBe(429)
  })
})

describe('idempotency', () => {
  it('returns the first response for a retried request', async () => {
    const { send } = await setup()
    const first = await send(basic, { 'Idempotency-Key': 'order-42' })
    const again = await send(basic, { 'Idempotency-Key': 'order-42' })
    expect(again.status).toBe(200)
    expect(again.headers.get('idempotent-replayed')).toBe('true')
    expect((await again.json()).id).toBe((await first.json()).id)
    expect(await t.db.select().from(outboundMessages)).toHaveLength(1)

    const other = await send({ ...basic, subject: 'başka' }, { 'Idempotency-Key': 'order-42' })
    expect(other.status).toBe(422)
    expect((await other.json()).error.code).toBe('invalid_idempotent_request')
  })

  it('releases the key when the request fails', async () => {
    const { send } = await setup()
    const bad = await send({ ...basic, from: 'x@example.com' }, { 'Idempotency-Key': 'k1' })
    expect(bad.status).toBe(422)
    const fixed = await send(basic, { 'Idempotency-Key': 'k1' })
    expect(fixed.status).toBe(200)
  })

  it('keeps keys apart per app', async () => {
    const a = await setup()
    const b = await t.appWithKey('blog')
    await a.send(basic, { 'Idempotency-Key': 'same' })
    const res = await t.request('POST', '/v1/emails', {
      token: b.key,
      body: { ...basic, from: 'hi@blog.mail.example.test' },
      headers: { 'Idempotency-Key': 'same' },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('idempotent-replayed')).toBeNull()
  })
})

describe('POST /v1/emails/batch', () => {
  it('sends every entry and returns ids in order', async () => {
    const { key } = await setup()
    const res = await t.request('POST', '/v1/emails/batch', {
      token: key,
      body: [basic, { ...basic, to: ['b@example.com'], subject: 'İki' }],
    })
    expect(res.status).toBe(200)
    const { data } = await res.json()
    expect(data).toHaveLength(2)
    const second = await (await t.request('GET', `/v1/emails/${data[1].id}`, { token: key })).json()
    expect(second.subject).toBe('İki')
  })

  it('validates all entries before sending any', async () => {
    const { key } = await setup()
    const res = await t.request('POST', '/v1/emails/batch', {
      token: key,
      body: [basic, { ...basic, from: 'x@example.com' }],
    })
    expect(res.status).toBe(422)
    expect((await res.json()).error.details[0].path).toBe('1.from')
    expect(await t.db.select().from(outboundMessages)).toHaveLength(0)
  })

  it('rejects attachments and scheduling in batches', async () => {
    const { key } = await setup()
    const res = await t.request('POST', '/v1/emails/batch', {
      token: key,
      body: [{ ...basic, scheduled_at: new Date(Date.now() + 3600_000).toISOString() }],
    })
    expect(res.status).toBe(400)
  })

  it('checks the daily limit for the whole batch', async () => {
    const { app, key } = await setup()
    await t.admin('PATCH', `/admin/apps/${app.id}`, { daily_send_limit: 2 })
    const res = await t.request('POST', '/v1/emails/batch', {
      token: key,
      body: [basic, basic, basic],
    })
    expect(res.status).toBe(429)
    expect(await t.db.select().from(outboundMessages)).toHaveLength(0)
  })
})

describe('scheduled emails', () => {
  const inAnHour = () => new Date(Date.now() + 3600_000).toISOString()

  it('holds delivery until scheduled_at', async () => {
    const { key, send } = await setup()
    const at = inAnHour()
    const { id } = await (await send({ ...basic, scheduled_at: at })).json()
    const [r] = await t.db
      .select()
      .from(outboundRecipients)
      .where(eq(outboundRecipients.messageId, id))
    expect(r?.nextAttemptAt.toISOString()).toBe(at)
    const email = await (await t.request('GET', `/v1/emails/${id}`, { token: key })).json()
    expect(email.scheduled_at).toBe(at)
    expect(email.last_event).toBe('scheduled')
  })

  it('rejects times further than 30 days ahead', async () => {
    const { send } = await setup()
    const far = new Date(Date.now() + 31 * 86_400_000).toISOString()
    expect((await send({ ...basic, scheduled_at: far })).status).toBe(422)
  })

  it('can be rescheduled and canceled before delivery starts', async () => {
    const { key, send } = await setup()
    const { id } = await (await send({ ...basic, scheduled_at: inAnHour() })).json()
    const later = new Date(Date.now() + 7200_000).toISOString()
    const moved = await t.request('PATCH', `/v1/emails/${id}`, {
      token: key,
      body: { scheduled_at: later },
    })
    expect(moved.status).toBe(200)
    expect((await moved.json()).scheduled_at).toBe(later)

    const canceled = await t.request('POST', `/v1/emails/${id}/cancel`, { token: key })
    expect(canceled.status).toBe(200)
    const body = await canceled.json()
    expect(body.last_event).toBe('canceled')
    expect(body.recipients[0].status).toBe('canceled')
    const events = await t.db.select().from(emailEvents).where(eq(emailEvents.messageId, id))
    expect(events.map((e) => e.type).sort()).toEqual(['canceled', 'scheduled'])

    const again = await t.request('POST', `/v1/emails/${id}/cancel`, { token: key })
    expect(again.status).toBe(409)
  })

  it('refuses to cancel an email that is not scheduled', async () => {
    const { key, send } = await setup()
    const { id } = await (await send(basic)).json()
    const res = await t.request('POST', `/v1/emails/${id}/cancel`, { token: key })
    expect(res.status).toBe(409)
  })
})

describe('GET /v1/emails', () => {
  it('lists the app’s emails newest first with a cursor', async () => {
    const { key, send } = await setup()
    for (const s of ['bir', 'iki', 'üç']) await send({ ...basic, subject: s })
    const page1 = await (await t.request('GET', '/v1/emails?limit=2', { token: key })).json()
    expect(page1.object).toBe('list')
    expect(page1.data.map((e: { subject: string }) => e.subject)).toEqual(['üç', 'iki'])
    const page2 = await (
      await t.request('GET', `/v1/emails?limit=2&cursor=${page1.next_cursor}`, { token: key })
    ).json()
    expect(page2.data.map((e: { subject: string }) => e.subject)).toEqual(['bir'])
    expect(page2.next_cursor).toBeNull()
  })

  it('does not show other apps’ emails', async () => {
    const { send } = await setup()
    const { id } = await (await send(basic)).json()
    const other = await t.appWithKey('blog')
    expect((await t.request('GET', `/v1/emails/${id}`, { token: other.key })).status).toBe(404)
    const list = await (await t.request('GET', '/v1/emails', { token: other.key })).json()
    expect(list.data).toHaveLength(0)
  })
})
