import type { AddressInfo } from 'node:net'
import nodemailer from 'nodemailer'
import type { SMTPServer } from 'smtp-server'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { outboundMessages, outboundRecipients } from '../src/db/schema.js'
import { Forwarder } from '../src/forwarding/forwarder.js'
import { Srs } from '../src/forwarding/srs.js'
import { silentLogger } from '../src/lib/logger.js'
import { OutboundQueue } from '../src/outbound/queue.js'
import { AccountService } from '../src/services/accounts.js'
import { MessageStore } from '../src/services/messages.js'
import { createInboundSmtp } from '../src/smtp/inbound.js'
import type { SpamChecker } from '../src/smtp/spam.js'
import { setupTestApp } from './helpers.js'

const srs = new Srs('test-secret-0123456789')

describe('SRS', () => {
  it('round-trips and rejects forged or expired addresses', () => {
    const now = new Date('2026-12-15T12:00:00Z')
    const addr = srs.forward('Ayse@Example.com', 'shop.mail.example.test', now)
    expect(addr).toMatch(/^SRS0=[\w-]{4}=[A-Z2-7]{2}=example\.com=Ayse@shop\.mail\.example\.test$/)
    const local = addr.slice(0, addr.lastIndexOf('@'))
    expect(srs.reverse(local, now)).toEqual({ sender: 'Ayse@example.com' })
    // Receivers may lowercase the whole address.
    expect(srs.reverse(local.toLowerCase(), now)?.sender).toBe('ayse@example.com')
    expect(new Srs('another-secret-012345').reverse(local, now)).toBeNull()
    expect(srs.reverse(local.replace('example.com', 'evil.com'), now)).toBeNull()
    expect(srs.reverse(local, new Date(now.getTime() + 30 * 86_400_000))).toBeNull()
    expect(Srs.isSrs(local)).toBe(true)
    expect(Srs.isSrs('ali')).toBe(false)
  })
})

let t: Awaited<ReturnType<typeof setupTestApp>>
let smtp: SMTPServer
let port: number
let spamAction: 'no action' | 'add header' = 'no action'

beforeAll(async () => {
  t = await setupTestApp()
  const store = new MessageStore(t.db, t.blobs)
  const spam: SpamChecker = {
    check: async () => ({ action: spamAction, score: 0, requiredScore: 15, symbols: [] }),
  }
  smtp = createInboundSmtp({
    hostname: 'mx.example.test',
    maxMessageBytes: 32 * 1024,
    accounts: new AccountService(t.db, store),
    store,
    logger: silentLogger,
    spam,
    forwarding: {
      forwarder: new Forwarder(new OutboundQueue(t.db, t.blobs), srs, silentLogger),
      srs,
    },
  })
  await new Promise<void>((resolve) => smtp.listen(0, '127.0.0.1', resolve))
  port = (smtp.server.address() as AddressInfo).port
})
beforeEach(async () => {
  await t.reset()
  spamAction = 'no action'
})
afterAll(async () => {
  await new Promise<void>((resolve) => smtp.close(() => resolve()))
  await t.close()
})

function send(opts: { from?: string; to: string[]; headers?: Record<string, string> }) {
  const transport = nodemailer.createTransport({
    host: '127.0.0.1',
    port,
    secure: false,
    ignoreTLS: true,
    name: 'sender.example.com',
  })
  return transport.sendMail({
    envelope: { from: opts.from ?? 'ayse@example.com', to: opts.to },
    from: '"Ayşe" <ayse@example.com>',
    to: opts.to.join(', '),
    subject: 'Selam',
    text: 'Merhaba!',
    headers: opts.headers,
  })
}

async function account(forwarding?: { to: string[]; keep_copy?: boolean } | null) {
  const a = await t.appWithKey('shop')
  const res = await t.request('POST', '/v1/accounts', {
    token: a.key,
    body: { local_part: 'ali' },
  })
  let { account } = await res.json()
  if (forwarding !== undefined) {
    const patched = await t.request('PATCH', `/v1/accounts/${account.id}`, {
      token: a.key,
      body: { forwarding },
    })
    expect(patched.status).toBe(200)
    account = (await patched.json()).account
  }
  const inbox = async () =>
    (
      await (
        await t.request('GET', `/v1/accounts/${account.id}/messages?mailbox=inbox`, {
          token: a.key,
        })
      ).json()
    ).messages as unknown[]
  return { ...a, account, inbox }
}

