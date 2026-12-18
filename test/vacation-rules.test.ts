import type { AddressInfo } from 'node:net'
import { eq } from 'drizzle-orm'
import nodemailer from 'nodemailer'
import type { SMTPServer } from 'smtp-server'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { mailboxes, messageMailboxes, messages, outboundMessages } from '../src/db/schema.js'
import { Forwarder } from '../src/forwarding/forwarder.js'
import { Srs } from '../src/forwarding/srs.js'
import { silentLogger } from '../src/lib/logger.js'
import { OutboundQueue } from '../src/outbound/queue.js'
import { AccountService } from '../src/services/accounts.js'
import { MessageStore } from '../src/services/messages.js'
import { rulesSchema } from '../src/services/rule-types.js'
import { evaluateRules, headerMap, withIds } from '../src/services/rules.js'
import { VacationService } from '../src/services/vacation.js'
import { createInboundSmtp } from '../src/smtp/inbound.js'
import { setupTestApp } from './helpers.js'
import { jmapAccount } from './jmap-helpers.js'

let t: Awaited<ReturnType<typeof setupTestApp>>
let smtp: SMTPServer
let port: number

beforeAll(async () => {
  t = await setupTestApp()
  const store = new MessageStore(t.db, t.blobs)
  const queue = new OutboundQueue(t.db, t.blobs)
  const srs = new Srs('test-srs-secret-0123456789abcdef')
  smtp = createInboundSmtp({
    hostname: 'mx.example.test',
    maxMessageBytes: 32 * 1024,
    accounts: new AccountService(t.db, store),
    store,
    forwarding: { forwarder: new Forwarder(queue, srs, silentLogger), srs },
    vacation: new VacationService(t.db, queue, silentLogger),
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

const send = (
  to: string,
  opts: { from?: string; subject?: string; headers?: Record<string, string>; text?: string } = {},
) =>
  nodemailer.createTransport({ host: '127.0.0.1', port, secure: false, ignoreTLS: true }).sendMail({
    from: opts.from ?? 'ayse@example.com',
    to,
    subject: opts.subject ?? 'Merhaba',
    text: opts.text ?? 'Selam',
    headers: opts.headers,
  })

async function stored(accountId: string) {
  return t.db
    .select({ subject: messages.subject, keywords: messages.keywords, box: mailboxes.name })
    .from(messages)
    .innerJoin(messageMailboxes, eq(messageMailboxes.messageId, messages.id))
    .innerJoin(mailboxes, eq(mailboxes.id, messageMailboxes.mailboxId))
    .where(eq(messages.accountId, accountId))
}

const putRules = (s: { key: string; account: { id: string } }, rules: unknown[]) =>
  t.request('PUT', `/v1/accounts/${s.account.id}/rules`, { token: s.key, body: { rules } })

describe('rule evaluation', () => {
  const msg = {
    from: ['fatura@banka.com.tr'],
    to: ['ali@shop.example'],
    cc: [],
    subject: 'Aralık faturanız',
    size: 5000,
    headers: headerMap(Buffer.from('List-Id: <duyuru.banka.com.tr>\r\nX-Prio: high\r\n\r\nbody')),
  }
  const rules = (input: unknown[]) => withIds(rulesSchema.parse(input))

  it('matches all/any conditions, applies actions in order and stops', () => {
    const out = evaluateRules(
      rules([
        {
          conditions: [
            { field: 'from', op: 'ends_with', value: '@banka.com.tr' },
            { field: 'subject', op: 'contains', value: 'FATURA' },
          ],
          actions: [{ type: 'move', mailbox: 'Faturalar' }, { type: 'mark_read' }],
        },
        {
          match: 'any',
          conditions: [
            { field: 'header', header: 'X-Prio', op: 'equals', value: 'high' },
            { field: 'size', op: 'gt', value: 1_000_000 },
          ],
          actions: [{ type: 'flag' }],
          stop: true,
        },
        { actions: [{ type: 'move', mailbox: 'Hiç' }] },
      ]),
      msg,
    )
    expect(out).toMatchObject({ mailbox: 'Faturalar', keywords: ['$seen', '$flagged'] })
    expect(out.matched).toHaveLength(2)
  })

  it('handles negations, list ids, exists and disabled rules', () => {
    const out = evaluateRules(
      rules([
        {
          conditions: [{ field: 'list_id', op: 'contains', value: 'duyuru' }],
          actions: [{ type: 'junk' }],
        },
        {
          conditions: [{ field: 'cc', op: 'not_contains', value: 'x' }],
          actions: [{ type: 'add_keyword', keyword: 'nocc' }],
        },
        {
          conditions: [{ field: 'header', header: 'X-Yok', op: 'exists' }],
          actions: [{ type: 'discard' }],
        },
        { enabled: false, actions: [{ type: 'discard' }] },
      ]),
      msg,
    )
    expect(out).toMatchObject({ junk: true, discard: false, keywords: ['nocc'] })
  })

  it('rejects invalid rules', () => {
    expect(() => rulesSchema.parse([{ actions: [] }])).toThrow()
    expect(() =>
      rulesSchema.parse([
        {
          conditions: [{ field: 'size', op: 'contains', value: 'a' }],
          actions: [{ type: 'flag' }],
        },
      ]),
    ).toThrow()
    expect(() =>
      rulesSchema.parse([{ actions: [{ type: 'add_keyword', keyword: '$seen' }] }]),
    ).toThrow()
  })
})

describe('inbound rules', () => {
  it('moves, tags, junks and discards mail by rule', async () => {
    const s = await jmapAccount(t)
    await t.db.insert(mailboxes).values({ accountId: s.account.id, name: 'Faturalar' })
    const res = await putRules(s, [
      {
        name: 'faturalar',
        conditions: [{ field: 'subject', op: 'contains', value: 'fatura' }],
        actions: [{ type: 'move', mailbox: 'faturalar' }, { type: 'flag' }],
      },
      {
        conditions: [{ field: 'from', op: 'equals', value: 'spam@kotu.example' }],
        actions: [{ type: 'junk' }],
      },
      {
        conditions: [{ field: 'subject', op: 'starts_with', value: '[sil]' }],
        actions: [{ type: 'discard' }],
      },
    ])
    expect(res.status).toBe(200)
    const { rules } = await res.json()
    expect(rules[0].id).toEqual(expect.any(String))
    expect(
      (
        await (
          await t.request('GET', `/v1/accounts/${s.account.id}/rules`, { token: s.key })
        ).json()
      ).rules,
    ).toHaveLength(3)

    await send(s.account.address, { subject: 'Aralık faturası' })
    await send(s.account.address, { from: 'spam@kotu.example', subject: 'Kazandınız' })
    await send(s.account.address, { subject: '[sil] gereksiz' })
    await send(s.account.address, { subject: 'Normal' })
    const got = await stored(s.account.id)
    expect(got).toHaveLength(3)
    expect(got).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          subject: 'Aralık faturası',
          box: 'Faturalar',
          keywords: ['$flagged'],
        }),
        expect.objectContaining({ subject: 'Kazandınız', box: 'Junk' }),
        expect.objectContaining({ subject: 'Normal', box: 'Inbox' }),
      ]),
    )
  })

  it('forwards by rule only with the forwarding feature', async () => {
    const s = await jmapAccount(t)
    const ok = await putRules(s, [
      {
        conditions: [{ field: 'subject', op: 'contains', value: 'acil' }],
        actions: [{ type: 'forward', to: ['veli@example.org'] }],
      },
    ])
    expect(ok.status).toBe(200)
    await send(s.account.address, { subject: 'acil iş' })
    const out = await t.db.select().from(outboundMessages)
    expect(out).toHaveLength(1)
    expect(out[0]?.mailFrom).toMatch(/^SRS0=/i)
    expect(await stored(s.account.id)).toHaveLength(1)

    const self = await putRules(s, [{ actions: [{ type: 'forward', to: [s.account.address] }] }])
    expect(self.status).toBe(422)
  })
})

