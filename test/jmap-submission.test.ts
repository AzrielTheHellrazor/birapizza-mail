import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { apps, outboundMessages, outboundRecipients } from '../src/db/schema.js'
import { setupTestApp } from './helpers.js'
import { jmapAccount, USING } from './jmap-helpers.js'

let t: Awaited<ReturnType<typeof setupTestApp>>
beforeAll(async () => {
  t = await setupTestApp()
})
beforeEach(async () => {
  await t.reset()
})
afterAll(async () => {
  await t.close()
})

const ALL = [...USING, 'urn:ietf:params:jmap:submission']

async function account() {
  const s = await jmapAccount(t)
  const sub = async (methodCalls: unknown[]) => (await s.api(methodCalls, ALL)).body.methodResponses
  const [, get] = await s.call('Mailbox/get', { ids: null, properties: ['role'] })
  const box = Object.fromEntries(get.list.map((m: { role: string; id: string }) => [m.role, m.id]))
  return { ...s, sub, box: box as Record<string, string> }
}

const draft = (s: Awaited<ReturnType<typeof account>>, over: Record<string, unknown> = {}) => ({
  mailboxIds: { [s.box.drafts as string]: true },
  keywords: { $draft: true },
  from: [{ name: 'Ali', email: s.account.address }],
  to: [{ email: 'veli@example.com' }],
  cc: [{ email: 'ayse@example.org' }],
  bcc: [{ email: 'gizli@example.net' }],
  subject: 'Toplantı',
  textBody: [{ partId: 't', type: 'text/plain' }],
  bodyValues: { t: { value: 'Yarın 10:00' } },
  ...over,
})

describe('JMAP Identity', () => {
  it('has one identity per account whose name can change', async () => {
    const s = await account()
    const [[, get]] = await s.sub([['Identity/get', { accountId: s.account.id }, 'i']])
    expect(get.list).toEqual([
      expect.objectContaining({ id: s.account.id, email: s.account.address, mayDelete: false }),
    ])
    const [[, set], [, changes]] = await s.sub([
      [
        'Identity/set',
        {
          accountId: s.account.id,
          update: { [s.account.id]: { name: 'Ali Kaya' } },
          create: { x: { email: 'a@b.c' } },
        },
        's',
      ],
      ['Identity/changes', { accountId: s.account.id, sinceState: get.state }, 'c'],
    ])
    expect(set.updated).toEqual({ [s.account.id]: null })
    expect(set.notCreated.x.type).toBe('forbidden')
    expect(changes.updated).toEqual([s.account.id])
    const [[, after]] = await s.sub([['Identity/get', { accountId: s.account.id }, 'i']])
    expect(after.list[0].name).toBe('Ali Kaya')
  })

  it('needs the submission capability', async () => {
    const s = await account()
    const [, err] = await s.call('Identity/get', {})
    expect(err.type).toBe('unknownMethod')
  })
})

