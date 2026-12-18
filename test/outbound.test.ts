import type { AddressInfo } from 'node:net'
import { eq } from 'drizzle-orm'
import { dkimVerify } from 'mailauth'
import { SMTPServer } from 'smtp-server'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { type App, apps, emailEvents, outboundRecipients, suppressions } from '../src/db/schema.js'
import { silentLogger } from '../src/lib/logger.js'
import { NoMxError } from '../src/outbound/mx.js'
import { OutboundQueue } from '../src/outbound/queue.js'
import { DeliveryWorker, MAX_QUEUE_AGE_MS } from '../src/outbound/worker.js'
import { MessageStore } from '../src/services/messages.js'
import { setupTestApp } from './helpers.js'

let t: Awaited<ReturnType<typeof setupTestApp>>
let remote: SMTPServer
let remotePort: number
const received: { from: string; to: string[]; raw: string }[] = []
let clock = new Date()

beforeAll(async () => {
  t = await setupTestApp()
  // A fake remote MX: "unknown*" is a hard bounce, "later*" a temporary failure.
  remote = new SMTPServer({
    authOptional: true,
    disabledCommands: ['AUTH', 'STARTTLS'],
    logger: false,
    onRcptTo(addr, _s, cb) {
      if (addr.address.startsWith('unknown')) {
        return cb(Object.assign(new Error('5.1.1 User unknown'), { responseCode: 550 }))
      }
      if (addr.address.startsWith('later')) {
        return cb(Object.assign(new Error('4.7.1 Try again later'), { responseCode: 451 }))
      }
      cb()
    },
    onData(stream, session, cb) {
      const chunks: Buffer[] = []
      stream.on('data', (c: Buffer) => chunks.push(c))
      stream.on('end', () => {
        received.push({
          from: session.envelope.mailFrom ? session.envelope.mailFrom.address : '',
          to: session.envelope.rcptTo.map((r) => r.address),
          raw: Buffer.concat(chunks).toString(),
        })
        cb()
      })
    },
  })
  await new Promise<void>((resolve) => remote.listen(0, '127.0.0.1', resolve))
  remotePort = (remote.server.address() as AddressInfo).port
})
beforeEach(async () => {
  await t.reset()
  received.length = 0
  clock = new Date(Date.now() + 5000) // just ahead of the rows the tests enqueue
})
afterAll(async () => {
  await new Promise<void>((resolve) => remote.close(() => resolve()))
  await t.close()
})

function worker(resolveMx = async () => [{ host: '127.0.0.1', priority: 10 }]) {
  return new DeliveryWorker({
    db: t.db,
    blobs: t.blobs,
    store: new MessageStore(t.db, t.blobs),
    logger: silentLogger,
    resolveMx,
    helo: 'mx.example.test',
    port: remotePort,
    now: () => clock,
  })
}

async function setup(slug = 'shop') {
  const a = await t.appWithKey(slug)
  const res = await t.request('POST', '/v1/accounts', { token: a.key, body: { local_part: 'ali' } })
  const { account } = await res.json()
  const [app] = await t.db.select().from(apps).where(eq(apps.id, a.app.id))
  const queue = new OutboundQueue(t.db, t.blobs)
  const from = `ali@${slug}.mail.example.test`
  const send = (to: string[], subject = 'Merhaba') =>
    queue.enqueue({
      app: app as App,
      accountId: account.id,
      mailFrom: from,
      recipients: to,
      raw: Buffer.from(
        [
          `From: Ali <${from}>`,
          `To: ${to.join(', ')}`,
          `Subject: ${subject}`,
          `Message-ID: <${Math.random().toString(36).slice(2)}@${slug}.mail.example.test>`,
          'Date: Tue, 15 Dec 2026 10:00:00 +0000',
          'Content-Type: text/plain; charset=utf-8',
          '',
          'Selam!',
          '',
        ].join('\r\n'),
      ),
    })
  return { ...a, app: app as App, account, send, from }
}

async function statusOf(address: string) {
  const [row] = await t.db
    .select()
    .from(outboundRecipients)
    .where(eq(outboundRecipients.address, address))
  return row
}

