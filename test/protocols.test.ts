import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'
import nodemailer from 'nodemailer'
import type { SMTPServer } from 'smtp-server'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Logger } from '../src/lib/logger.js'
import { MtaStsResolver } from '../src/outbound/mta-sts.js'
import { outlookAutodiscover, thunderbirdConfig } from '../src/protocols/client-config.js'
import {
  mxMatches,
  parsePolicy,
  parseStsRecord,
  policyId,
  policyText,
} from '../src/protocols/mta-sts.js'
import { AccountService } from '../src/services/accounts.js'
import { MessageStore } from '../src/services/messages.js'
import { createInboundSmtp } from '../src/smtp/inbound.js'
import { setupTestApp } from './helpers.js'

const logs: { level: string; msg: string; fields?: Record<string, unknown> }[] = []
const logger: Logger = {
  debug() {},
  info: (msg, fields) => logs.push({ level: 'info', msg, fields }),
  warn: (msg, fields) => logs.push({ level: 'warn', msg, fields }),
  error: (msg, fields) => logs.push({ level: 'error', msg, fields }),
}

let t: Awaited<ReturnType<typeof setupTestApp>>
beforeAll(async () => {
  t = await setupTestApp({ logger })
})
beforeEach(async () => {
  await t.reset()
  logs.length = 0
})
afterAll(() => t.close())

const report = (failures = 0) => ({
  'organization-name': 'Example Inc.',
  'date-range': {
    'start-datetime': '2026-12-17T00:00:00Z',
    'end-datetime': '2026-12-17T23:59:59Z',
  },
  'contact-info': 'tls@example.com',
  'report-id': 'r-1',
  policies: [
    {
      policy: { 'policy-type': 'sts', 'policy-domain': 'mail.example.test' },
      summary: {
        'total-successful-session-count': 10,
        'total-failure-session-count': failures,
      },
      'failure-details': failures
        ? [
            {
              'result-type': 'certificate-expired',
              'receiving-mx-hostname': 'mx.example.test',
              'failed-session-count': failures,
            },
          ]
        : [],
    },
  ],
})

describe('mail client autoconfiguration', () => {
  it('serves Thunderbird autoconfig for served domains only', async () => {
    await t.appWithKey('shop')
    const res = await t.request(
      'GET',
      '/mail/config-v1.1.xml?emailaddress=ali%40shop.mail.example.test',
    )
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('application/xml')
    const xml = await res.text()
    expect(xml).toContain('<domain>shop.mail.example.test</domain>')
    expect(xml).toContain('<hostname>mx.example.test</hostname>')
    expect(xml).toContain('<port>993</port>')
    expect(xml).toContain('<port>465</port>')
    expect(xml).toContain('<username>%EMAILADDRESS%</username>')
    expect(xml).not.toContain('type="pop3"')

    // By host name: autoconfig.<domain>, no query.
    const byHost = await t.request('GET', '/mail/config-v1.1.xml', {
      headers: { host: 'autoconfig.shop.mail.example.test' },
    })
    expect(byHost.status).toBe(200)
    const wellKnown = await t.request(
      'GET',
      '/.well-known/autoconfig/mail/config-v1.1.xml?emailaddress=x@shop.mail.example.test',
    )
    expect(wellKnown.status).toBe(200)

    const unknown = await t.request('GET', '/mail/config-v1.1.xml?emailaddress=a@gmail.com')
    expect(unknown.status).toBe(404)
  })

  it('answers Outlook autodiscover', async () => {
    await t.appWithKey('shop')
    const body = `<?xml version="1.0" encoding="utf-8"?>
<Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/outlook/requestschema/2006">
  <Request><EMailAddress>Ali@Shop.Mail.Example.Test</EMailAddress>
  <AcceptableResponseSchema>http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a</AcceptableResponseSchema></Request>
</Autodiscover>`
    for (const path of ['/autodiscover/autodiscover.xml', '/Autodiscover/Autodiscover.xml']) {
      const res = await t.request('POST', path, { raw: body, contentType: 'text/xml' })
      expect(res.status).toBe(200)
      const xml = await res.text()
      expect(xml).toContain('<Type>IMAP</Type>')
      expect(xml).toContain('<Type>SMTP</Type>')
      expect(xml).toContain('<LoginName>ali@shop.mail.example.test</LoginName>')
      expect(xml).toContain('<Port>465</Port>')
    }
    const other = await t.request('POST', '/autodiscover/autodiscover.xml', {
      raw: body.replace('Shop.Mail.Example.Test', 'outlook.com'),
      contentType: 'text/xml',
    })
    expect(other.status).toBe(404)
  })

  it('makes an Apple configuration profile', async () => {
    await t.appWithKey('shop')
    const res = await t.request(
      'GET',
      '/mobileconfig?email=ali@shop.mail.example.test&name=Ali%20Veli',
    )
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('application/x-apple-aspen-config')
    expect(res.headers.get('content-disposition')).toContain(
      'ali@shop.mail.example.test.mobileconfig',
    )
    const plist = await res.text()
    expect(plist).toContain('<string>com.apple.mail.managed</string>')
    expect(plist).toContain('<string>Ali Veli</string>')
    expect(plist).toContain('<string>mx.example.test</string>')
    // Stable identifiers: the same profile twice replaces, not duplicates.
    const again = await (
      await t.request('GET', '/mobileconfig?email=ali@shop.mail.example.test&name=Ali%20Veli')
    ).text()
    expect(again).toBe(plist)
    expect((await t.request('GET', '/mobileconfig?email=a@gmail.com')).status).toBe(404)
  })
})

