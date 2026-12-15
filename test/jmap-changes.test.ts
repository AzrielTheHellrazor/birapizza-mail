import { count, eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { jmapChanges } from '../src/db/schema.js'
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

const mail = (subject: string, extra = '') =>
  `From: veli@example.com\r\nTo: ali@shop.mail.example.test\r\nSubject: ${subject}\r\n${extra}\r\nselam\r\n`

describe('JMAP change tracking', () => {
  it('reports created, updated and destroyed emails, threads and mailbox counts', async () => {
    const s = await jmapAccount(t)
    const state = async (type: string) =>
      (await s.call(`${type}/get`, { ids: [] }))[1].state as string
    const [, boxes] = await s.call('Mailbox/get', { ids: null, properties: ['role'] })
    const inbox = boxes.list.find((b: { role: string }) => b.role === 'inbox').id
    const start = {
      email: await state('Email'),
      thread: await state('Thread'),
      mailbox: await state('Mailbox'),
    }
    expect(Number(start.mailbox)).toBeGreaterThan(0) // the default mailboxes were created

    const first = await s.deliver(mail('bir', 'Message-ID: <x1@example.com>\r\n'))
    const reply = await s.deliver(mail('Re: bir', 'In-Reply-To: <x1@example.com>\r\n'))

    const [, e1] = await s.call('Email/changes', { sinceState: start.email })
    expect(e1).toMatchObject({
      oldState: start.email,
      created: [first.id, reply.id],
      updated: [],
      destroyed: [],
      hasMoreChanges: false,
    })
    expect(e1.newState).toBe(await state('Email'))

    const [, th] = await s.call('Thread/changes', { sinceState: start.thread })
    expect(th.created).toHaveLength(1)
    expect(th.updated).toEqual([])

    const [, mb] = await s.call('Mailbox/changes', { sinceState: start.mailbox })
    expect(mb).toMatchObject({
      created: [],
      updated: [inbox],
      updatedProperties: expect.arrayContaining(['unreadEmails']),
    })

    // Marking as read changes the email and the inbox counts.
    await t.request('PATCH', `/v1/accounts/${s.account.id}/messages/${first.id}`, {
      token: s.key,
      body: { keywords: ['$seen'] },
    })
    const [, e2] = await s.call('Email/changes', { sinceState: e1.newState })
    expect(e2).toMatchObject({ created: [], updated: [first.id], destroyed: [] })
    const [, mb2] = await s.call('Mailbox/changes', { sinceState: mb.newState })
    expect(mb2.updated).toEqual([inbox])

    // Deleting removes the email; the thread still has the reply.
    await t.request('DELETE', `/v1/accounts/${s.account.id}/messages/${first.id}`, { token: s.key })
    const [, e3] = await s.call('Email/changes', { sinceState: e2.newState })
    expect(e3).toMatchObject({ created: [], updated: [], destroyed: [first.id] })
    const [, th2] = await s.call('Thread/changes', { sinceState: th.newState })
    expect(th2).toMatchObject({ updated: th.created, destroyed: [] })

    // Created and destroyed within the range: not reported at all.
    const [, e4] = await s.call('Email/changes', { sinceState: start.email })
    expect(e4).toMatchObject({ created: [reply.id], updated: [], destroyed: [] })
  })

  it('pages with maxChanges and rejects unknown states', async () => {
    const s = await jmapAccount(t)
    const [, before] = await s.call('Email/get', { ids: [] })
    for (const n of [1, 2, 3]) await s.deliver(mail(`m${n}`))
    const [, page1] = await s.call('Email/changes', { sinceState: before.state, maxChanges: 2 })
    expect(page1.created).toHaveLength(2)
    expect(page1.hasMoreChanges).toBe(true)
    const [, page2] = await s.call('Email/changes', { sinceState: page1.newState, maxChanges: 2 })
    expect(page2.created).toHaveLength(1)
    expect(page2.hasMoreChanges).toBe(false)

    for (const bad of ['abc', '999999999']) {
      const [name, err] = await s.call('Email/changes', { sinceState: bad })
      expect([name, err.type]).toEqual(['error', 'cannotCalculateChanges'])
    }
    const [name, err] = await s.call('Email/queryChanges', { sinceQueryState: '1' })
    expect([name, err.type]).toEqual(['error', 'cannotCalculateChanges'])
  })

  it('keeps accounts apart and forgets deleted accounts', async () => {
    const a = await jmapAccount(t)
    const b = await jmapAccount(t, 'other', 'veli')
    await a.deliver(mail('a'))
    const [, bState] = await b.call('Email/get', { ids: [] })
    expect(bState.state).toBe('0')
    await t.request('DELETE', `/v1/accounts/${a.account.id}`, { token: a.key })
    const left = await t.db
      .select({ n: count() })
      .from(jmapChanges)
      .where(eq(jmapChanges.accountId, a.account.id))
    expect(left[0]?.n).toBe(0)
  })
})
