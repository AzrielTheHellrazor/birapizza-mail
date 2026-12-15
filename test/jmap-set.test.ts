import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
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

const EML =
  'From: Veli <veli@example.com>\r\nTo: ali@shop.mail.example.test\r\nSubject: Arşiv\r\nMessage-ID: <old@example.com>\r\n\r\neski mail\r\n'

async function upload(s: Awaited<ReturnType<typeof jmapAccount>>, data: string, type: string) {
  const res = await t.request('POST', `/jmap/upload/${s.account.id}`, {
    headers: { authorization: s.auth },
    raw: data,
    contentType: type,
  })
  return { status: res.status, body: await res.json() }
}

async function roles(s: Awaited<ReturnType<typeof jmapAccount>>) {
  const [, get] = await s.call('Mailbox/get', { ids: null, properties: ['role', 'name'] })
  return Object.fromEntries(
    get.list.map((m: { role: string | null; name: string; id: string }) => [
      m.role ?? m.name,
      m.id,
    ]),
  ) as Record<string, string>
}

describe('JMAP upload and Email/import', () => {
  it('imports an uploaded message, and only for the uploader', async () => {
    const s = await jmapAccount(t)
    const other = await jmapAccount(t, 'other', 'veli')
    const up = await upload(s, EML, 'message/rfc822')
    expect(up.status).toBe(201)
    expect(up.body).toMatchObject({
      accountId: s.account.id,
      type: 'message/rfc822',
      size: Buffer.byteLength(EML),
    })
    const box = await roles(s)

    const [name, res] = await s.call('Email/import', {
      emails: {
        e1: {
          blobId: up.body.blobId,
          mailboxIds: { [box.archive as string]: true },
          keywords: { $seen: true },
          receivedAt: '2020-01-02T03:04:05Z',
        },
      },
    })
    expect(name).toBe('Email/import')
    const id = res.created.e1.id
    const [, get] = await s.call('Email/get', {
      ids: [id],
      properties: ['subject', 'mailboxIds', 'keywords', 'receivedAt'],
    })
    expect(get.list[0]).toEqual({
      id,
      subject: 'Arşiv',
      mailboxIds: { [box.archive as string]: true },
      keywords: { $seen: true },
      receivedAt: '2020-01-02T03:04:05Z',
    })

    const dl = await t.request('GET', `/jmap/download/${s.account.id}/${up.body.blobId}/x.eml`, {
      headers: { authorization: s.auth },
    })
    expect(await dl.text()).toBe(EML)

    const otherBoxes = await roles(other)
    const [, stolen] = await other.call('Email/import', {
      emails: { x: { blobId: up.body.blobId, mailboxIds: { [otherBoxes.inbox as string]: true } } },
    })
    expect(stolen.notCreated.x.type).toBe('blobNotFound')
    const [, wrongBox] = await s.call('Email/import', {
      emails: { x: { blobId: up.body.blobId, mailboxIds: { [otherBoxes.inbox as string]: true } } },
    })
    expect(wrongBox.notCreated.x).toMatchObject({
      type: 'invalidProperties',
      properties: ['mailboxIds'],
    })
  })
})