describe('MTA-STS and TLS reports', () => {
  it('serves the policy on mta-sts.<domain> only', async () => {
    await t.appWithKey('bira') // owns the base domain
    const res = await t.request('GET', '/.well-known/mta-sts.txt', {
      headers: { host: 'mta-sts.mail.example.test' },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/plain')
    expect(await res.text()).toBe(
      'version: STSv1\r\nmode: testing\r\nmx: mx.example.test\r\nmax_age: 604800\r\n',
    )
    const api = await t.request('GET', '/.well-known/mta-sts.txt', {
      headers: { host: 'api.mail.example.test' },
    })
    expect(api.status).toBe(404)
    const foreign = await t.request('GET', '/.well-known/mta-sts.txt', {
      headers: { host: 'mta-sts.example.org' },
    })
    expect(foreign.status).toBe(404)
  })

  it('accepts gzip TLS reports over HTTPS and logs failures', async () => {
    const res = await t.request('POST', '/tlsrpt', {
      raw: gzipSync(JSON.stringify(report(2))),
      contentType: 'application/tlsrpt+gzip',
    })
    expect(res.status).toBe(200)
    const entry = logs.find((l) => l.msg === 'tls report with failures')
    expect(entry?.level).toBe('warn')
    expect(entry?.fields).toMatchObject({ organization: 'Example Inc.', failure: 2, success: 10 })

    const bad = await t.request('POST', '/tlsrpt', { raw: 'nope', contentType: 'application/json' })
    expect(bad.status).toBe(400)
  })

  it('reads TLS reports mailed to the report address instead of storing them', async () => {
    const store = new MessageStore(t.db, t.blobs)
    const smtp: SMTPServer = createInboundSmtp({
      hostname: 'mx.example.test',
      maxMessageBytes: 64 * 1024,
      accounts: new AccountService(t.db, store),
      store,
      logger,
      tlsReportAddress: 'tls-reports@mail.example.test',
    })
    await new Promise<void>((resolve) => smtp.listen(0, '127.0.0.1', resolve))
    try {
      const port = (smtp.server.address() as AddressInfo).port
      await nodemailer
        .createTransport({ host: '127.0.0.1', port, secure: false, ignoreTLS: true })
        .sendMail({
          from: 'noreply-smtp-tls-reporting@example.com',
          to: 'TLS-Reports@mail.example.test',
          subject: 'Report Domain: mail.example.test',
          text: 'This is an aggregate TLS report.',
          attachments: [
            {
              filename: 'example.com!mail.example.test!1!2!r-1.json.gz',
              content: gzipSync(JSON.stringify(report())),
              contentType: 'application/tlsrpt+gzip',
            },
          ],
        })
      expect(logs.find((l) => l.msg === 'tls report')?.fields).toMatchObject({
        via: 'mail',
        organization: 'Example Inc.',
        success: 10,
        failure: 0,
      })
      expect(logs.some((l) => l.msg === 'smtp delivered')).toBe(false)
    } finally {
      await new Promise<void>((resolve) => smtp.close(() => resolve()))
    }
  })
})

describe('client config documents', () => {
  it('lists POP3 only when it is on', () => {
    expect(thunderbirdConfig('x.test', { host: 'mail.x.test' })).not.toContain('pop3')
    const xml = thunderbirdConfig('x.test', { host: 'mail.x.test', pop3: true })
    expect(xml).toContain('<incomingServer type="pop3">')
    expect(xml).toContain('<port>995</port>')
    expect(outlookAutodiscover('a@x.test', { host: 'mail.x.test', pop3: true })).toContain(
      '<Type>POP3</Type>',
    )
  })
})

describe('MTA-STS parsing', () => {
  it('round-trips and validates policies', () => {
    const p = { mode: 'enforce' as const, mx: ['mx.example.test', '*.example.org'], maxAge: 86400 }
    expect(parsePolicy(policyText(p))).toEqual(p)
    expect(policyId(p)).toMatch(/^[a-f0-9]{20}$/)
    expect(parsePolicy('version: STSv1\nmode: enforce\nmax_age: 10\n')).toBeNull()
    expect(parsePolicy('version: STSv2\nmode: none\nmax_age: 10\n')).toBeNull()
    expect(parseStsRecord('v=STSv1; id=20261218T1')).toBe('20261218T1')
    expect(parseStsRecord('v=spf1 -all')).toBeNull()
  })

  it('matches MX hosts like RFC 8461', () => {
    expect(mxMatches('mx1.example.org.', ['*.example.org'])).toBe(true)
    expect(mxMatches('a.b.example.org', ['*.example.org'])).toBe(false)
    expect(mxMatches('example.org', ['*.example.org'])).toBe(false)
    expect(mxMatches('MX.example.test', ['mx.example.test'])).toBe(true)
  })

  it('caches policies by TXT id and keeps them when DNS goes away', async () => {
    let now = 0
    let txt: string[][] | null = [['v=STSv1; id=a1']]
    let fetches = 0
    let body = 'version: STSv1\nmode: enforce\nmx: mx.example.org\nmax_age: 3600\n'
    const r = new MtaStsResolver({
      resolveTxt: async () => {
        if (!txt) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
        return txt
      },
      fetchPolicy: async () => {
        fetches++
        return body
      },
      now: () => now,
    })
    expect((await r.policyFor('example.org'))?.mode).toBe('enforce')
    await r.policyFor('example.org')
    expect(fetches).toBe(1)
    txt = null // DNS blocked: the cached policy still applies
    expect((await r.policyFor('example.org'))?.mode).toBe('enforce')
    txt = [['v=STSv1; id=b2']]
    body = body.replace('enforce', 'testing')
    expect((await r.policyFor('example.org'))?.mode).toBe('testing')
    expect(fetches).toBe(2)
    now = 3601_000 // expired, and no record any more
    txt = null
    expect(await r.policyFor('example.org')).toBeNull()
  })
})