describe('JMAP EmailSubmission', () => {
  it('sends a draft, files it in Sent and tracks delivery', async () => {
    const s = await account()
    const responses = await s.sub([
      ['Email/set', { accountId: s.account.id, create: { d: draft(s) } }, '0'],
      [
        'EmailSubmission/set',
        {
          accountId: s.account.id,
          create: { k: { identityId: s.account.id, emailId: '#d' } },
          onSuccessUpdateEmail: {
            '#k': {
              [`mailboxIds/${s.box.drafts}`]: null,
              [`mailboxIds/${s.box.sent}`]: true,
              'keywords/$draft': null,
              'keywords/$seen': true,
            },
          },
        },
        '1',
      ],
    ])
    expect(responses.map((r: unknown[]) => [r[0], r[2]])).toEqual([
      ['Email/set', '0'],
      ['EmailSubmission/set', '1'],
      ['Email/set', '1'],
    ])
    const emailId = responses[0][1].created.d.id
    const created = responses[1][1].created.k
    expect(created).toMatchObject({ id: expect.any(String), undoStatus: 'final' })
    expect(responses[2][1].updated).toEqual({ [emailId]: null })

    const [, email] = await s.call('Email/get', {
      ids: [emailId],
      properties: ['mailboxIds', 'keywords'],
    })
    expect(email.list[0]).toEqual({
      id: emailId,
      mailboxIds: { [s.box.sent as string]: true },
      keywords: { $seen: true },
    })

    // Queued once, to every recipient, and without the Bcc header.
    const [queued] = await t.db
      .select()
      .from(outboundMessages)
      .where(eq(outboundMessages.id, created.id))
    expect(queued?.mailFrom).toBe(s.account.address)
    const raw = (await t.blobs.get(queued?.blobId as string))?.toString() ?? ''
    expect(raw).toContain('DKIM-Signature:')
    expect(raw).not.toMatch(/^Bcc:/im)
    const rcpts = await t.db
      .select()
      .from(outboundRecipients)
      .where(eq(outboundRecipients.messageId, created.id))
    expect(rcpts.map((r) => r.address).sort()).toEqual([
      'ayse@example.org',
      'gizli@example.net',
      'veli@example.com',
    ])

    const [[, sub1]] = await s.sub([
      ['EmailSubmission/get', { accountId: s.account.id, ids: [created.id] }, 'g'],
    ])
    expect(sub1.list[0]).toMatchObject({
      emailId,
      identityId: s.account.id,
      envelope: { mailFrom: { email: s.account.address } },
      deliveryStatus: { 'veli@example.com': { delivered: 'queued', displayed: 'unknown' } },
    })

    await t.db
      .update(outboundRecipients)
      .set({ status: 'delivered', lastResponse: '250 2.0.0 OK' })
      .where(eq(outboundRecipients.address, 'veli@example.com'))
    const [[, ch], [, sub2], [, q]] = await s.sub([
      ['EmailSubmission/changes', { accountId: s.account.id, sinceState: sub1.state }, 'c'],
      [
        'EmailSubmission/get',
        { accountId: s.account.id, ids: [created.id], properties: ['deliveryStatus'] },
        'g',
      ],
      ['EmailSubmission/query', { accountId: s.account.id, filter: { emailIds: [emailId] } }, 'q'],
    ])
    expect(ch.updated).toEqual([created.id])
    expect(sub2.list[0].deliveryStatus['veli@example.com']).toEqual({
      smtpReply: '250 2.0.0 OK',
      delivered: 'yes',
      displayed: 'unknown',
    })
    expect(q.ids).toEqual([created.id])

    // Filter operators (Bulwark prunes old records with an OR filter).
    const future = new Date(Date.now() + 3600_000).toISOString()
    const [[, or], [, not]] = await s.sub([
      [
        'EmailSubmission/query',
        {
          accountId: s.account.id,
          filter: { operator: 'OR', conditions: [{ before: future }, { undoStatus: 'canceled' }] },
        },
        'or',
      ],
      [
        'EmailSubmission/query',
        {
          accountId: s.account.id,
          filter: { operator: 'NOT', conditions: [{ emailIds: [emailId] }] },
        },
        'not',
      ],
    ])
    expect(or.ids).toEqual([created.id])
    expect(not.ids).toEqual([])

    const [[, undo]] = await s.sub([
      [
        'EmailSubmission/set',
        { accountId: s.account.id, update: { [created.id]: { undoStatus: 'canceled' } } },
        'u',
      ],
    ])
    expect(undo.notUpdated[created.id].type).toBe('cannotUnsend')
  })

  it('refuses other senders, empty or bad envelopes and sends over the daily limit', async () => {
    const s = await account()
    const [[, drafts]] = await s.sub([
      [
        'Email/set',
        {
          accountId: s.account.id,
          create: {
            spoof: draft(s, { from: [{ email: 'patron@example.com' }] }),
            none: draft(s, { to: null, cc: null, bcc: null }),
            ok: draft(s),
          },
        },
        '0',
      ],
    ])
    const id = (k: string) => drafts.created[k].id
    const submit = async (create: Record<string, unknown>) =>
      (await s.sub([['EmailSubmission/set', { accountId: s.account.id, create }, '1']]))[0][1]
    const res = await submit({
      a: { identityId: s.account.id, emailId: id('spoof') },
      b: { identityId: s.account.id, emailId: id('none') },
      c: {
        identityId: s.account.id,
        emailId: id('ok'),
        envelope: {
          mailFrom: { email: 'baska@shop.mail.example.test' },
          rcptTo: [{ email: 'x@example.com' }],
        },
      },
      d: { identityId: 'someone', emailId: id('ok') },
    })
    expect(res.notCreated.a.type).toBe('forbiddenFrom')
    expect(res.notCreated.b.type).toBe('noRecipients')
    expect(res.notCreated.c.type).toBe('forbiddenMailFrom')
    expect(res.notCreated.d).toMatchObject({
      type: 'invalidProperties',
      properties: ['identityId'],
    })

    await t.db.update(apps).set({ dailySendLimit: 0 })
    const limited = await submit({ e: { identityId: s.account.id, emailId: id('ok') } })
    expect(limited.notCreated.e.type).toBe('forbiddenToSend')
  })
})

