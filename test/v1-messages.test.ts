import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { setupTestApp } from './helpers.js'

let t: Awaited<ReturnType<typeof setupTestApp>>
beforeAll(async () => {
  t = await setupTestApp()
})
beforeEach(() => t.reset())
afterAll(() => t.close())

function eml(opts: {
  id: string
  subject?: string
  inReplyTo?: string
  references?: string
  body?: string
  attachment?: boolean
}) {
  const headers = [
    'From: "Ayşe Yılmaz" <Ayse@Example.com>',
    'To: ali@shop.mail.example.test, Group: x@example.com, y@example.com;',
    `Subject: ${opts.subject ?? 'Merhaba'}`,
    'Date: Tue, 15 Dec 2026 10:00:00 +0300',
    `Message-ID: <${opts.id}>`,
    'MIME-Version: 1.0',
  ]
  if (opts.inReplyTo) headers.push(`In-Reply-To: <${opts.inReplyTo}>`)
  if (opts.references) headers.push(`References: ${opts.references}`)
  const text = opts.body ?? 'Selam Ali,\r\nnasılsın?\r\n'
  if (!opts.attachment) {
    return [...headers, 'Content-Type: text/plain; charset=utf-8', '', text].join('\r\n')
  }
  return [
    ...headers,
    'Content-Type: multipart/mixed; boundary="b1"',
    '',
    '--b1',
    'Content-Type: text/plain; charset=utf-8',
    '',
    text,
    '--b1',
    'Content-Type: application/pdf; name="fatura.pdf"',
    'Content-Disposition: attachment; filename="fatura.pdf"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from('%PDF-1.4 test').toString('base64'),
    '--b1--',
    '',
  ].join('\r\n')
}

async function setup(slug = 'shop') {
  const a = await t.appWithKey(slug)
  const res = await t.request('POST', '/v1/accounts', { token: a.key, body: { local_part: 'ali' } })
  const { account } = await res.json()
  const base = `/v1/accounts/${account.id}`
  const importMsg = (raw: string, query = '') =>
    t.request('POST', `${base}/messages${query}`, { token: a.key, raw })
  return { ...a, account, base, importMsg }
}

describe('mailboxes', () => {
  it('creates the standard mailboxes with every account', async () => {
    const s = await setup()
    const res = await t.request('GET', `${s.base}/mailboxes`, { token: s.key })
    const { mailboxes } = await res.json()
    expect(mailboxes.map((m: { role: string }) => m.role)).toEqual([
      'inbox',
      'drafts',
      'sent',
      'junk',
      'trash',
      'archive',
    ])
    expect(mailboxes[0]).toMatchObject({ name: 'Inbox', total: 0, unread: 0 })
  })
})

describe('importing and reading messages', () => {
  it('stores, parses and returns a message', async () => {
    const s = await setup()
    const res = await s.importMsg(eml({ id: 'm1@example.com', attachment: true }))
    expect(res.status).toBe(201)
    const { message } = await res.json()
    expect(message).toMatchObject({
      subject: 'Merhaba',
      message_id: 'm1@example.com',
      from: [{ name: 'Ayşe Yılmaz', email: 'ayse@example.com' }],
      to: [
        { name: null, email: 'ali@shop.mail.example.test' },
        { name: null, email: 'x@example.com' },
        { name: null, email: 'y@example.com' },
      ],
      preview: 'Selam Ali, nasılsın?',
      has_attachment: true,
      keywords: [],
      sent_at: '2026-12-15T07:00:00.000Z',
    })

    const full = await (
      await t.request('GET', `${s.base}/messages/${message.id}`, { token: s.key })
    ).json()
    expect(full.message.text).toContain('nasılsın?')
    expect(full.message.attachments).toEqual([
      { filename: 'fatura.pdf', content_type: 'application/pdf', size: 13, content_id: null },
    ])

    const raw = await t.request('GET', `${s.base}/messages/${message.id}/raw`, { token: s.key })
    expect(raw.headers.get('content-type')).toBe('message/rfc822')
    expect(await raw.text()).toContain('Message-ID: <m1@example.com>')

    const boxes = await (await t.request('GET', `${s.base}/mailboxes`, { token: s.key })).json()
    expect(boxes.mailboxes[0]).toMatchObject({ role: 'inbox', total: 1, unread: 1 })
  })

  it('files into another mailbox with keywords', async () => {
    const s = await setup()
    const res = await s.importMsg(eml({ id: 'sent@x' }), '?mailbox=sent&keywords=$seen,$Flagged')
    const { message } = await res.json()
    expect(message.keywords).toEqual(['$flagged', '$seen'])
    const sent = await (
      await t.request('GET', `${s.base}/messages?mailbox=sent`, { token: s.key })
    ).json()
    expect(sent.messages).toHaveLength(1)
    const inbox = await (
      await t.request('GET', `${s.base}/messages?mailbox=inbox`, { token: s.key })
    ).json()
    expect(inbox.messages).toHaveLength(0)
  })

  it('threads replies by In-Reply-To and References', async () => {
    const s = await setup()
    const first = (await (await s.importMsg(eml({ id: 'a@x' }))).json()).message
    const reply = (await (await s.importMsg(eml({ id: 'b@x', inReplyTo: 'a@x' }))).json()).message
    const later = (
      await (await s.importMsg(eml({ id: 'c@x', references: '<zzz@x> <b@x>' }))).json()
    ).message
    const other = (await (await s.importMsg(eml({ id: 'd@x' }))).json()).message
    expect(reply.thread_id).toBe(first.thread_id)
    expect(later.thread_id).toBe(first.thread_id)
    expect(other.thread_id).not.toBe(first.thread_id)
  })

  it('lists newest first with cursor pagination', async () => {
    const s = await setup()
    for (const id of ['1@x', '2@x', '3@x']) await s.importMsg(eml({ id, subject: id }))
    const p1 = await (await t.request('GET', `${s.base}/messages?limit=2`, { token: s.key })).json()
    expect(p1.messages.map((m: { subject: string }) => m.subject)).toEqual(['3@x', '2@x'])
    const p2 = await (
      await t.request('GET', `${s.base}/messages?limit=2&cursor=${p1.next_cursor}`, {
        token: s.key,
      })
    ).json()
    expect(p2.messages.map((m: { subject: string }) => m.subject)).toEqual(['1@x'])
    expect(p2.next_cursor).toBeNull()
    expect((await t.request('GET', `${s.base}/messages?cursor=bad`, { token: s.key })).status).toBe(
      400,
    )
  })

  it('rejects wrong content types, empty and oversized messages', async () => {
    const s = await setup()
    const path = `${s.base}/messages`
    const json = await t.request('POST', path, {
      token: s.key,
      raw: '{}',
      contentType: 'application/json',
    })
    expect(json.status).toBe(415)
    expect((await t.request('POST', path, { token: s.key, raw: '' })).status).toBe(400)
    const big = eml({ id: 'big@x', body: 'x'.repeat(70 * 1024) })
    expect((await t.request('POST', path, { token: s.key, raw: big })).status).toBe(413)
  })
})

