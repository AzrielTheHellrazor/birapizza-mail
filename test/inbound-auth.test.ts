import { generateKeyPairSync } from 'node:crypto'
import net, { type AddressInfo } from 'node:net'
import { dkimSign } from 'mailauth'
import nodemailer from 'nodemailer'
import type { SMTPServer } from 'smtp-server'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { silentLogger } from '../src/lib/logger.js'
import { AccountService } from '../src/services/accounts.js'
import { MessageStore } from '../src/services/messages.js'
import {
  checkAuth,
  type DNSResolver,
  stripForgedAuthResults,
  verdictOf,
} from '../src/smtp/auth-check.js'
import { createInboundSmtp } from '../src/smtp/inbound.js'
import { IpLimiter, ipKey } from '../src/smtp/ip-limits.js'
import { setupTestApp } from './helpers.js'

const HOST = 'mx.example.test'

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'der' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
})

/** DNS for three sender domains: good.test (all pass), strict.test (p=reject), soft.test (p=quarantine). */
const zone: Record<string, string[][]> = {
  'TXT:good.test': [['v=spf1 ip4:127.0.0.1 -all']],
  'TXT:_dmarc.good.test': [['v=DMARC1; p=reject']],
  'TXT:s1._domainkey.good.test': [[`v=DKIM1; k=rsa; p=${publicKey.toString('base64')}`]],
  'TXT:strict.test': [['v=spf1 ip4:192.0.2.1 -all']],
  'TXT:_dmarc.strict.test': [['v=DMARC1; p=reject']],
  'TXT:soft.test': [['v=spf1 ip4:192.0.2.1 -all']],
  'TXT:_dmarc.soft.test': [['v=DMARC1; p=quarantine']],
}
const resolver: DNSResolver = async (domain, rrtype) => {
  const records = zone[`${rrtype}:${domain.toLowerCase()}`]
  if (records) return records
  throw Object.assign(new Error(`queryTxt ENOTFOUND ${domain}`), { code: 'ENOTFOUND' })
}

function message(from: string, extra = ''): Buffer {
  return Buffer.from(
    `From: <${from}>\r\nTo: <ali@shop.mail.example.test>\r\nSubject: Selam\r\n` +
      `Message-ID: <${Math.random()}@test>\r\nDate: Tue, 15 Dec 2026 12:00:00 +0000\r\n${extra}` +
      '\r\nMerhaba!\r\n',
  )
}

async function signed(raw: Buffer): Promise<Buffer> {
  const res = await dkimSign(raw, {
    canonicalization: 'relaxed/relaxed',
    algorithm: 'rsa-sha256',
    signatureData: [{ signingDomain: 'good.test', selector: 's1', privateKey }],
  })
  return Buffer.concat([Buffer.from(res.signatures), raw])
}

const base = { ip: '127.0.0.1', helo: 'sender.test', hostname: HOST, resolver }

describe('checkAuth', () => {
  it('passes an aligned, signed message and writes our results header', async () => {
    const raw = await signed(message('ayse@good.test'))
    const res = await checkAuth({ ...base, raw, sender: 'ayse@good.test' })
    expect(res.verdict).toEqual({ action: 'accept' })
    expect(res.headers).toMatch(/^Authentication-Results: mx\.example\.test;/m)
    expect(res.headers).toContain('spf=pass')
    expect(res.headers).toContain('dkim=pass')
    expect(res.headers).toContain('dmarc=pass')
    expect(res.headers.endsWith('\r\n')).toBe(true)
  })

  it('rejects a DMARC failure when the domain publishes p=reject', async () => {
    const res = await checkAuth({
      ...base,
      raw: message('ceo@strict.test'),
      sender: 'x@strict.test',
    })
    expect(res.verdict).toEqual({ action: 'reject', reason: 'DMARC policy of strict.test' })
  })

  it('sends a DMARC failure with p=quarantine to junk', async () => {
    const res = await checkAuth({ ...base, raw: message('ceo@soft.test'), sender: 'x@soft.test' })
    expect(res.verdict.action).toBe('junk')
  })

  it('accepts when the domain has no DMARC record', async () => {
    const res = await checkAuth({
      ...base,
      raw: message('a@nodmarc.test'),
      sender: 'a@nodmarc.test',
    })
    expect(res.verdict).toEqual({ action: 'accept' })
  })

  it('softens reject to junk when an ARC chain passes', () => {
    const result = {
      dmarc: { domain: 'strict.test', policy: 'reject', status: { result: 'fail' }, info: '' },
      arc: { status: { result: 'pass' } },
    } as unknown as Parameters<typeof verdictOf>[0]
    expect(verdictOf(result).action).toBe('junk')
  })
})

describe('stripForgedAuthResults', () => {
  it('drops only results that claim our host name, including folded lines', () => {
    const raw = Buffer.from(
      'Authentication-Results: MX.example.test;\r\n\tdkim=pass header.d=bank.test\r\n' +
        'Authentication-Results: mx.google.com; spf=pass\r\n' +
        'Subject: hi\r\n\r\nAuthentication-Results: mx.example.test; body stays\r\n',
    )
    const out = stripForgedAuthResults(raw, HOST).toString()
    expect(out).toBe(
      'Authentication-Results: mx.google.com; spf=pass\r\n' +
        'Subject: hi\r\n\r\nAuthentication-Results: mx.example.test; body stays\r\n',
    )
  })

  it('returns the same buffer when there is nothing to drop', () => {
    const raw = message('a@good.test')
    expect(stripForgedAuthResults(raw, HOST)).toBe(raw)
  })
})

