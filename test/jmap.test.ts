import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { bodyParts, decodedText, numberParts, parseMime } from '../src/jmap/mime.js'
import { setupTestApp } from './helpers.js'
import { jmapAccount } from './jmap-helpers.js'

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

const MULTIPART = [
  'From: =?utf-8?q?Ay=C5=9Fe?= <ayse@example.com>',
  'Sender: Liste <list@example.com>',
  'To: ali@shop.mail.example.test',
  'Subject: =?iso-8859-9?q?G=FCnayd=FDn?=',
  'Message-ID: <first@example.com>',
  'Date: Tue, 15 Dec 2026 10:00:00 +0300',
  'List-Post: <mailto:list@example.com>',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="outer"',
  '',
  '--outer',
  'Content-Type: multipart/alternative; boundary="inner"',
  '',
  '--inner',
  'Content-Type: text/plain; charset=iso-8859-9',
  'Content-Transfer-Encoding: quoted-printable',
  '',
  'G=FCnayd=FDn Ali,=',
  ' nas=FDls=FDn?',
  '--inner',
  'Content-Type: text/html; charset=utf-8',
  '',
  '<p>Günaydın <b>Ali</b></p>',
  '--inner--',
  '--outer',
  'Content-Type: application/pdf; name="fatura.pdf"',
  'Content-Disposition: attachment; filename="fatura.pdf"',
  'Content-Transfer-Encoding: base64',
  '',
  Buffer.from('%PDF-1.4 test').toString('base64'),
  '--outer--',
  '',
].join('\r\n')

function plain(subject: string, extra = '') {
  return `From: Veli <veli@example.com>\r\nTo: ali@shop.mail.example.test\r\nSubject: ${subject}\r\n${extra}\r\nMerhaba ${subject}\r\n`
}

const setup = (slug?: string, local?: string) => jmapAccount(t, slug, local)

describe('MIME structure', () => {
  it('finds text, html and attachments and decodes charsets', () => {
    const root = parseMime(Buffer.from(MULTIPART))
    const parts = numberParts(root)
    expect([...parts.keys()]).toEqual(['1', '2', '3'])
    const { textBody, htmlBody, attachments } = bodyParts(root)
    expect(textBody.map((p) => p.partId)).toEqual(['1'])
    expect(htmlBody.map((p) => p.partId)).toEqual(['2'])
    expect(attachments.map((p) => [p.partId, p.name, p.type])).toEqual([
      ['3', 'fatura.pdf', 'application/pdf'],
    ])
    expect(decodedText(textBody[0] as never)).toEqual({
      text: 'Günaydın Ali, nasılsın?',
      problem: false,
    })
  })

  it('uses the html part for text when only html exists, and the reverse', () => {
    const root = parseMime(Buffer.from('Content-Type: text/html\r\n\r\n<p>x</p>'))
    numberParts(root)
    const { textBody, htmlBody } = bodyParts(root)
    expect(textBody.map((p) => p.type)).toEqual(['text/html'])
    expect(htmlBody.map((p) => p.type)).toEqual(['text/html'])
  })
})