describe('updating and deleting messages', () => {
  it('sets keywords and moves between mailboxes', async () => {
    const s = await setup()
    const { message } = await (await s.importMsg(eml({ id: 'u@x' }))).json()
    const boxes = (await (await t.request('GET', `${s.base}/mailboxes`, { token: s.key })).json())
      .mailboxes as { id: string; role: string }[]
    const archive = boxes.find((b) => b.role === 'archive')?.id
    const res = await t.request('PATCH', `${s.base}/messages/${message.id}`, {
      token: s.key,
      body: { keywords: ['$seen'], mailbox_ids: [archive] },
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      message: { keywords: ['$seen'], mailbox_ids: [archive] },
    })

    const bad = await t.request('PATCH', `${s.base}/messages/${message.id}`, {
      token: s.key,
      body: { keywords: ['bad keyword'] },
    })
    expect(bad.status).toBe(400)
  })

  it('deletes a message', async () => {
    const s = await setup()
    const { message } = await (await s.importMsg(eml({ id: 'del@x' }))).json()
    const path = `${s.base}/messages/${message.id}`
    expect((await t.request('DELETE', path, { token: s.key })).status).toBe(204)
    expect((await t.request('GET', path, { token: s.key })).status).toBe(404)
  })

  it('deleting the account deletes its mail', async () => {
    const s = await setup()
    await s.importMsg(eml({ id: 'gone@x' }))
    await t.request('DELETE', s.base, { token: s.key })
    const left = await t.db.execute('select count(*)::int as n from messages')
    expect((left as unknown as { n: number }[])[0]?.n).toBe(0)
  })
})

describe('isolation', () => {
  it("cannot read or change another app's mail or move into its mailboxes", async () => {
    const owner = await setup('owner')
    const intruder = await setup('intruder')
    const { message } = await (await owner.importMsg(eml({ id: 'private@x' }))).json()

    // intruder's key against owner's account
    for (const [method, path] of [
      ['GET', `${owner.base}/mailboxes`],
      ['GET', `${owner.base}/messages`],
      ['GET', `${owner.base}/messages/${message.id}`],
      ['GET', `${owner.base}/messages/${message.id}/raw`],
      ['DELETE', `${owner.base}/messages/${message.id}`],
    ] as const) {
      expect((await t.request(method, path, { token: intruder.key })).status).toBe(404)
    }
    // intruder's own account cannot reach owner's message id
    expect(
      (await t.request('GET', `${intruder.base}/messages/${message.id}`, { token: intruder.key }))
        .status,
    ).toBe(404)
    // cannot move own message into owner's mailbox
    const ownerBoxes = (
      await (await t.request('GET', `${owner.base}/mailboxes`, { token: owner.key })).json()
    ).mailboxes as { id: string }[]
    const mine = (await (await intruder.importMsg(eml({ id: 'mine@x' }))).json()).message
    const move = await t.request('PATCH', `${intruder.base}/messages/${mine.id}`, {
      token: intruder.key,
      body: { mailbox_ids: [ownerBoxes[0]?.id] },
    })
    expect(move.status).toBe(404)
  })
})
