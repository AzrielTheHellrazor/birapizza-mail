import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import nodemailer from 'nodemailer'
import type { SMTPServer } from 'smtp-server'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { silentLogger } from '../src/lib/logger.js'
import { AccountService } from '../src/services/accounts.js'
import { MessageStore } from '../src/services/messages.js'
import { createInboundSmtp } from '../src/smtp/inbound.js'
import { parseRspamdReply, RspamdClient, spamHeaders, spamVerdict } from '../src/smtp/spam.js'
import { setupTestApp } from './helpers.js'

const reply = (action: string, score = 0) => ({
  is_skipped: false,
  score,
  required_score: 15,
  action,
  symbols: {
    R_SPF_ALLOW: { name: 'R_SPF_ALLOW', score: -0.2 },
    BAYES_SPAM: { name: 'BAYES_SPAM', score: 5.1, options: ['99%'] },
    ARC_NA: { name: 'ARC_NA', score: 0 },
  },
})

describe('Rspamd reply handling', () => {
  it('parses actions and sorts symbols by score', () => {
    const r = parseRspamdReply(reply('add header', 7.5))
    expect(r).toMatchObject({ action: 'add header', score: 7.5, requiredScore: 15 })
    expect(r.symbols.map((s) => s.name)).toEqual(['BAYES_SPAM', 'ARC_NA', 'R_SPF_ALLOW'])
    expect(() => parseRspamdReply({ action: 'discard' })).toThrow(/unknown rspamd action/)
  })

  it('maps actions to SMTP verdicts', () => {
    const v = (a: string) => spamVerdict(parseRspamdReply(reply(a)))
    expect(v('no action')).toEqual({ action: 'accept' })
    expect(v('add header')).toEqual({ action: 'junk' })
    expect(v('rewrite subject')).toEqual({ action: 'junk' })
    expect(v('greylist')).toMatchObject({ action: 'defer' })
    expect(v('soft reject')).toMatchObject({ action: 'defer' })
    expect(v('reject')).toMatchObject({
      action: 'reject',
      message: '5.7.1 Message rejected as spam',
    })
  })

  it('writes score headers without zero-score symbols', () => {
    const h = spamHeaders(parseRspamdReply(reply('add header', 7.5)), true)
    expect(h).toBe(
      'X-Spam: Yes\r\nX-Spam-Score: 7.50 / 15.00\r\nX-Rspamd-Action: add header\r\n' +
        'X-Rspamd-Symbols:\r\n\tBAYES_SPAM(5.10),\r\n\tR_SPF_ALLOW(-0.20)\r\n',
    )
  })
})

describe('inbound SMTP with Rspamd', () => {
  let t: Awaited<ReturnType<typeof setupTestApp>>
  let smtp: SMTPServer
  let rspamd: Server
  let port: number
  let store: MessageStore
  let answer: { status: number; body: unknown } = { status: 200, body: reply('no action') }
  let lastRequest: { url?: string; headers: IncomingHttpHeaders; body: string } | null = null
  const delivered: { accountId: string; messageId: string; junk: boolean }[] = []

  beforeAll(async () => {
    t = await setupTestApp()
    store = new MessageStore(t.db, t.blobs)
    rspamd = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        lastRequest = { url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() }
        res.writeHead(answer.status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(answer.body))
      })
    })
    await new Promise<void>((resolve) => rspamd.listen(0, '127.0.0.1', resolve))
    const rspamdPort = (rspamd.address() as AddressInfo).port
    smtp = createInboundSmtp({
      hostname: 'mx.example.test',
      maxMessageBytes: 64 * 1024,
      accounts: new AccountService(t.db, store),
      store,
      logger: silentLogger,
      spam: new RspamdClient(`http://127.0.0.1:${rspamdPort}/`, 2000),
      onDelivered: ({ accountId, messageId, junk }) =>
        delivered.push({ accountId, messageId, junk }),
    })
    await new Promise<void>((resolve) => smtp.listen(0, '127.0.0.1', resolve))
    port = (smtp.server.address() as AddressInfo).port
  })
  beforeEach(async () => {
    await t.reset()
    delivered.length = 0
    lastRequest = null
    answer = { status: 200, body: reply('no action') }
  })
  afterAll(async () => {
    await new Promise<void>((resolve) => smtp.close(() => resolve()))
    await new Promise<void>((resolve) => rspamd.close(() => resolve()))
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

  function send(headers = '') {
    return nodemailer
      .createTransport({
        host: '127.0.0.1',
        port,
        secure: false,
        ignoreTLS: true,
        name: 'helo.test',
      })
      .sendMail({
        envelope: { from: 'ayse@example.com', to: ['ali@shop.mail.example.test'] },
        raw: `From: <ayse@example.com>\r\nTo: <ali@shop.mail.example.test>\r\nSubject: Selam\r\n${headers}\r\nMerhaba!\r\n`,
      })
  }

  async function stored(accountId: string) {
    const id = delivered[0]?.messageId as string
    const msg = await store.get(accountId, id)
    const head = (await store.raw(msg)).toString().split('\r\n\r\n')[0] as string
    const mailboxes = (await store.mailboxIdsOf([id])).get(id)
    return { head, mailboxes }
  }

  it('sends the envelope to Rspamd and stores clean mail in the inbox', async () => {
    const account = await ali()
    await send('X-Spam: No\r\nX-Rspamd-Action: no action\r\nX-Spam-Score: -100\r\n')
    expect(lastRequest).toMatchObject({
      url: '/checkv2',
      headers: {
        ip: '127.0.0.1',
        helo: 'helo.test',
        from: 'ayse@example.com',
        rcpt: 'ali@shop.mail.example.test',
        'mta-name': 'mx.example.test',
      },
    })
    // Rspamd sees the message without the sender's own scanner headers.
    expect(lastRequest?.body).not.toContain('X-Spam-Score: -100')
    const { head, mailboxes } = await stored(account.id)
    const inbox = await store.resolveMailbox(account.id, 'inbox')
    expect(mailboxes).toEqual([inbox.id])
    expect(head).toContain('X-Spam: No\r\nX-Spam-Score: 0.00 / 15.00')
    expect(head).not.toContain('-100')
    expect(head.match(/^X-Spam:/gm)).toHaveLength(1)
  })

  it('files "add header" mail in Junk', async () => {
    const account = await ali()
    answer = { status: 200, body: reply('add header', 8) }
    await send()
    expect(delivered[0]?.junk).toBe(true)
    const { head, mailboxes } = await stored(account.id)
    const junk = await store.resolveMailbox(account.id, 'junk')
    expect(mailboxes).toEqual([junk.id])
    expect(head).toContain('X-Spam: Yes')
  })

  it('refuses mail Rspamd rejects and defers greylisted mail', async () => {
    await ali()
    answer = { status: 200, body: reply('reject', 20) }
    await expect(send()).rejects.toMatchObject({ responseCode: 550 })
    answer = { status: 200, body: reply('greylist', 4) }
    await expect(send()).rejects.toMatchObject({ responseCode: 451 })
    expect(delivered).toEqual([])
  })

  it('accepts unscanned mail when Rspamd fails', async () => {
    const account = await ali()
    answer = { status: 500, body: { error: 'boom' } }
    await send()
    const { head } = await stored(account.id)
    expect(delivered[0]?.junk).toBe(false)
    expect(head).not.toContain('X-Spam')
  })
})
