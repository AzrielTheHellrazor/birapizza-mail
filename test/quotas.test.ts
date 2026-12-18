import type { AddressInfo } from 'node:net'
import { eq } from 'drizzle-orm'
import nodemailer from 'nodemailer'
import type { SMTPServer } from 'smtp-server'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { apps, mailAccounts, messages } from '../src/db/schema.js'
import { silentLogger } from '../src/lib/logger.js'
import { AccountService } from '../src/services/accounts.js'
import { MessageStore } from '../src/services/messages.js'
import { DEFAULT_QUOTA_BYTES, QuotaService } from '../src/services/quota.js'
import { createInboundSmtp } from '../src/smtp/inbound.js'
import { setupTestApp } from './helpers.js'
import { jmapAccount, USING } from './jmap-helpers.js'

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
    quota: new QuotaService(t.db),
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

const send = (to: string, text = 'Merhaba') =>
  nodemailer
    .createTransport({ host: '127.0.0.1', port, secure: false, ignoreTLS: true })
    .sendMail({ from: 'ayse@example.com', to, subject: 'Selam', text })

const raw = (subject: string, body = 'Merhaba') =>
  `From: Veli <veli@example.com>\r\nTo: ali@shop.mail.example.test\r\nSubject: ${subject}\r\n\r\n${body}\r\n`

/** Shrinks the account's limit below the 1 MiB the API allows, to test with small mails. */
const setQuota = (accountId: string, bytes: number) =>
  t.db.update(mailAccounts).set({ quotaBytes: bytes }).where(eq(mailAccounts.id, accountId))

const getAccount = async (key: string, id: string) =>
  (await (await t.request('GET', `/v1/accounts/${id}`, { token: key })).json()).account