describe('JMAP delayed send and undo', () => {
  it('holds a submission with FUTURERELEASE parameters and cancels it', async () => {
    const s = await account()
    const session = await (
      await t.request('GET', '/jmap/session', { headers: { authorization: s.auth } })
    ).json()
    const caps =
      session.accounts[s.account.id].accountCapabilities['urn:ietf:params:jmap:submission']
    expect(caps.maxDelayedSend).toBe(2592000)
    expect(caps.submissionExtensions.FUTURERELEASE[0]).toBe('2592000')

    const [, [, set]] = await s.sub([
      ['Email/set', { accountId: s.account.id, create: { d: draft(s) } }, '0'],
      [
        'EmailSubmission/set',
        {
          accountId: s.account.id,
          create: {
            k: {
              identityId: s.account.id,
              emailId: '#d',
              envelope: {
                mailFrom: { email: s.account.address, parameters: { HOLDFOR: '600' } },
                rcptTo: [{ email: 'veli@example.com' }],
              },
            },
          },
        },
        '1',
      ],
    ])
    const created = set.created.k
    expect(created.undoStatus).toBe('pending')
    expect(Date.parse(created.sendAt) - Date.now()).toBeGreaterThan(590_000)

    const [[, pending]] = await s.sub([
      [
        'EmailSubmission/query',
        { accountId: s.account.id, filter: { undoStatus: 'pending' } },
        'q',
      ],
    ])
    expect(pending.ids).toEqual([created.id])

    const [[, undo], [, got]] = await s.sub([
      [
        'EmailSubmission/set',
        { accountId: s.account.id, update: { [created.id]: { undoStatus: 'canceled' } } },
        'u',
      ],
      ['EmailSubmission/get', { accountId: s.account.id, ids: [created.id] }, 'g'],
    ])
    expect(undo.updated).toEqual({ [created.id]: null })
    expect(got.list[0].undoStatus).toBe('canceled')
    const recips = await t.db
      .select({ status: outboundRecipients.status })
      .from(outboundRecipients)
      .where(eq(outboundRecipients.messageId, created.id))
    expect(recips.map((r) => r.status)).toEqual(['canceled'])

    // A second cancel is refused.
    const [[, again]] = await s.sub([
      [
        'EmailSubmission/set',
        { accountId: s.account.id, update: { [created.id]: { undoStatus: 'canceled' } } },
        'u',
      ],
    ])
    expect(again.notUpdated[created.id].type).toBe('cannotUnsend')
  })

  it('delays every submission by the account undo-send window', async () => {
    const s = await account()
    const patched = await t.request('PATCH', `/v1/accounts/${s.account.id}`, {
      token: s.key,
      body: { send_delay_seconds: 20 },
    })
    expect((await patched.json()).account.send_delay_seconds).toBe(20)
    const [, [, set]] = await s.sub([
      ['Email/set', { accountId: s.account.id, create: { d: draft(s) } }, '0'],
      [
        'EmailSubmission/set',
        { accountId: s.account.id, create: { k: { identityId: s.account.id, emailId: '#d' } } },
        '1',
      ],
    ])
    expect(set.created.k.undoStatus).toBe('pending')
    const [msg] = await t.db
      .select()
      .from(outboundMessages)
      .where(eq(outboundMessages.id, set.created.k.id))
    const ahead = (msg?.scheduledAt?.getTime() ?? 0) - Date.now()
    expect(ahead).toBeGreaterThan(15_000)
    expect(ahead).toBeLessThanOrEqual(20_000)
  })

  it('rejects holds past 30 days', async () => {
    const s = await account()
    const [, [, set]] = await s.sub([
      ['Email/set', { accountId: s.account.id, create: { d: draft(s) } }, '0'],
      [
        'EmailSubmission/set',
        {
          accountId: s.account.id,
          create: {
            k: {
              identityId: s.account.id,
              emailId: '#d',
              envelope: {
                mailFrom: { email: s.account.address, parameters: { HOLDFOR: '99999999' } },
                rcptTo: [{ email: 'veli@example.com' }],
              },
            },
          },
        },
        '1',
      ],
    ])
    expect(set.notCreated.k.type).toBe('invalidProperties')
  })
})
