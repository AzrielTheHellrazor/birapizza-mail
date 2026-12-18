import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { type Alert, OpsAlerter } from '../src/alerts/alerter.js'
import {
  type App,
  apps,
  emailEvents,
  outboundMessages,
  outboundRecipients,
  suppressions,
} from '../src/db/schema.js'
import { silentLogger } from '../src/lib/logger.js'
import { BlocklistMonitor, reverseIp } from '../src/outbound/blocklist.js'
import { ReputationGuard } from '../src/outbound/guard.js'
import { OutboundQueue } from '../src/outbound/queue.js'
import { DeliveryWorker } from '../src/outbound/worker.js'
import { MessageStore } from '../src/services/messages.js'
import type { SpamChecker, SpamResult } from '../src/smtp/spam.js'
import { setupTestApp } from './helpers.js'

let t: Awaited<ReturnType<typeof setupTestApp>>
beforeAll(async () => {
  t = await setupTestApp()
})
beforeEach(() => t.reset())
afterAll(() => t.close())

const DOMAIN = 'shop.mail.example.test'

class Alerts {
  sent: Alert[] = []
  async send(a: Alert) {
    this.sent.push(a)
  }
}

async function loadApp(id: string): Promise<App> {
  const [app] = await t.db.select().from(apps).where(eq(apps.id, id))
  if (!app) throw new Error('no app')
  return app
}

async function setup() {
  const a = await t.appWithKey('shop')
  const app = await loadApp(a.app.id)
  const queue = new OutboundQueue(t.db, t.blobs)
  const send = async (to: string[]) =>
    (
      await queue.enqueue({
        app,
        mailFrom: `hi@${DOMAIN}`,
        recipients: to,
        raw: Buffer.from(`From: hi@${DOMAIN}\r\nSubject: x\r\n\r\nx\r\n`),
      })
    ).message
  /** Records `n` events of `type` for app `a`, on one message. */
  const events = async (type: string, n: number, detail = '') => {
    const m = await send([`x${Math.random()}@example.org`])
    await t.db.insert(emailEvents).values(
      Array.from({ length: n }, (_, i) => ({
        appId: app.id,
        messageId: m.id,
        recipient: `r${i}@example.org`,
        type,
        detail,
      })),
    )
  }
  return { ...a, events, send }
}

describe('reputation guard', () => {
  it('pauses an app over the bounce rate, holds its queue and refuses new mail', async () => {
    const s = await setup()
    await s.events('delivered', 18)
    await s.events('bounced', 2, '550 5.1.1 User unknown')
    const alerts = new Alerts()
    await new ReputationGuard(t.db, alerts, silentLogger).check()

    const app = await loadApp(s.app.id)
    expect(app.sendingPausedAt).not.toBeNull()
    expect(app.sendingPausedReason).toMatch(/bounce rate 10\.0%/)
    expect(alerts.sent[0]).toMatchObject({ priority: 'urgent' })

    // Queued mail of a paused app is not claimed.
    let attempts = 0
    const worker = new DeliveryWorker({
      db: t.db,
      blobs: t.blobs,
      store: new MessageStore(t.db, t.blobs),
      logger: silentLogger,
      resolveMx: async () => [{ host: 'mx.example.org', priority: 10 }],
      helo: 'mx.example.test',
      deliver: async (a) => {
        attempts++
        return a.recipients.map((address) => ({ address, outcome: 'ok', response: '250' }))
      },
    })
    expect(await worker.tick()).toBe(0)
    expect(attempts).toBe(0)

    const res = await t.request('POST', '/v1/emails', {
      token: s.key,
      body: { from: `hi@${DOMAIN}`, to: 'a@example.com', subject: 'x', text: 'x' },
    })
    expect(res.status).toBe(403)
    expect((await res.json()).error.code).toBe('sending_paused')

    // Only an admin resumes; the old bounces no longer count afterwards.
    const resumed = await t.admin('POST', `/admin/apps/${s.app.id}/resume`)
    expect((await resumed.json()).app.sending_paused).toBe(false)
    await new ReputationGuard(t.db, alerts, silentLogger).check()
    expect((await loadApp(s.app.id)).sendingPausedAt).toBeNull()
    expect(await worker.tick()).toBeGreaterThan(0)
  })

  it('pauses on complaints, ignores small samples and blocklist bounces', async () => {
    const s = await setup()
    await s.events('delivered', 10)
    await s.events('bounced', 5, '550 5.1.1 User unknown')
    const guard = new ReputationGuard(t.db, new Alerts(), silentLogger)
    await guard.check()
    expect((await loadApp(s.app.id)).sendingPausedAt).toBeNull()

    await s.events('delivered', 100)
    await s.events('bounced', 20, '554 5.7.1 Client host blocked using zen.spamhaus.org')
    await guard.check()
    expect((await loadApp(s.app.id)).sendingPausedAt).toBeNull()

    await s.events('complained', 1)
    await guard.check()
    expect((await loadApp(s.app.id)).sendingPausedReason).toMatch(/complaint rate/)
  })

  it('only alerts on a volume spike', async () => {
    const s = await setup()
    await s.send(Array.from({ length: 50 }, (_, i) => `u${i}@example.org`))
    await s.send(Array.from({ length: 50 }, (_, i) => `v${i}@example.org`))
    const alerts = new Alerts()
    await new ReputationGuard(t.db, alerts, silentLogger).check()
    expect(alerts.sent.map((a) => a.title)).toEqual(['Sudden sending spike: shop'])
    expect((await loadApp(s.app.id)).sendingPausedAt).toBeNull()
  })

  it('lets an admin pause and resume by hand', async () => {
    const s = await setup()
    const res = await t.admin('POST', `/admin/apps/${s.app.id}/pause`, { reason: 'test' })
    expect((await res.json()).app).toMatchObject({
      sending_paused: true,
      sending_paused_reason: 'admin: test',
    })
  })
})

