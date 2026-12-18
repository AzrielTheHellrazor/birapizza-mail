import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { BiraMail, Biramail, verifyWebhook } from '../sdk/src/index.js'
import { silentLogger } from '../src/lib/logger.js'
import { WebhookDispatcher } from '../src/webhooks/dispatcher.js'
import { setupTestApp } from './helpers.js'

let t: Awaited<ReturnType<typeof setupTestApp>>
beforeAll(async () => {
  t = await setupTestApp()
})
beforeEach(() => t.reset())
afterAll(() => t.close())

const DOMAIN = 'shop.mail.example.test'

async function client() {
  const a = await t.appWithKey('shop')
  const fetchViaApp = ((input: string | URL | Request, init?: RequestInit) =>
    t.app.request(String(input), init)) as typeof fetch
  return new Biramail(a.key, { baseUrl: 'http://biramail.test', fetch: fetchViaApp })
}

describe('SDK', () => {
  it('sends, reads, lists, reschedules and cancels emails', async () => {
    const mail = await client()
    const sent = await mail.emails.send(
      {
        from: `Shop <hello@${DOMAIN}>`,
        to: 'ayse@example.com',
        subject: 'Merhaba',
        html: '<p>Merhaba</p>',
        attachments: [{ filename: 'a.txt', content: Buffer.from('selam') }],
        tags: [{ name: 'kind', value: 'welcome' }],
        scheduledAt: new Date(Date.now() + 3600_000),
      },
      { idempotencyKey: 'welcome-1' },
    )
    expect(sent.error).toBeNull()
    const id = sent.data?.id ?? ''

    const again = await mail.emails.send(
      {
        from: `Shop <hello@${DOMAIN}>`,
        to: 'ayse@example.com',
        subject: 'Merhaba',
        html: '<p>Merhaba</p>',
        attachments: [{ filename: 'a.txt', content: Buffer.from('selam') }],
        tags: [{ name: 'kind', value: 'welcome' }],
        scheduledAt: new Date(Date.now() + 3600_000),
      },
      { idempotencyKey: 'welcome-1' },
    )
    // The body differs (new scheduledAt), so the reused key is refused.
    expect(again.error?.name).toBe('invalid_idempotent_request')

    const got = await mail.emails.get(id)
    expect(got.data).toMatchObject({ id, subject: 'Merhaba', last_event: 'scheduled' })

    const later = new Date(Date.now() + 7200_000)
    const moved = await mail.emails.update(id, { scheduledAt: later })
    expect(moved.data?.scheduled_at).toBe(later.toISOString())
    const canceled = await mail.emails.cancel(id)
    expect(canceled.data?.last_event).toBe('canceled')

    const list = await mail.emails.list({ limit: 10 })
    expect(list.data?.data.map((e) => e.id)).toEqual([id])
  })

  it('returns errors instead of throwing', async () => {
    const mail = await client()
    const res = await mail.emails.send({
      from: 'x@example.com',
      to: 'a@example.com',
      subject: 's',
      text: 't',
    })
    expect(res.data).toBeNull()
    expect(res.error).toMatchObject({ statusCode: 422, name: 'invalid_sender' })

    const missing = await mail.emails.get('00000000-0000-4000-8000-000000000000')
    expect(missing.error?.statusCode).toBe(404)
  })

  it('sends batches and manages accounts', async () => {
    const mail = await client()
    const batch = await mail.batch.send([
      { from: `hello@${DOMAIN}`, to: 'a@example.com', subject: '1', text: '1' },
      { from: `hello@${DOMAIN}`, to: 'b@example.com', subject: '2', text: '2' },
    ])
    expect(batch.data?.data).toHaveLength(2)

    const created = await mail.accounts.create({ localPart: 'ali', displayName: 'Ali' })
    expect(created.data?.account.address).toBe(`ali@${DOMAIN}`)
    expect(created.data?.password).toBeTruthy()
    const id = created.data?.account.id ?? ''
    expect(
      (await mail.accounts.update(id, { displayName: 'Ali V.' })).data?.account.display_name,
    ).toBe('Ali V.')
    expect((await mail.accounts.list()).data?.accounts).toHaveLength(1)
    expect((await mail.accounts.remove(id)).error).toBeNull()
    expect((await mail.accounts.get(id)).error?.statusCode).toBe(404)
  })

  it('verifies webhooks delivered by the service', async () => {
    const mail = await client()
    const received: { body: string; headers: Headers }[] = []
    const hook = await mail.webhooks.create({
      url: 'https://app.example.test/hook',
      events: ['email.sent'],
    })
    const secret = hook.data?.secret ?? ''
    await mail.emails.send({
      from: `hello@${DOMAIN}`,
      to: 'a@example.com',
      subject: 'x',
      text: 'x',
    })

    const capture = (async (_url: string | URL | Request, init?: RequestInit) => {
      received.push({ body: String(init?.body), headers: new Headers(init?.headers) })
      return new Response('ok')
    }) as typeof fetch
    await new WebhookDispatcher({
      db: t.db,
      logger: silentLogger,
      fetch: capture,
      now: () => new Date(Date.now() + 1000),
    }).tick()

    const hit = received[0]
    if (!hit) throw new Error('no webhook')
    const event = verifyWebhook<{ subject: string }>(hit.body, hit.headers, secret)
    expect(event.type).toBe('email.sent')
    expect(event.data.subject).toBe('x')
    expect(() => verifyWebhook(`${hit.body} `, hit.headers, secret)).toThrow(/invalid signature/)

    // Node's IncomingHttpHeaders shape (plain object) works too.
    const plain = Object.fromEntries(hit.headers.entries())
    expect(verifyWebhook(hit.body, plain, secret).type).toBe('email.sent')
  })

  it('needs a base URL and keeps the old class name', () => {
    const saved = process.env.BIRAMAIL_BASE_URL
    delete process.env.BIRAMAIL_BASE_URL
    try {
      expect(() => new Biramail('bm_x')).toThrow(/baseUrl/)
      process.env.BIRAMAIL_BASE_URL = 'https://api.example.com/'
      expect(new BiraMail('bm_x')).toBeInstanceOf(Biramail)
    } finally {
      if (saved === undefined) delete process.env.BIRAMAIL_BASE_URL
      else process.env.BIRAMAIL_BASE_URL = saved
    }
  })
})