describe('JMAP session and auth', () => {
  it('asks for credentials and rejects wrong passwords', async () => {
    const s = await setup()
    const none = await t.request('GET', '/jmap/session')
    expect(none.status).toBe(401)
    expect(none.headers.get('www-authenticate')).toMatch(/^Basic realm="biramail"/)
    const wrong = Buffer.from(`${s.account.address}:nope`).toString('base64')
    const bad = await t.request('GET', '/jmap/session', {
      headers: { authorization: `Basic ${wrong}` },
    })
    expect(bad.status).toBe(401)
  })

  it('serves the session with absolute URLs for the forwarded scheme', async () => {
    const s = await setup()
    const res = await t.request('GET', '/jmap/session', {
      headers: {
        authorization: s.auth,
        'x-forwarded-proto': 'https',
        host: 'api.mail.example.test',
      },
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.username).toBe('ali@shop.mail.example.test')
    expect(body.apiUrl).toBe('https://api.mail.example.test/jmap/api')
    expect(body.primaryAccounts['urn:ietf:params:jmap:mail']).toBe(s.account.id)
    expect(body.accounts[s.account.id].isPersonal).toBe(true)
    expect(body.capabilities['urn:ietf:params:jmap:core'].maxCallsInRequest).toBe(32)

    // Answered directly (no redirect), so browsers can call it cross-origin.
    const wk = await t.request('GET', '/.well-known/jmap', {
      headers: { authorization: s.auth, origin: 'https://webmail.example.test' },
    })
    expect(wk.status).toBe(200)
    expect(wk.headers.get('access-control-allow-origin')).toBe('*')
    expect((await wk.json()).username).toBe('ali@shop.mail.example.test')
    const preflight = await t.request('OPTIONS', '/.well-known/jmap', {
      headers: {
        origin: 'https://webmail.example.test',
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'authorization',
      },
    })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('access-control-allow-headers')).toMatch(/Authorization/)
    expect((await t.request('GET', '/.well-known/jmap')).status).toBe(401)
  })

  it('locks an address after repeated wrong passwords', async () => {
    // Its own address: the lock lives in the app instance shared by this file.
    const s = await setup('locked', 'kilit')
    const wrong = `Basic ${Buffer.from(`${s.account.address}:nope`).toString('base64')}`
    for (let i = 0; i < 10; i++) {
      await t.request('GET', '/jmap/session', { headers: { authorization: wrong } })
    }
    const locked = await t.request('GET', '/jmap/session', { headers: { authorization: s.auth } })
    expect(locked.status).toBe(429)
  })
})

describe('JMAP requests', () => {
  it('returns request-level problems', async () => {
    const s = await setup()
    const notJson = await t.request('POST', '/jmap/api', {
      headers: { authorization: s.auth, 'content-type': 'application/json' },
      raw: '{',
      contentType: 'application/json',
    })
    expect(notJson.status).toBe(400)
    expect((await notJson.json()).type).toBe('urn:ietf:params:jmap:error:notJSON')
    const unknownCap = await s.api([], ['urn:example:nope'])
    expect(unknownCap.body.type).toBe('urn:ietf:params:jmap:error:unknownCapability')
    const notRequest = await s.api('x' as never)
    expect(notRequest.body.type).toBe('urn:ietf:params:jmap:error:notRequest')
  })

  it('returns method errors per call and keeps going', async () => {
    const s = await setup()
    const { body } = await s.api([
      ['Email/frobnicate', {}, 'a'],
      ['Mailbox/get', { accountId: 'someone-else' }, 'b'],
      ['Core/echo', { hello: true }, 'c'],
      [
        'Email/get',
        { accountId: s.account.id, '#ids': { resultOf: 'zz', name: 'Email/query', path: '/ids' } },
        'd',
      ],
    ])
    expect(body.methodResponses).toEqual([
      ['error', expect.objectContaining({ type: 'unknownMethod' }), 'a'],
      ['error', expect.objectContaining({ type: 'accountNotFound' }), 'b'],
      ['Core/echo', { hello: true }, 'c'],
      ['error', expect.objectContaining({ type: 'invalidResultReference' }), 'd'],
    ])
    expect(typeof body.sessionState).toBe('string')
    // Mail methods need the mail capability in "using".
    const coreOnly = await s.api(
      [['Mailbox/get', { accountId: s.account.id }, 'x']],
      ['urn:ietf:params:jmap:core'],
    )
    expect(coreOnly.body.methodResponses[0][1].type).toBe('unknownMethod')
  })
})