describe('outbound delivery', () => {
  it('signs with DKIM and delivers to the remote MX', async () => {
    const s = await setup()
    await s.send(['ayse@example.com'])
    expect(await worker().tick()).toBe(1)

    expect(received).toHaveLength(1)
    expect(received[0]).toMatchObject({ from: s.from, to: ['ayse@example.com'] })
    expect(received[0]?.raw).toMatch(/^DKIM-Signature: v=1; a=rsa-sha256; c=relaxed\/relaxed;/)

    const dns = await (await t.admin('GET', `/admin/apps/${s.app.id}/dns`)).json()
    const dkim = dns.records.find((r: { name: string }) => r.name.includes('._domainkey.'))
    const verified = await dkimVerify(Buffer.from(received[0]?.raw ?? ''), {
      resolver: async (name: string, type: string) => {
        if (type === 'TXT' && name === dkim.name) return [[dkim.value]]
        throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' })
      },
    })
    expect(verified.results[0]?.status.result).toBe('pass')
    // `<slug>.<base>` apps are signed with the base domain's key (relaxed DMARC alignment).
    expect(verified.results[0]?.signingDomain).toBe('mail.example.test')

    expect(await statusOf('ayse@example.com')).toMatchObject({ status: 'delivered', attempts: 1 })
    const events = await t.db.select().from(emailEvents)
    expect(events.map((e) => e.type).sort()).toEqual(['delivered', 'queued'])
  })

  it('sends one transaction per domain and handles mixed results', async () => {
    const s = await setup()
    await s.send(['a@example.com', 'unknown@example.com', 'b@other.test'])
    await worker().tick()
    expect(received.map((r) => r.to).sort()).toEqual([['a@example.com'], ['b@other.test']])
    expect((await statusOf('a@example.com'))?.status).toBe('delivered')
    expect((await statusOf('unknown@example.com'))?.status).toBe('bounced')
  })

  it('bounces hard failures, suppresses the address and tells the sender', async () => {
    const s = await setup()
    await s.send(['unknown@example.com'])
    await worker().tick()
    const row = await statusOf('unknown@example.com')
    expect(row?.status).toBe('bounced')
    expect(row?.lastResponse).toContain('5.1.1')
    const sup = await t.db.select().from(suppressions)
    expect(sup).toMatchObject([{ address: 'unknown@example.com', reason: 'hard_bounce' }])

    const inbox = await (
      await t.request('GET', `/v1/accounts/${s.account.id}/messages?mailbox=inbox`, {
        token: s.key,
      })
    ).json()
    expect(inbox.messages[0].subject).toBe('Undelivered Mail Returned to Sender')

    const again = await s.send(['unknown@example.com', 'ok@example.com'])
    expect(again.suppressed).toEqual(['unknown@example.com'])
    expect(again.queued).toEqual(['ok@example.com'])
  })

  it('retries temporary failures with backoff and bounces after the queue lifetime', async () => {
    const s = await setup()
    await s.send(['later@example.com'])
    const w = worker()
    await w.tick()
    let row = await statusOf('later@example.com')
    expect(row).toMatchObject({ status: 'queued', attempts: 1 })
    expect(row?.nextAttemptAt.getTime()).toBe(clock.getTime() + 60_000)

    expect(await w.tick()).toBe(0) // not due yet
    clock = new Date(clock.getTime() + 61_000)
    await w.tick()
    row = await statusOf('later@example.com')
    expect(row).toMatchObject({ status: 'queued', attempts: 2 })
    expect(row?.nextAttemptAt.getTime()).toBe(clock.getTime() + 300_000)

    clock = new Date(clock.getTime() + MAX_QUEUE_AGE_MS)
    await w.tick()
    row = await statusOf('later@example.com')
    expect(row?.status).toBe('bounced')
    expect(row?.lastResponse).toMatch(/^expired: /)
    // a temporary failure is not a reason to suppress
    expect(await t.db.select().from(suppressions)).toHaveLength(0)
  })

  it('bounces domains without mail servers', async () => {
    const s = await setup()
    await s.send(['x@nomail.test'])
    await worker(async () => {
      throw new NoMxError('nomail.test has no MX or address records')
    }).tick()
    expect((await statusOf('x@nomail.test'))?.status).toBe('bounced')
  })

  it('backs off instead of looping when a group fails unexpectedly', async () => {
    const s = await setup()
    await s.send(['boom@example.com'])
    const w = new DeliveryWorker({
      db: t.db,
      blobs: { put: t.blobs.put.bind(t.blobs), get: async () => null }, // blob vanished
      store: new MessageStore(t.db, t.blobs),
      logger: silentLogger,
      resolveMx: async () => [{ host: '127.0.0.1', priority: 10 }],
      helo: 'mx.example.test',
      port: remotePort,
      now: () => clock,
    })
    expect(await w.tick()).toBe(1)
    expect(await w.tick()).toBe(0)
    const row = await statusOf('boom@example.com')
    expect(row).toMatchObject({ status: 'queued', attempts: 0, lockedUntil: null })
    expect(row?.nextAttemptAt.getTime()).toBe(clock.getTime() + 300_000)
  })

  it('honours MTA-STS enforce policies: matching MX only, verified TLS', async () => {
    const s = await setup()
    await s.send(['a@sts.example'])
    const attempts: { host: string; requireTls?: boolean }[] = []
    const stsWorker = (mode: 'enforce' | 'testing', enforce = true) =>
      new DeliveryWorker({
        db: t.db,
        blobs: t.blobs,
        store: new MessageStore(t.db, t.blobs),
        logger: silentLogger,
        resolveMx: async () => [
          { host: 'evil.attacker.test', priority: 5 },
          { host: 'mx1.sts.example', priority: 10 },
        ],
        helo: 'mx.example.test',
        now: () => clock,
        deliver: async (a) => {
          attempts.push({ host: a.host, requireTls: a.requireTls })
          return a.recipients.map((address) => ({ address, outcome: 'ok', response: '250 ok' }))
        },
        mtaSts: {
          resolver: { policyFor: async () => ({ mode, mx: ['*.sts.example'], maxAge: 86400 }) },
          enforce,
        },
      })
    await stsWorker('enforce').tick()
    expect(attempts).toEqual([{ host: 'mx1.sts.example', requireTls: true }])

    attempts.length = 0
    await s.send(['b@sts.example'])
    await stsWorker('testing').tick()
    expect(attempts).toEqual([{ host: 'evil.attacker.test', requireTls: false }])

    attempts.length = 0
    await s.send(['c@sts.example'])
    await stsWorker('enforce', false).tick() // enforcement switched off: log only
    expect(attempts).toEqual([{ host: 'evil.attacker.test', requireTls: false }])
  })

  it('does not deliver twice when workers run concurrently', async () => {
    const s = await setup()
    await s.send(['one@example.com'])
    await Promise.all([worker().tick(), worker().tick()])
    expect(received).toHaveLength(1)
  })
})