describe('ops alerter', () => {
  it('posts to ntfy and holds repeats of the same key', async () => {
    const calls: { url: string; init: RequestInit }[] = []
    let now = 0
    const alerter = new OpsAlerter(
      silentLogger,
      {
        url: 'https://ntfy.example.test/',
        topic: 'mail',
        token: 'tk',
        fetchFn: async (url, init) => {
          calls.push({ url: String(url), init: init ?? {} })
          return new Response('{}')
        },
      },
      () => now,
    )
    const alert = { title: 'Karalistede: ş', message: 'm', key: 'k', tags: ['warning'] }
    await alerter.send(alert)
    await alerter.send(alert)
    now = 3600_001
    await alerter.send(alert)
    expect(calls).toHaveLength(2)
    expect(calls[0]?.url).toBe('https://ntfy.example.test/mail')
    const h = calls[0]?.init.headers as Record<string, string>
    expect(h.Authorization).toBe('Bearer tk')
    expect(h.Tags).toBe('warning')
    expect(h.Title).toMatch(/^=\?UTF-8\?B\?/)
  })
})

describe('blocklist monitor', () => {
  it('reverses IPv4 and IPv6 addresses', () => {
    expect(reverseIp('178.105.247.37')).toBe('37.247.105.178')
    expect(reverseIp('2a01:4f8:c015:18db::1')).toBe(
      '1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.b.d.8.1.5.1.0.c.8.f.4.0.1.0.a.2',
    )
  })

  it('reports listings and treats Spamhaus error codes as errors', async () => {
    const answers: Record<string, string[]> = {
      '37.247.105.178.bl.spamcop.net': ['127.0.0.2'],
      '37.247.105.178.KEY12345.zen.dq.spamhaus.net': ['127.255.255.254'],
    }
    const alerts = new Alerts()
    const monitor = new BlocklistMonitor(
      {
        ips: ['178.105.247.37', '2a01:4f8:c015:18db::1'],
        domains: ['mail.bira.pizza'],
        dqsKey: 'KEY12345',
        resolve4: async (name) => {
          const a = answers[name]
          if (a) return a
          throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' })
        },
      },
      alerts,
      silentLogger,
    )
    const names = monitor.queries().map((q) => q[2])
    expect(names).toContain('mail.bira.pizza.KEY12345.dbl.dq.spamhaus.net')
    // Only Spamhaus is asked about IPv6.
    expect(names.filter((n) => n.startsWith('1.0.0.0'))).toEqual([
      '1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.b.d.8.1.5.1.0.c.8.f.4.0.1.0.a.2.KEY12345.zen.dq.spamhaus.net',
    ])
    const hits = await monitor.check()
    expect(hits).toEqual([{ list: 'SpamCop', target: '178.105.247.37', codes: ['127.0.0.2'] }])
    expect(alerts.sent.map((a) => a.title).sort()).toEqual([
      'Blocklisted: 178.105.247.37',
      'Spamhaus ZEN refused the query',
    ])
  })

  it('does not call a check with failed queries clean', async () => {
    const logs: string[] = []
    const logger = {
      ...silentLogger,
      info: (m: string) => logs.push(m),
      warn: (m: string) => logs.push(m),
    }
    const m = new BlocklistMonitor(
      {
        ips: ['1.2.3.4'],
        domains: [],
        resolve4: async () => {
          throw Object.assign(new Error('servfail'), { code: 'ESERVFAIL' })
        },
      },
      new Alerts(),
      logger,
    )
    expect(await m.check()).toEqual([])
    expect(logs).toContain('blocklist check incomplete')
    expect(logs).not.toContain('blocklist check clean')
  })

  it('skips Spamhaus without a DQS key', () => {
    const m = new BlocklistMonitor(
      { ips: ['1.2.3.4'], domains: ['x.test'] },
      new Alerts(),
      silentLogger,
    )
    expect(m.queries().some((q) => q[0].startsWith('Spamhaus'))).toBe(false)
  })
})