async function forwarded() {
  const messages = await t.db.select().from(outboundMessages)
  const recipients = await t.db.select().from(outboundRecipients)
  return { messages, recipients }
}

describe('forwarding API', () => {
  it('sets, shows and clears forwarding', async () => {
    const ali = await account({ to: ['Ali@Gmail.com', 'ali@gmail.com', 'x@y.org'] })
    expect(ali.account.forwarding).toEqual({ to: ['ali@gmail.com', 'x@y.org'], keep_copy: true })

    const off = await t.request('PATCH', `/v1/accounts/${ali.account.id}`, {
      token: ali.key,
      body: { forwarding: null },
    })
    expect((await off.json()).account.forwarding).toEqual({ to: [], keep_copy: true })
  })

  it('rejects forwarding to itself, bad addresses and too many targets', async () => {
    const ali = await account()
    const patch = (forwarding: unknown) =>
      t.request('PATCH', `/v1/accounts/${ali.account.id}`, { token: ali.key, body: { forwarding } })
    expect((await patch({ to: ['ALI@shop.mail.example.test'] })).status).toBe(422)
    expect((await patch({ to: ['not-an-address'] })).status).toBe(400)
    expect(
      (await patch({ to: ['a@x.org', 'b@x.org', 'c@x.org', 'd@x.org', 'e@x.org', 'f@x.org'] }))
        .status,
    ).toBe(400)
  })
})

describe('forwarding on receipt', () => {
  it('keeps a copy and queues the message with an SRS sender', async () => {
    const ali = await account({ to: ['ali@gmail.com'] })
    await send({ to: ['ali@shop.mail.example.test'] })
    expect(await ali.inbox()).toHaveLength(1)

    const { messages, recipients } = await forwarded()
    expect(messages).toHaveLength(1)
    const m = messages[0]
    expect(m?.accountId).toBe(ali.account.id)
    expect(m?.mailFrom).toMatch(/^srs0=[^@]+=example\.com=ayse@shop\.mail\.example\.test$/)
    expect(srs.reverse(m?.mailFrom.split('@')[0] ?? '')).toEqual({ sender: 'ayse@example.com' })
    expect(recipients.map((r) => r.address)).toEqual(['ali@gmail.com'])

    const raw = (await t.blobs.get(m?.blobId ?? ''))?.toString() ?? ''
    expect(raw).not.toMatch(/^Return-Path:/m)
    expect(raw).toContain('Delivered-To: ali@shop.mail.example.test')
    expect(raw).toContain('From: =?UTF-8?Q?Ay=C5=9Fe?= <ayse@example.com>')
  })

  it('does not keep a copy when keep_copy is false', async () => {
    const ali = await account({ to: ['ali@gmail.com'], keep_copy: false })
    await send({ to: ['ali@shop.mail.example.test'] })
    expect(await ali.inbox()).toHaveLength(0)
    expect((await forwarded()).messages).toHaveLength(1)
  })

  it('keeps the message when forwarding is not possible', async () => {
    const ali = await account({ to: ['ali@gmail.com'], keep_copy: false })
    await t.admin('PATCH', `/admin/apps/${ali.app.id}`, { daily_send_limit: 0 })
    await send({ to: ['ali@shop.mail.example.test'] })
    expect(await ali.inbox()).toHaveLength(1)
    expect((await forwarded()).messages).toHaveLength(0)
  })

  it('does not forward junk, bounces or looping mail', async () => {
    const ali = await account({ to: ['ali@gmail.com'] })
    spamAction = 'add header'
    await send({ to: ['ali@shop.mail.example.test'] })
    spamAction = 'no action'
    await send({ from: '', to: ['ali@shop.mail.example.test'] })
    await send({
      to: ['ali@shop.mail.example.test'],
      headers: { 'Delivered-To': 'ali@shop.mail.example.test' },
    })
    expect((await forwarded()).messages).toHaveLength(0)
    expect(await ali.inbox()).toHaveLength(2)
  })

  it('accepts and drops bounces to valid SRS addresses only', async () => {
    await account({ to: ['ali@gmail.com'] })
    const good = srs.forward('ayse@example.com', 'shop.mail.example.test')
    const info = await send({ from: '', to: [good] })
    expect(info.accepted).toEqual([good])

    const forged = good.replace(/^SRS0=[^=]{4}/, 'SRS0=abcd')
    await expect(send({ from: '', to: [forged] })).rejects.toMatchObject({ responseCode: 550 })
  })
})