describe('JMAP mail', () => {
  it('lists mailboxes with counts and queries them', async () => {
    const s = await setup()
    await s.deliver(plain('bir'))
    await s.deliver(plain('iki'))
    const [, get] = await s.call('Mailbox/get', { ids: null })
    expect(get.list.map((m: { role: string }) => m.role)).toEqual([
      'inbox',
      'drafts',
      'sent',
      'junk',
      'trash',
      'archive',
    ])
    const inbox = get.list[0]
    expect(inbox).toMatchObject({ name: 'Inbox', totalEmails: 2, unreadEmails: 2, totalThreads: 2 })
    expect(inbox.myRights.mayDelete).toBe(true)

    const [, q] = await s.call('Mailbox/query', { filter: { role: 'junk' } })
    expect(q.ids).toHaveLength(1)
    const [, onlyNames] = await s.call('Mailbox/get', {
      ids: [inbox.id, 'nope'],
      properties: ['name'],
    })
    expect(onlyNames.list).toEqual([{ id: inbox.id, name: 'Inbox' }])
    expect(onlyNames.notFound).toEqual(['nope'])
  })

  it('queries the inbox and gets full emails through a back-reference', async () => {
    const s = await setup()
    const msg = await s.deliver(MULTIPART)
    const [, boxes] = await s.call('Mailbox/query', { filter: { role: 'inbox' } })
    const { body } = await s.api([
      [
        'Email/query',
        { accountId: s.account.id, filter: { inMailbox: boxes.ids[0] }, calculateTotal: true },
        'q',
      ],
      [
        'Email/get',
        {
          accountId: s.account.id,
          '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
          properties: [
            'subject',
            'from',
            'sender',
            'messageId',
            'sentAt',
            'mailboxIds',
            'keywords',
            'hasAttachment',
            'textBody',
            'htmlBody',
            'attachments',
            'bodyValues',
            'header:List-Post:asURLs',
            'header:Subject',
          ],
          fetchAllBodyValues: true,
        },
        'g',
      ],
    ])
    const [[, query], [, get]] = body.methodResponses
    expect(query).toMatchObject({ ids: [msg.id], total: 1, position: 0 })
    const email = get.list[0]
    expect(email).toMatchObject({
      id: msg.id,
      subject: 'Günaydın',
      from: [{ name: 'Ayşe', email: 'ayse@example.com' }],
      sender: [{ name: 'Liste', email: 'list@example.com' }],
      messageId: ['first@example.com'],
      sentAt: '2026-12-15T07:00:00Z',
      mailboxIds: { [boxes.ids[0]]: true },
      keywords: {},
      hasAttachment: true,
      'header:List-Post:asURLs': ['mailto:list@example.com'],
      'header:Subject': ' =?iso-8859-9?q?G=FCnayd=FDn?=',
    })
    expect(email.textBody).toEqual([
      expect.objectContaining({ partId: '1', type: 'text/plain', charset: 'iso-8859-9' }),
    ])
    expect(email.htmlBody[0]).toMatchObject({ partId: '2', type: 'text/html' })
    expect(email.attachments[0]).toMatchObject({
      partId: '3',
      name: 'fatura.pdf',
      type: 'application/pdf',
      disposition: 'attachment',
      size: 13,
    })
    expect(email.bodyValues['1']).toEqual({
      value: 'Günaydın Ali, nasılsın?',
      isEncodingProblem: false,
      isTruncated: false,
    })
    expect(email.bodyValues['2'].value).toContain('<b>Ali</b>')

    // Truncation keeps whole UTF-8 characters.
    const [, small] = await s.call('Email/get', {
      ids: [msg.id],
      properties: ['bodyValues'],
      fetchTextBodyValues: true,
      maxBodyValueBytes: 2,
    })
    expect(small.list[0].bodyValues['1']).toMatchObject({ value: 'G', isTruncated: true })
  })

  it('downloads the message and its parts, only for the owner', async () => {
    const s = await setup()
    const other = await setup('other', 'veli')
    const msg = await s.deliver(MULTIPART)
    const [, get] = await s.call('Email/get', {
      ids: [msg.id],
      properties: ['blobId', 'attachments'],
    })
    const { blobId, attachments } = get.list[0]
    const part = await t.request(
      'GET',
      `/jmap/download/${s.account.id}/${attachments[0].blobId}/fatura.pdf?accept=application/pdf`,
      { headers: { authorization: s.auth } },
    )
    expect(part.status).toBe(200)
    expect(part.headers.get('content-type')).toBe('application/pdf')
    expect(part.headers.get('content-disposition')).toBe("inline; filename*=UTF-8''fatura.pdf")
    expect(await part.text()).toBe('%PDF-1.4 test')

    const whole = await t.request(
      'GET',
      `/jmap/download/${s.account.id}/${blobId}/m.eml?accept=text/html`,
      {
        headers: { authorization: s.auth },
      },
    )
    expect(whole.headers.get('content-disposition')).toMatch(/^attachment;/)
    expect(await whole.text()).toContain('Content-Type: multipart/mixed')

    const stolen = await t.request('GET', `/jmap/download/${other.account.id}/${blobId}/m.eml`, {
      headers: { authorization: other.auth },
    })
    expect(stolen.status).toBe(404)
    const [, cross] = await other.call('Email/get', { ids: [msg.id], properties: ['subject'] })
    expect(cross).toMatchObject({ list: [], notFound: [msg.id] })
  })

  it('groups replies into threads and filters, sorts and pages queries', async () => {
    const s = await setup()
    const first = await s.deliver(plain('elma', 'Message-ID: <a1@example.com>\r\n'))
    const reply = await s.deliver(plain('Re: elma', 'In-Reply-To: <a1@example.com>\r\n'))
    const other = await s.deliver(plain('armut'))
    await t.request('PATCH', `/v1/accounts/${s.account.id}/messages/${other.id}`, {
      token: s.key,
      body: { keywords: ['$seen'] },
    })

    const [, threadQuery] = await s.call('Email/get', { ids: [first.id], properties: ['threadId'] })
    const [, thread] = await s.call('Thread/get', { ids: [threadQuery.list[0].threadId, 'nope'] })
    expect(thread.list).toEqual([
      { id: threadQuery.list[0].threadId, emailIds: [first.id, reply.id] },
    ])
    expect(thread.notFound).toEqual(['nope'])

    const ids = async (args: Record<string, unknown>) => (await s.call('Email/query', args))[1]
    expect((await ids({ filter: { hasKeyword: '$seen' } })).ids).toEqual([other.id])
    expect((await ids({ filter: { notKeyword: '$seen' } })).ids).toEqual([reply.id, first.id])
    expect((await ids({ filter: { subject: 'ELMA' } })).ids).toHaveLength(2)
    expect((await ids({ filter: { text: 'armut' } })).ids).toEqual([other.id])
    expect(
      (await ids({ filter: { operator: 'NOT', conditions: [{ subject: 'elma' }] } })).ids,
    ).toEqual([other.id])
    expect((await ids({ collapseThreads: true })).ids).toEqual([other.id, reply.id])
    expect((await ids({ sort: [{ property: 'subject', isAscending: true }] })).ids).toEqual([
      other.id,
      first.id,
      reply.id,
    ])
    const page = await ids({ position: 1, limit: 1, calculateTotal: true })
    expect(page).toMatchObject({ ids: [reply.id], position: 1, total: 3 })
    expect((await ids({ anchor: reply.id, anchorOffset: 1 })).ids).toEqual([first.id])
    const [name, err] = await s.call('Email/query', { filter: { header: ['X-Foo'] } })
    expect([name, err.type]).toEqual(['error', 'unsupportedFilter'])
  })
})