describe('sending rules', () => {
  it('only sends from the app domain', async () => {
    const s = await setup()
    const queue = new OutboundQueue(t.db, t.blobs)
    await expect(
      queue.enqueue({
        app: s.app,
        mailFrom: 'x@gmail.com',
        recipients: ['a@b.c'],
        raw: Buffer.from('x'),
      }),
    ).rejects.toMatchObject({ status: 422, code: 'invalid_sender' })
  })

  it('enforces the daily send limit', async () => {
    const s = await setup()
    await t.admin('PATCH', `/admin/apps/${s.app.id}`, { daily_send_limit: 1 })
    const [app] = await t.db.select().from(apps).where(eq(apps.id, s.app.id))
    expect(app?.dailySendLimit).toBe(1)
    const queue = new OutboundQueue(t.db, t.blobs)
    const raw = Buffer.from('From: x\r\n\r\nhi')
    await queue.enqueue({ app: app as App, mailFrom: s.from, recipients: ['a@example.com'], raw })
    await expect(
      queue.enqueue({ app: app as App, mailFrom: s.from, recipients: ['a@example.com'], raw }),
    ).rejects.toMatchObject({ status: 429, code: 'daily_limit_reached' })
  })

  it('counts recipients, not messages, against the daily limit', async () => {
    const s = await setup()
    await t.admin('PATCH', `/admin/apps/${s.app.id}`, { daily_send_limit: 3 })
    const [app] = await t.db.select().from(apps).where(eq(apps.id, s.app.id))
    const queue = new OutboundQueue(t.db, t.blobs)
    const raw = Buffer.from('From: x\r\n\r\nhi')
    const send = (recipients: string[]) =>
      queue.enqueue({ app: app as App, mailFrom: s.from, recipients, raw })
    await expect(
      send(['a@example.com', 'b@example.com', 'c@example.com', 'd@example.com']),
    ).rejects.toMatchObject({
      status: 429,
    })
    await send(['a@example.com', 'b@example.com'])
    await expect(send(['c@example.com', 'd@example.com'])).rejects.toMatchObject({ status: 429 })
    await send(['c@example.com'])
  })
})

describe('GET /admin/apps/:id/dns', () => {
  it('returns MX, SPF and the base DKIM record and keeps the DKIM key stable', async () => {
    const s = await setup()
    const r1 = await (await t.admin('GET', `/admin/apps/${s.app.id}/dns`)).json()
    const r2 = await (await t.admin('GET', `/admin/apps/${s.app.id}/dns`)).json()
    expect(r1).toEqual(r2)
    expect(r1.records).toMatchObject([
      { type: 'MX', name: 'shop.mail.example.test', value: 'mx.example.test', priority: 10 },
      { type: 'TXT', name: 'shop.mail.example.test', value: 'v=spf1 mx ~all' },
      { type: 'TXT', value: expect.stringMatching(/^v=DKIM1; k=rsa; p=[A-Za-z0-9+/=]{300,}$/) },
    ])
    expect(r1.records).toHaveLength(3)
    expect(r1.records[2].name).toMatch(/^bm\d{6}\._domainkey\.mail\.example\.test$/)
    expect(r1.wildcard).toEqual([
      { type: 'MX', name: '*.mail.example.test', value: 'mx.example.test', priority: 10 },
      { type: 'TXT', name: '*.mail.example.test', value: 'v=spf1 mx ~all' },
    ])
  })
})