describe('quotas', () => {
  it('reports usage kept by the trigger and the effective limit', async () => {
    const s = await jmapAccount(t)
    expect((await getAccount(s.key, s.account.id)).quota).toEqual({
      limit_bytes: DEFAULT_QUOTA_BYTES,
      quota_bytes: null,
      used_bytes: 0,
      message_count: 0,
    })
    const m = await s.deliver(raw('bir'))
    await s.deliver(raw('iki'))
    const q = (await getAccount(s.key, s.account.id)).quota
    expect(q.message_count).toBe(2)
    expect(q.used_bytes).toBeGreaterThan(0)
    await t.db.delete(messages).where(eq(messages.id, m.id))
    const after = (await getAccount(s.key, s.account.id)).quota
    expect(after.message_count).toBe(1)
    expect(after.used_bytes).toBeLessThan(q.used_bytes)
  })

  it('lets the admin set app defaults and per-account limits', async () => {
    const s = await jmapAccount(t)
    const res = await t.admin('PATCH', `/admin/apps/${s.app.id}`, {
      default_quota_bytes: 2 * 1024 ** 3,
      max_storage_bytes: 10 * 1024 ** 3,
    })
    expect((await res.json()).app).toMatchObject({
      default_quota_bytes: 2 * 1024 ** 3,
      max_storage_bytes: 10 * 1024 ** 3,
    })
    expect((await getAccount(s.key, s.account.id)).quota.limit_bytes).toBe(2 * 1024 ** 3)

    const put = await t.admin('PUT', `/admin/apps/${s.app.id}/accounts/${s.account.id}/quota`, {
      quota_bytes: 5 * 1024 ** 3,
    })
    expect(put.status).toBe(200)
    expect((await put.json()).account.quota).toMatchObject({
      limit_bytes: 5 * 1024 ** 3,
      quota_bytes: 5 * 1024 ** 3,
    })
    // Another app's account is not reachable through this app.
    const other = await jmapAccount(t, 'other', 'veli')
    const cross = await t.admin(
      'PUT',
      `/admin/apps/${s.app.id}/accounts/${other.account.id}/quota`,
      {
        quota_bytes: 5 * 1024 ** 3,
      },
    )
    expect(cross.status).toBe(404)
    // Apps cannot raise their own quota.
    const self = await t.request('PATCH', `/v1/accounts/${s.account.id}`, {
      token: s.key,
      body: { quota_bytes: 5 * 1024 ** 3 },
    })
    expect(self.status).toBe(400)
  })

  it('refuses inbound mail with 452 4.2.2 when the mailbox is full', async () => {
    const s = await jmapAccount(t)
    await s.deliver(raw('dolduran', 'x'.repeat(2000)))
    await setQuota(s.account.id, 1000)
    await expect(send(s.account.address)).rejects.toMatchObject({ responseCode: 452 })
    await expect(send(s.account.address)).rejects.toThrow(/4\.2\.2/)
  })

  it('refuses inbound mail when the app storage is full', async () => {
    const s = await jmapAccount(t)
    await s.deliver(raw('dolduran', 'x'.repeat(2000)))
    await t.db.update(apps).set({ maxStorageBytes: 1000 }).where(eq(apps.id, s.app.id))
    await expect(send(s.account.address)).rejects.toMatchObject({ responseCode: 452 })
  })

  it('warns once at 90% with a notice in the inbox', async () => {
    const s = await jmapAccount(t)
    await setQuota(s.account.id, 3000)
    await send(s.account.address, 'y'.repeat(2500))
    await send(s.account.address, 'kısa').catch(() => {})
    const rows = await t.db
      .select({ subject: messages.subject })
      .from(messages)
      .where(eq(messages.accountId, s.account.id))
    expect(rows.filter((r) => /dolu/.test(r.subject ?? ''))).toHaveLength(1)
    const [acct] = await t.db.select().from(mailAccounts).where(eq(mailAccounts.id, s.account.id))
    expect(acct?.quotaWarnedAt).not.toBeNull()
  })

  it('returns 507 on REST import into a full mailbox', async () => {
    const s = await jmapAccount(t)
    await setQuota(s.account.id, 200)
    const r = await t.request('POST', `/v1/accounts/${s.account.id}/messages`, {
      token: s.key,
      raw: raw('büyük', 'z'.repeat(500)),
    })
    expect(r.status).toBe(507)
    expect((await r.json()).error.code).toBe('over_quota')
  })

  it('serves JMAP Quota and overQuota on Email/import', async () => {
    const s = await jmapAccount(t)
    await s.deliver(raw('bir'))
    const session = await (
      await t.request('GET', '/jmap/session', { headers: { authorization: s.auth } })
    ).json()
    expect(session.capabilities['urn:ietf:params:jmap:quota']).toEqual({})
    expect(session.primaryAccounts['urn:ietf:params:jmap:quota']).toBe(s.account.id)

    const using = [...USING, 'urn:ietf:params:jmap:quota']
    const { body } = await s.api(
      [
        ['Quota/get', { accountId: s.account.id, ids: null }, 'a'],
        ['Quota/query', { accountId: s.account.id }, 'b'],
      ],
      using,
    )
    const [get, query] = body.methodResponses
    expect(get[1].list[0]).toMatchObject({
      id: 'storage',
      resourceType: 'octets',
      scope: 'account',
      hardLimit: DEFAULT_QUOTA_BYTES,
      types: ['Email'],
    })
    expect(get[1].list[0].used).toBeGreaterThan(0)
    expect(query[1].ids).toEqual(['storage'])

    const state = get[1].state
    await s.deliver(raw('iki'))
    const changes = await s.api(
      [['Quota/changes', { accountId: s.account.id, sinceState: state }, 'c']],
      using,
    )
    expect(changes.body.methodResponses[0][1].updated).toEqual(['storage'])

    // Email/import into a full account fails per item with overQuota.
    const blob = await t.request('POST', `/jmap/upload/${s.account.id}`, {
      headers: { authorization: s.auth, 'content-type': 'message/rfc822' },
      raw: raw('yeni', 'q'.repeat(500)),
    })
    const { blobId } = await blob.json()
    await setQuota(s.account.id, 100)
    const [, inbox] = await s.call('Mailbox/query', { filter: { role: 'inbox' } })
    const [, imported] = await s.call('Email/import', {
      emails: { e1: { blobId, mailboxIds: { [inbox.ids[0]]: true } } },
    })
    expect(imported.notCreated.e1.type).toBe('overQuota')
  })
})