describe('SearchSnippet/get', () => {
  it('highlights search words in subject and preview, escaping HTML', async () => {
    const s = await setup()
    const a = await s.deliver(plain('Fatura <ekim>'))
    const b = await s.deliver(plain('Toplantı notları'))
    const [name, res] = await s.call('SearchSnippet/get', {
      filter: { operator: 'AND', conditions: [{ text: 'fatura' }, { inMailbox: 'x' }] },
      emailIds: [a.id, b.id, 'missing-id'],
    })
    expect(name).toBe('SearchSnippet/get')
    expect(res.notFound).toEqual(['missing-id'])
    expect(res.list).toEqual([
      {
        emailId: a.id,
        subject: '<mark>Fatura</mark> &lt;ekim&gt;',
        preview: 'Merhaba <mark>Fatura</mark> &lt;ekim&gt;',
      },
      { emailId: b.id, subject: null, preview: null },
    ])
  })

  it('does not highlight words under NOT', async () => {
    const s = await setup()
    const a = await s.deliver(plain('Fatura'))
    const [, res] = await s.call('SearchSnippet/get', {
      filter: { operator: 'NOT', conditions: [{ text: 'fatura' }] },
      emailIds: [a.id],
    })
    expect(res.list[0].subject).toBeNull()
  })
})