describe('JMAP Email/set', () => {
  it('creates a draft with an attachment and reads it back', async () => {
    const s = await jmapAccount(t)
    const box = await roles(s)
    const up = await upload(s, 'merhaba dosya', 'text/plain')
    const [, set] = await s.call('Email/set', {
      create: {
        d1: {
          mailboxIds: { [box.drafts as string]: true },
          keywords: { $draft: true },
          from: [{ name: 'Ali', email: 'ali@shop.mail.example.test' }],
          to: [{ name: null, email: 'veli@example.com' }],
          bcc: [{ email: 'gizli@example.com' }],
          subject: 'Taslak',
          inReplyTo: ['old@example.com'],
          'header:X-Priority:asText': '1',
          textBody: [{ partId: 'a', type: 'text/plain' }],
          htmlBody: [{ partId: 'b', type: 'text/html' }],
          bodyValues: { a: { value: 'Selam Veli' }, b: { value: '<p>Selam <b>Veli</b></p>' } },
          attachments: [{ blobId: up.body.blobId, type: 'text/plain', name: 'not.txt' }],
        },
      },
    })
    expect(set.notCreated).toBeNull()
    const id = set.created.d1.id
    expect(set.created.d1).toMatchObject({
      blobId: expect.any(String),
      threadId: expect.any(String),
    })
    const [, get] = await s.call('Email/get', {
      ids: [id],
      properties: [
        'subject',
        'from',
        'bcc',
        'inReplyTo',
        'keywords',
        'textBody',
        'attachments',
        'bodyValues',
        'header:X-Priority:asText',
      ],
      fetchTextBodyValues: true,
    })
    const email = get.list[0]
    expect(email).toMatchObject({
      subject: 'Taslak',
      from: [{ name: 'Ali', email: 'ali@shop.mail.example.test' }],
      bcc: [{ email: 'gizli@example.com' }],
      inReplyTo: ['old@example.com'],
      keywords: { $draft: true },
      'header:X-Priority:asText': '1',
    })
    expect(Object.values(email.bodyValues)[0]).toMatchObject({ value: 'Selam Veli' })
    expect(email.attachments).toEqual([
      expect.objectContaining({ name: 'not.txt', type: 'text/plain' }),
    ])
    const att = await t.request(
      'GET',
      `/jmap/download/${s.account.id}/${email.attachments[0].blobId}/not.txt?accept=text/plain`,
      { headers: { authorization: s.auth } },
    )
    expect(await att.text()).toBe('merhaba dosya')

    const [, bad] = await s.call('Email/set', {
      create: {
        x: { mailboxIds: {}, subject: 'boş' },
        y: { mailboxIds: { [box.drafts as string]: true }, id: 'nope' },
        z: {
          mailboxIds: { [box.drafts as string]: true },
          attachments: [{ blobId: 'a'.repeat(64) }],
        },
      },
    })
    expect(bad.notCreated.x).toMatchObject({
      type: 'invalidProperties',
      properties: ['mailboxIds'],
    })
    expect(bad.notCreated.y).toMatchObject({ type: 'invalidProperties', properties: ['id'] })
    expect(bad.notCreated.z.type).toBe('blobNotFound')
  })

  it('patches keywords and mailboxes, moving into a mailbox created in the same request', async () => {
    const s = await jmapAccount(t)
    const box = await roles(s)
    const msg = await s.deliver(EML)
    const [, before] = await s.call('Email/get', { ids: [], properties: [] })
    const { body } = await s.api([
      ['Mailbox/set', { accountId: s.account.id, create: { proj: { name: 'Projeler' } } }, 'm'],
      [
        'Email/set',
        {
          accountId: s.account.id,
          ifInState: before.state,
          update: {
            [msg.id]: {
              'keywords/$seen': true,
              'keywords/$flagged': true,
              [`mailboxIds/${box.inbox}`]: null,
              'mailboxIds/#proj': true,
            },
          },
        },
        'e',
      ],
    ])
    const [[, mset], [, eset]] = body.methodResponses
    expect(eset.updated).toEqual({ [msg.id]: null })
    const [, get] = await s.call('Email/get', {
      ids: [msg.id],
      properties: ['keywords', 'mailboxIds'],
    })
    expect(get.list[0]).toMatchObject({
      keywords: { $seen: true, $flagged: true },
      mailboxIds: { [mset.created.proj.id]: true },
    })
    const [, changes] = await s.call('Email/changes', { sinceState: before.state })
    expect(changes.updated).toEqual([msg.id])

    const [, stale] = await s.call('Email/set', { ifInState: before.state, destroy: [msg.id] })
    expect(stale.type).toBe('stateMismatch')

    const [, errs] = await s.call('Email/set', {
      update: {
        [msg.id]: { subject: 'x' },
        nope: { 'keywords/$seen': true },
      },
    })
    expect(errs.notUpdated[msg.id]).toMatchObject({
      type: 'invalidProperties',
      properties: ['subject'],
    })
    expect(errs.notUpdated.nope.type).toBe('notFound')
    const [, empty] = await s.call('Email/set', {
      update: { [msg.id]: { mailboxIds: {} } },
    })
    expect(empty.notUpdated[msg.id].type).toBe('invalidProperties')

    const [, del] = await s.call('Email/set', { destroy: [msg.id, msg.id] })
    expect(del.destroyed).toEqual([msg.id])
    expect(del.notDestroyed[msg.id].type).toBe('notFound')
  })
})

describe('JMAP Mailbox/set', () => {
  it('creates, renames, nests and destroys mailboxes with the RFC errors', async () => {
    const s = await jmapAccount(t)
    const box = await roles(s)
    const [, created] = await s.call('Mailbox/set', {
      create: {
        a: { name: 'İş', sortOrder: 5 },
        b: { name: 'Müşteriler', parentId: '#a' },
        dup: { name: 'İş' },
        role: { name: 'Gelen 2', role: 'inbox' },
        bad: { name: 'x', totalEmails: 3 },
      },
    })
    expect(created.created.a).toMatchObject({
      id: expect.any(String),
      totalEmails: 0,
      sortOrder: 5,
    })
    expect(created.notCreated.dup).toMatchObject({
      type: 'invalidProperties',
      properties: ['name'],
    })
    expect(created.notCreated.role).toMatchObject({
      type: 'invalidProperties',
      properties: ['role'],
    })
    expect(created.notCreated.bad).toMatchObject({ properties: ['totalEmails'] })
    const a = created.created.a.id
    const b = created.created.b.id

    const [, upd] = await s.call('Mailbox/set', {
      update: {
        [a]: { name: 'İşler', parentId: b },
        [b]: { name: 'Müşteri' },
        [box.inbox as string]: { role: null },
      },
    })
    expect(upd.notUpdated[a]).toMatchObject({ type: 'invalidProperties', properties: ['parentId'] })
    expect(upd.updated).toEqual({ [b]: null })
    expect(upd.notUpdated[box.inbox as string].type).toBe('forbidden')

    const msg = await s.deliver(EML)
    await s.call('Email/set', { update: { [msg.id]: { mailboxIds: { [b]: true } } } })
    const [, d1] = await s.call('Mailbox/set', { destroy: [a, b, box.inbox] })
    expect(d1.notDestroyed[a].type).toBe('mailboxHasChild')
    expect(d1.notDestroyed[b].type).toBe('mailboxHasEmail')
    expect(d1.notDestroyed[box.inbox as string].type).toBe('forbidden')

    const [, d2] = await s.call('Mailbox/set', { destroy: [b, a], onDestroyRemoveEmails: true })
    expect(d2.destroyed).toEqual([b, a])
    const [, gone] = await s.call('Email/get', { ids: [msg.id], properties: [] })
    expect(gone.notFound).toEqual([msg.id])
  })
})
