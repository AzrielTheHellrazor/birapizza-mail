import type { AddressInfo } from 'node:net'
import { eq } from 'drizzle-orm'
import nodemailer from 'nodemailer'
import type { SMTPServer } from 'smtp-server'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { mailboxes, messageMailboxes, messages } from '../src/db/schema.js'
import { silentLogger } from '../src/lib/logger.js'
import { isOwnSender } from '../src/lib/plus.js'
import { AccountService } from '../src/services/accounts.js'
import { MessageStore } from '../src/services/messages.js'
import { createInboundSmtp } from '../src/smtp/inbound.js'
import { setupTestApp } from './helpers.js'

let t: Awaited<ReturnType<typeof setupTestApp>>
let smtp: SMTPServer
let port: number

beforeAll(async () => {
  t = await setupTestApp()
  const store = new MessageStore(t.db, t.blobs)
  smtp = createInboundSmtp({
    hostname: 'mx.example.test',
    maxMessageBytes: 32 * 1024,
    accounts: new AccountService(t.db, store),
    store,
    logger: silentLogger,
  })
  await new Promise<void>((resolve) => smtp.listen(0, '127.0.0.1', resolve))
  port = (smtp.server.address() as AddressInfo).port
})
beforeEach(() => t.reset())
afterAll(async () => {
  await new Promise<void>((resolve) => smtp.close(() => resolve()))
  await t.close()
})

const send = (to: string) =>
  nodemailer
    .createTransport({ host: '127.0.0.1', port, secure: false, ignoreTLS: true })
    .sendMail({ from: 'ayse@example.com', to, subject: `to ${to}`, text: 'Merhaba' })

async function setup() {
  const a = await t.appWithKey('shop')
  const res = await t.request('POST', '/v1/accounts', { token: a.key, body: { local_part: 'ali' } })
  const { account } = await res.json()
  return { ...a, account }
}

/** The account's messages with their keywords and mailbox names. */
async function inbox(accountId: string) {
  return t.db
    .select({ subject: messages.subject, keywords: messages.keywords, box: mailboxes.name })
    .from(messages)
    .innerJoin(messageMailboxes, eq(messageMailboxes.messageId, messages.id))
    .innerJoin(mailboxes, eq(mailboxes.id, messageMailboxes.mailboxId))
    .where(eq(messages.accountId, accountId))
}

describe('plus addressing', () => {
  it('delivers sub-addresses, tags them and files them into a matching folder', async () => {
    const s = await setup()
    await send('ali+News@shop.mail.example.test')
    await t.db.insert(mailboxes).values({ accountId: s.account.id, name: 'Faturalar' })
    await send('ali+faturalar@shop.mail.example.test')
    const got = await inbox(s.account.id)
    expect(got).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ box: 'Inbox', keywords: ['$plus:news'] }),
        expect.objectContaining({ box: 'Faturalar', keywords: ['$plus:faturalar'] }),
      ]),
    )
  })

  it('can be turned off per account', async () => {
    const s = await setup()
    const res = await t.request('PATCH', `/v1/accounts/${s.account.id}`, {
      token: s.key,
      body: { plus_addressing: false },
    })
    expect((await res.json()).account.plus_addressing).toBe(false)
    await expect(send('ali+x@shop.mail.example.test')).rejects.toThrow(/550/)
    await send('ali@shop.mail.example.test')
  })

  it('lets accounts send as their sub-addresses', () => {
    const acct = { address: 'ali@x.test', plusAddressing: true }
    expect(isOwnSender(acct, 'Ali+Shop@x.test')).toBe(true)
    expect(isOwnSender(acct, 'ali+@x.test')).toBe(false)
    expect(isOwnSender(acct, 'alim+a@x.test')).toBe(false)
    expect(isOwnSender({ ...acct, plusAddressing: false }, 'ali+a@x.test')).toBe(false)
  })
})

describe('catch-all', () => {
  it('is opt-in and delivers unknown addresses to the chosen account', async () => {
    const s = await setup()
    const body = { domain: 'shop.mail.example.test', account_id: s.account.id }
    const off = await t.request('PUT', '/v1/catch-all', { token: s.key, body })
    expect(off.status).toBe(403)
    await expect(send('nobody@shop.mail.example.test')).rejects.toThrow(/550/)

    await t.admin('PATCH', `/admin/apps/${s.app.id}`, { features: { catch_all: true } })
    const on = await t.request('PUT', '/v1/catch-all', { token: s.key, body })
    expect(on.status).toBe(200)
    expect((await on.json()).catch_all).toMatchObject(body)

    await send('nobody@shop.mail.example.test')
    const got = await inbox(s.account.id)
    expect(got).toEqual([expect.objectContaining({ box: 'Inbox', keywords: ['$catchall'] })])

    const list = await (await t.request('GET', '/v1/catch-all', { token: s.key })).json()
    expect(list.catch_all).toHaveLength(1)
    const del = await t.request('DELETE', '/v1/catch-all/shop.mail.example.test', {
      token: s.key,
    })
    expect(del.status).toBe(204)
    await expect(send('nobody2@shop.mail.example.test')).rejects.toThrow(/550/)
  })

  it('only takes the app own domains and accounts', async () => {
    const s = await setup()
    const other = await t.appWithKey('other')
    await t.admin('PATCH', `/admin/apps/${s.app.id}`, { features: { catch_all: true } })
    const foreign = await t.request('PUT', '/v1/catch-all', {
      token: s.key,
      body: { domain: 'other.mail.example.test', account_id: s.account.id },
    })
    expect(foreign.status).toBe(422)
    const base = await t.request('PUT', '/v1/catch-all', {
      token: s.key,
      body: { domain: 'mail.example.test', account_id: s.account.id },
    })
    expect(base.status).toBe(422)
    const otherAcct = await (
      await t.request('POST', '/v1/accounts', { token: other.key, body: { local_part: 'veli' } })
    ).json()
    const wrongAccount = await t.request('PUT', '/v1/catch-all', {
      token: s.key,
      body: { domain: 'shop.mail.example.test', account_id: otherAcct.account.id },
    })
    expect(wrongAccount.status).toBe(404)
  })
})
