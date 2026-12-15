import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { emailEvents, outboundMessages, suppressions, webhookDeliveries } from '../src/db/schema.js'
import { looksLikeArf, parseComplaint } from '../src/outbound/feedback.js'
import { ADMIN_TOKEN, setupTestApp } from './helpers.js'

let t: Awaited<ReturnType<typeof setupTestApp>>
beforeAll(async () => {
  t = await setupTestApp()
})
beforeEach(() => t.reset())
afterAll(() => t.close())

const DOMAIN = 'shop.mail.example.test'

function arf(opts: { messageId: string; rcpt?: string; to?: string; feedbackType?: string }) {
  return [
    'From: <staff@hotmail.com>',
    'To: <abuse@bira.pizza>',
    'Subject: complaint about message from 178.105.247.37',
    'MIME-Version: 1.0',
    'Content-Type: multipart/report; report-type=feedback-report; boundary="arf"',
    '',
    '--arf',
    'Content-Type: text/plain; charset=us-ascii',
    '',
    'This is an email abuse report.',
    '--arf',
    'Content-Type: message/feedback-report',
    '',
    `Feedback-Type: ${opts.feedbackType ?? 'abuse'}`,
    'User-Agent: Hotmail FBL',
    'Version: 1',
    ...(opts.rcpt ? [`Original-Rcpt-To: ${opts.rcpt}`] : []),
    '',
    '--arf',
    'Content-Type: message/rfc822',
    '',
    `From: hello@${DOMAIN}`,
    `To: ${opts.to ?? 'ayse@hotmail.com'}`,
    `Message-ID: <${opts.messageId}>`,
    'Subject: Kampanya',
    '',
    'body',
    '--arf--',
    '',
  ].join('\r\n')
}

async function sendOne(to: string | string[]) {
  const a = await t.appWithKey('shop')
  await t.request('POST', '/v1/webhooks', {
    token: a.key,
    body: { url: 'https://app.example.test/hook', events: ['email.complained'] },
  })
  const res = await t.request('POST', '/v1/emails', {
    token: a.key,
    body: { from: `hello@${DOMAIN}`, to, subject: 'Kampanya', text: 'x' },
  })
  const { id } = await res.json()
  const [m] = await t.db.select().from(outboundMessages).where(eq(outboundMessages.id, id))
  return { ...a, id, messageId: m?.messageIdHeader ?? '' }
}

const post = (raw: string) => t.request('POST', '/admin/feedback', { token: ADMIN_TOKEN, raw })

describe('complaint reports (ARF)', () => {
  it('parses the report fields', async () => {
    const raw = arf({ messageId: 'm1@x', rcpt: '<Ayse@Hotmail.com>' })
    expect(looksLikeArf(Buffer.from(raw))).toBe(true)
    expect(looksLikeArf(Buffer.from('Subject: hi\r\n\r\nx'))).toBe(false)
    expect(await parseComplaint(raw)).toEqual({
      feedbackType: 'abuse',
      recipient: 'ayse@hotmail.com',
      originalMessageId: 'm1@x',
      userAgent: 'Hotmail FBL',
    })
    expect(await parseComplaint('Subject: hi\r\n\r\nx')).toBeNull()
  })

  it('suppresses the complaining recipient and queues email.complained', async () => {
    const s = await sendOne(['ayse@hotmail.com', 'ali@hotmail.com'])
    const res = await post(arf({ messageId: s.messageId, rcpt: 'ayse@hotmail.com' }))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ matched: true, recipients: ['ayse@hotmail.com'] })

    const sup = await t.db.select().from(suppressions)
    expect(sup).toMatchObject([{ address: 'ayse@hotmail.com', reason: 'complaint' }])
    const events = await t.db.select().from(emailEvents).where(eq(emailEvents.type, 'complained'))
    expect(events).toHaveLength(1)
    const hooks = await t.db.select().from(webhookDeliveries)
    expect(hooks.map((h) => h.eventType)).toEqual(['email.complained'])

    // The next send to that address is suppressed.
    const again = await t.request('POST', '/v1/emails', {
      token: s.key,
      body: { from: `hello@${DOMAIN}`, to: 'ayse@hotmail.com', subject: 'x', text: 'x' },
    })
    const { id } = await again.json()
    const status = await (await t.request('GET', `/v1/emails/${id}`, { token: s.key })).json()
    expect(status.recipients[0].status).toBe('suppressed')
  })

  it('infers the recipient of a single-recipient message when the report redacts it', async () => {
    const s = await sendOne('ayse@yahoo.com')
    const res = await post(arf({ messageId: s.messageId, to: 'redacted@yahoo.com' }))
    expect((await res.json()).recipients).toEqual(['ayse@yahoo.com'])
  })

  it('keeps the event but suppresses nobody when the recipient is unknown', async () => {
    const s = await sendOne(['a@hotmail.com', 'b@hotmail.com'])
    const res = await post(arf({ messageId: s.messageId, to: 'redacted' }))
    expect((await res.json()).recipients).toEqual([])
    expect(await t.db.select().from(suppressions)).toHaveLength(0)
    expect(
      await t.db.select().from(emailEvents).where(eq(emailEvents.type, 'complained')),
    ).toHaveLength(1)
  })

  it('rejects non-reports and ignores unknown messages', async () => {
    expect((await post('Subject: hi\r\n\r\nx')).status).toBe(422)
    const res = await post(arf({ messageId: 'nope@elsewhere' }))
    expect(await res.json()).toMatchObject({ matched: false, reason: 'unknown message' })
  })
})