describe('outbound spam scan', () => {
  const result = (score: number, action: SpamResult['action'] = 'no action'): SpamResult => ({
    action,
    score,
    requiredScore: 15,
    symbols: [{ name: 'BAD', score }],
  })

  async function queueWith(spam: SpamChecker, alerts = new Alerts()) {
    const a = await t.appWithKey('shop')
    const app = await loadApp(a.app.id)
    const queue = new OutboundQueue(t.db, t.blobs, {
      spam,
      rejectScore: 10,
      mta: 'mx.example.test',
      logger: silentLogger,
      alerter: alerts,
    })
    const send = () =>
      queue.enqueue({
        app,
        mailFrom: `hi@${DOMAIN}`,
        recipients: ['a@example.org'],
        raw: Buffer.from(`From: hi@${DOMAIN}\r\nSubject: x\r\n\r\nx\r\n`),
      })
    return { send, alerts }
  }

  it('refuses high-scoring mail and queues nothing', async () => {
    let user: string | undefined
    const { send, alerts } = await queueWith({
      check: async (i) => {
        user = i.user
        return result(12)
      },
    })
    await expect(send()).rejects.toMatchObject({ status: 422, code: 'rejected_as_spam' })
    expect(user).toBe(`hi@${DOMAIN}`)
    expect(await t.db.select().from(outboundMessages)).toHaveLength(0)
    expect(alerts.sent).toHaveLength(1)
  })

  it("refuses Rspamd's reject action and passes clean mail", async () => {
    const r = await queueWith({ check: async () => result(3, 'reject') })
    await expect(r.send()).rejects.toMatchObject({ code: 'rejected_as_spam' })
    await t.reset()
    const ok = await queueWith({ check: async () => result(4, 'add header') })
    expect((await ok.send()).queued).toEqual(['a@example.org'])
  })

  it('sends unscanned when Rspamd is down', async () => {
    const { send } = await queueWith({
      check: async () => {
        throw new Error('ECONNREFUSED')
      },
    })
    expect((await send()).queued).toHaveLength(1)
  })
})

describe('one-click unsubscribe', () => {
  it('adds signed List-Unsubscribe headers and suppresses on POST', async () => {
    const a = await t.appWithKey('shop')
    const res = await t.request('POST', '/v1/emails', {
      token: a.key,
      body: {
        from: `hi@${DOMAIN}`,
        to: 'Ayşe <ayse@example.com>',
        subject: 'Bülten',
        text: 'x',
        unsubscribe: true,
      },
    })
    expect(res.status).toBe(200)
    const [m] = await t.db.select().from(outboundMessages)
    const raw = (await t.blobs.get(m?.blobId ?? ''))?.toString() ?? ''
    const headers = raw.split('\r\n\r\n')[0]?.replace(/\r\n[ \t]+/g, ' ') ?? ''
    const url = /^List-Unsubscribe: <([^>]+)>/m.exec(headers)?.[1] ?? ''
    expect(url).toMatch(/^https:\/\/api\.mail\.example\.test\/unsubscribe\//)
    expect(headers).toMatch(/^List-Unsubscribe-Post: List-Unsubscribe=One-Click/m)
    const signed = /^DKIM-Signature:.*?h=([^;]+);/m.exec(headers)?.[1]?.replace(/\s/g, '') ?? ''
    expect(signed.toLowerCase().split(':')).toEqual(
      expect.arrayContaining(['list-unsubscribe', 'list-unsubscribe-post']),
    )

    const path = new URL(url).pathname
    expect((await t.request('GET', path)).status).toBe(200)
    expect(await t.db.select().from(suppressions)).toHaveLength(0)
    const post = await t.request('POST', path, {
      raw: 'List-Unsubscribe=One-Click',
      contentType: 'application/x-www-form-urlencoded',
    })
    expect(post.status).toBe(200)
    expect(await t.db.select().from(suppressions)).toMatchObject([
      { appId: a.app.id, address: 'ayse@example.com', reason: 'unsubscribe' },
    ])
    expect((await t.request('POST', `${path}x`)).status).toBe(404)

    // The next mail to that address is suppressed.
    await t.request('POST', '/v1/emails', {
      token: a.key,
      body: { from: `hi@${DOMAIN}`, to: 'ayse@example.com', subject: 'x', text: 'x' },
    })
    const rows = await t.db.select().from(outboundRecipients)
    expect(rows.map((r) => r.status).sort()).toEqual(['queued', 'suppressed'])
  })

  it('needs exactly one recipient', async () => {
    const a = await t.appWithKey('shop')
    const res = await t.request('POST', '/v1/emails', {
      token: a.key,
      body: {
        from: `hi@${DOMAIN}`,
        to: ['a@example.com', 'b@example.com'],
        subject: 'x',
        text: 'x',
        unsubscribe: true,
      },
    })
    expect(res.status).toBe(422)
  })
})
