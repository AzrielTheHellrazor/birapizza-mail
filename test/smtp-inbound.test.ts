import type { AddressInfo } from 'node:net'
import nodemailer from 'nodemailer'
import type { SMTPServer } from 'smtp-server'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { silentLogger } from '../src/lib/logger.js'
import { AccountService } from '../src/services/accounts.js'
import { MessageStore } from '../src/services/messages.js'
import { createInboundSmtp } from '../src/smtp/inbound.js'
import { setupTestApp } from './helpers.js'

let t: Awaited<ReturnType<typeof setupTestApp>>
let smtp: SMTPServer
let port: number
const delivered: { accountId: string; messageId: string }[] = []

beforeAll(async () => {
  t = await setupTestApp()
  const store = new MessageStore(t.db, t.blobs)
  smtp = createInboundSmtp({
    hostname: 'mx.example.test',
    maxMessageBytes: 32 * 1024,
    maxRecipients: 3,
    accounts: new AccountService(t.db, store),
    store,
    logger: silentLogger,
    onDelivered: ({ accountId, messageId }) => delivered.push({ accountId, messageId }),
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

function send(opts: { from?: string; to: string[]; text?: string; subject?: string }) {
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
    subject: opts.subject ?? 'Selam',
    text: opts.text ?? 'Merhaba!',
  })
}

async function account(slug: string, localPart: string) {
  const a = await t.appWithKey(slug)
  const res = await t.request('POST', '/v1/accounts', {
    token: a.key,
    body: { local_part: localPart },
  })
  const { account } = await res.json()
  const inbox = async () =>
    (
      await (
        await t.request('GET', `/v1/accounts/${account.id}/messages?mailbox=inbox`, {
          token: a.key,
        })
      ).json()
    ).messages as { id: string; subject: string; from: { email: string }[] }[]
  return { ...a, account, inbox }
}

describe('inbound SMTP', () => {
  it('delivers to the inbox with trace headers', async () => {
    const ali = await account('shop', 'ali')
    const info = await send({ to: ['ali@shop.mail.example.test'] })
    expect(info.accepted).toEqual(['ali@shop.mail.example.test'])

    const inbox = await ali.inbox()
    expect(inbox).toHaveLength(1)
    expect(inbox[0]).toMatchObject({ subject: 'Selam', from: [{ email: 'ayse@example.com' }] })
    expect(delivered).toEqual([{ accountId: ali.account.id, messageId: inbox[0]?.id }])

    const raw = await (
      await t.request('GET', `/v1/accounts/${ali.account.id}/messages/${inbox[0]?.id}/raw`, {
        token: ali.key,
      })
    ).text()
    expect(raw.startsWith('Return-Path: <ayse@example.com>\r\n')).toBe(true)
    expect(raw).toContain('Delivered-To: ali@shop.mail.example.test')
    expect(raw).toMatch(
      /Received: from sender\.example\.com .*\r\n\tby mx\.example\.test \(biramail\)/,
    )
  })

  it('delivers to sub-addresses and to several local recipients', async () => {
    const ali = await account('shop', 'ali')
    const veli = await account('blog', 'veli')
    await send({ to: ['Ali+News@shop.mail.example.test', 'veli@blog.mail.example.test'] })
    expect(await ali.inbox()).toHaveLength(1)
    expect(await veli.inbox()).toHaveLength(1)
  })

  it('rejects unknown users and foreign domains', async () => {
    await account('shop', 'ali')
    await expect(send({ to: ['nobody@shop.mail.example.test'] })).rejects.toMatchObject({
      responseCode: 550,
    })
    await expect(send({ to: ['someone@gmail.com'] })).rejects.toMatchObject({ responseCode: 550 })
  })

  it('accepts the valid recipients of a mixed envelope', async () => {
    const ali = await account('shop', 'ali')
    const info = await send({ to: ['ali@shop.mail.example.test', 'ghost@shop.mail.example.test'] })
    expect(info.accepted).toEqual(['ali@shop.mail.example.test'])
    expect(info.rejected).toEqual(['ghost@shop.mail.example.test'])
    expect(await ali.inbox()).toHaveLength(1)
  })

  it('rejects mail for suspended apps', async () => {
    const ali = await account('shop', 'ali')
    await t.admin('PATCH', `/admin/apps/${ali.app.id}`, { status: 'suspended' })
    await expect(send({ to: ['ali@shop.mail.example.test'] })).rejects.toMatchObject({
      responseCode: 550,
    })
  })

  it('rejects oversized messages and too many recipients', async () => {
    const ali = await account('shop', 'ali')
    await expect(
      send({ to: ['ali@shop.mail.example.test'], text: 'x'.repeat(40 * 1024) }),
    ).rejects.toMatchObject({ responseCode: 552 })
    expect(await ali.inbox()).toHaveLength(0)

    for (const lp of ['b', 'c', 'd']) {
      await t.request('POST', '/v1/accounts', { token: ali.key, body: { local_part: lp } })
    }
    const info = await send({
      to: ['ali', 'b', 'c', 'd'].map((lp) => `${lp}@shop.mail.example.test`),
    })
    expect(info.accepted).toHaveLength(3)
    expect(info.rejected).toHaveLength(1)
  })
})