describe('vacation responses', () => {
  const setVacation = (s: { key: string; account: { id: string } }, body: unknown) =>
    t.request('PUT', `/v1/accounts/${s.account.id}/vacation`, { token: s.key, body })

  it('replies once per sender with RFC 3834 headers', async () => {
    const s = await jmapAccount(t)
    const res = await setVacation(s, {
      enabled: true,
      subject: 'İzindeyim',
      text_body: '2 Ocak’ta dönüyorum.',
    })
    expect((await res.json()).vacation).toMatchObject({ enabled: true, subject: 'İzindeyim' })

    await send(s.account.address, { subject: 'Toplantı' })
    await send(s.account.address, { subject: 'Toplantı 2' })
    const out = await t.db.select().from(outboundMessages)
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ mailFrom: s.account.address, subject: 'İzindeyim' })
    const raw = (await t.blobs.get(out[0]?.blobId as string))?.toString() ?? ''
    expect(raw).toMatch(/^Auto-Submitted: auto-replied/m)
    expect(raw).toMatch(/^In-Reply-To: </m)
    expect(raw).toMatch(/^To: ayse@example\.com/m)
  })

  it('does not reply to lists, robots, auto replies, Bcc copies or outside the dates', async () => {
    const s = await jmapAccount(t)
    await setVacation(s, { enabled: true })
    await send(s.account.address, {
      from: 'a@example.com',
      headers: { 'List-Id': '<l.example.com>' },
    })
    await send(s.account.address, { from: 'noreply@example.com' })
    await send(s.account.address, {
      from: 'b@example.com',
      headers: { 'Auto-Submitted': 'auto-replied' },
    })
    await send(s.account.address, { from: 'c@example.com', headers: { Precedence: 'bulk' } })
    await nodemailer
      .createTransport({ host: '127.0.0.1', port, secure: false, ignoreTLS: true })
      .sendMail({
        envelope: { from: 'd@example.com', to: [s.account.address] },
        raw: 'From: d@example.com\r\nTo: liste@example.com\r\nSubject: bcc\r\n\r\nx\r\n',
      })
    expect(await t.db.select().from(outboundMessages)).toHaveLength(0)

    await setVacation(s, { from_date: new Date(Date.now() + 86_400_000).toISOString() })
    await send(s.account.address, { from: 'e@example.com' })
    expect(await t.db.select().from(outboundMessages)).toHaveLength(0)
    const bad = await setVacation(s, {
      from_date: '2027-01-10T00:00:00Z',
      to_date: '2027-01-01T00:00:00Z',
    })
    expect(bad.status).toBe(422)
  })

  it('serves JMAP VacationResponse', async () => {
    const s = await jmapAccount(t)
    const using = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:vacationresponse']
    const { body } = await s.api(
      [
        ['VacationResponse/get', { accountId: s.account.id, ids: null }, 'a'],
        [
          'VacationResponse/set',
          {
            accountId: s.account.id,
            update: {
              singleton: { isEnabled: true, textBody: 'Yokum', toDate: '2027-01-02T00:00:00Z' },
            },
            create: { x: {} },
          },
          'b',
        ],
        ['VacationResponse/get', { accountId: s.account.id, ids: ['singleton', 'other'] }, 'c'],
      ],
      using,
    )
    const [get, set, after] = body.methodResponses
    expect(get[1].list[0]).toMatchObject({ id: 'singleton', isEnabled: false })
    expect(set[1].updated).toEqual({ singleton: null })
    expect(set[1].notCreated.x.type).toBe('singleton')
    expect(set[1].newState).not.toBe(set[1].oldState)
    expect(after[1].list[0]).toMatchObject({
      isEnabled: true,
      textBody: 'Yokum',
      toDate: '2027-01-02T00:00:00Z',
    })
    expect(after[1].notFound).toEqual(['other'])
    const rest = await (
      await t.request('GET', `/v1/accounts/${s.account.id}/vacation`, { token: s.key })
    ).json()
    expect(rest.vacation).toMatchObject({ enabled: true, text_body: 'Yokum' })
  })
})