describe('IpLimiter', () => {
  it('limits open connections and frees them on disconnect', () => {
    const l = new IpLimiter({ maxConnections: 2, connectionsPerMinute: 100 })
    expect(l.connect('192.0.2.1').ok).toBe(true)
    expect(l.connect('192.0.2.1').ok).toBe(true)
    expect(l.connect('192.0.2.1')).toEqual({ ok: false, reason: 'too many connections' })
    expect(l.connect('192.0.2.2').ok).toBe(true)
    l.disconnect('192.0.2.1')
    expect(l.connect('::ffff:192.0.2.1').ok).toBe(true)
  })

  it('limits new connections per minute', () => {
    let now = 0
    const l = new IpLimiter({ maxConnections: 100, connectionsPerMinute: 2, now: () => now })
    l.connect('2001:db8::1')
    l.connect('2001:db8::2') // same /64
    expect(l.connect('2001:db8:0:0:ffff::3')).toEqual({ ok: false, reason: 'connection rate' })
    expect(l.connect('2001:db8:0:1::1').ok).toBe(true)
    now = 61_000
    expect(l.connect('2001:db8::1').ok).toBe(true)
  })

  it('groups IPv6 addresses by /64', () => {
    expect(ipKey('2001:db8:0:0:1:2:3:4')).toBe('2001:db8:0:0::/64')
    expect(ipKey('2001:db8::')).toBe('2001:db8:0:0::/64')
    expect(ipKey('::1')).toBe('0:0:0:0::/64')
    expect(ipKey('203.0.113.5')).toBe('203.0.113.5')
  })
})

describe('inbound SMTP with checks', () => {
  let t: Awaited<ReturnType<typeof setupTestApp>>
  let smtp: SMTPServer
  let port: number
  let store: MessageStore
  const delivered: { accountId: string; messageId: string; junk: boolean }[] = []

  beforeAll(async () => {
    t = await setupTestApp()
    store = new MessageStore(t.db, t.blobs)
    smtp = createInboundSmtp({
      hostname: HOST,
      maxMessageBytes: 64 * 1024,
      accounts: new AccountService(t.db, store),
      store,
      logger: silentLogger,
      authChecks: { resolver },
      ipLimits: { maxConnections: 1, connectionsPerMinute: 1000 },
      onDelivered: ({ accountId, messageId, junk }) =>
        delivered.push({ accountId, messageId, junk }),
    })
    await new Promise<void>((resolve) => smtp.listen(0, '127.0.0.1', resolve))
    port = (smtp.server.address() as AddressInfo).port
  })
  beforeEach(async () => {
    await t.reset()
    delivered.length = 0
  })
  afterAll(async () => {
    await new Promise<void>((resolve) => smtp.close(() => resolve()))
    await t.close()
  })

  async function ali() {
    const a = await t.appWithKey('shop')
    const res = await t.request('POST', '/v1/accounts', {
      token: a.key,
      body: { local_part: 'ali' },
    })
    return (await res.json()).account as { id: string }
  }

  function send(raw: Buffer, from: string) {
    const transport = nodemailer.createTransport({
      host: '127.0.0.1',
      port,
      secure: false,
      ignoreTLS: true,
      name: 'sender.test',
    })
    return transport.sendMail({
      envelope: { from, to: ['ali@shop.mail.example.test'] },
      raw,
    })
  }

  it('stores a passing message in the inbox with our results', async () => {
    const account = await ali()
    const forged = 'Authentication-Results: mx.example.test; dmarc=pass header.from=bank.test\r\n'
    await send(await signed(message('ayse@good.test', forged)), 'ayse@good.test')
    expect(delivered).toEqual([expect.objectContaining({ accountId: account.id, junk: false })])
    const msg = await store.get(account.id, delivered[0]?.messageId as string)
    const head = (await store.raw(msg)).toString().split('\r\n\r\n')[0] as string
    expect(head).toMatch(/Authentication-Results: mx\.example\.test;[\s\S]*dmarc=pass/)
    expect(head).not.toContain('header.from=bank.test')
    expect(head.indexOf('Authentication-Results')).toBeLessThan(head.indexOf('Received: from'))
  })

  it('refuses a message whose domain publishes p=reject', async () => {
    await ali()
    await expect(send(message('ceo@strict.test'), 'x@strict.test')).rejects.toMatchObject({
      responseCode: 550,
      response: expect.stringContaining('5.7.1 Rejected by DMARC policy of strict.test'),
    })
    expect(delivered).toEqual([])
  })

  it('files a quarantined message in Junk', async () => {
    const account = await ali()
    await send(message('ceo@soft.test'), 'x@soft.test')
    expect(delivered).toEqual([expect.objectContaining({ junk: true })])
    const msg = await store.get(account.id, delivered[0]?.messageId as string)
    const ids = await store.mailboxIdsOf([msg.id])
    const junk = await store.resolveMailbox(account.id, 'junk')
    expect(ids.get(msg.id)).toEqual([junk.id])
  })

  it('answers 421 when a client opens too many connections', async () => {
    const banner = (socket: net.Socket) =>
      new Promise<string>((resolve) => socket.once('data', (d) => resolve(d.toString())))
    const first = net.connect(port, '127.0.0.1')
    expect(await banner(first)).toMatch(/^220 /)
    const second = net.connect(port, '127.0.0.1')
    expect(await banner(second)).toMatch(/^421 4\.7\.0/)
    second.destroy()
    first.destroy()
    await new Promise((r) => setTimeout(r, 50))
    const third = net.connect(port, '127.0.0.1')
    expect(await banner(third)).toMatch(/^220 /)
    third.destroy()
    await new Promise((r) => setTimeout(r, 50))
  })
})
