import { eq } from 'drizzle-orm'
import { simpleParser } from 'mailparser'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { magicLinks, outboundMessages, outboundRecipients } from '../src/db/schema.js'
import { setupTestApp } from './helpers.js'

let t: Awaited<ReturnType<typeof setupTestApp>>
beforeAll(async () => {
  t = await setupTestApp()
})
beforeEach(() => t.reset())
afterAll(() => t.close())

const create = (key: string, body: Record<string, unknown>) =>
  t.request('POST', '/v1/magic-links', {
    token: key,
    body: { email: 'user@example.com', redirect_url: 'https://app.example.com/auth', ...body },
  })
const verify = (key: string, token: string) =>
  t.request('POST', '/v1/magic-links/verify', { token: key, body: { token } })

/** The mail that carried a link, parsed. */
async function sentMail(emailId: string) {
  const [m] = await t.db.select().from(outboundMessages).where(eq(outboundMessages.id, emailId))
  const raw = await t.blobs.get(m?.blobId ?? '')
  const parsed = await simpleParser(raw ?? Buffer.alloc(0))
  const token = /token=([\w-]+)/.exec(parsed.text ?? '')?.[1] ?? ''
  return { message: m, parsed, token }
}

describe('magic links', () => {
  it('mails a single-use link and verifies it once', async () => {
    const shop = await t.appWithKey('shop')
    const res = await create(shop.key, { email: 'User@Example.com', metadata: { user_id: 42 } })
    expect(res.status).toBe(201)
    const { magic_link: link } = await res.json()
    expect(link).toMatchObject({ email: 'user@example.com', used_at: null })

    const { message, parsed, token } = await sentMail(link.email_id)
    expect(message?.mailFrom).toBe('no-reply@shop.mail.example.test')
    expect(message?.accountId).toBeNull()
    expect(parsed.subject).toMatch(/: your sign-in link$/)
    expect(parsed.text).toContain(`https://app.example.com/auth?token=${token}`)
    expect(parsed.html).toContain('Sign in')
    expect(token.length).toBeGreaterThan(40)
    const rcpts = await t.db.select().from(outboundRecipients)
    expect(rcpts.map((r) => r.address)).toEqual(['user@example.com'])

    const ok = await verify(shop.key, token)
    expect(ok.status).toBe(200)
    expect((await ok.json()).magic_link).toMatchObject({
      id: link.id,
      email: 'user@example.com',
      metadata: { user_id: 42 },
    })
    expect((await verify(shop.key, token)).status).toBe(401)
  })

  it('does not accept another app’s or an expired token', async () => {
    const shop = await t.appWithKey('shop')
    const blog = await t.appWithKey('blog')
    const { magic_link: link } = await (await create(shop.key, {})).json()
    const { token } = await sentMail(link.email_id)
    expect((await verify(blog.key, token)).status).toBe(401)
    await t.db
      .update(magicLinks)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(magicLinks.id, link.id))
    expect((await verify(shop.key, token)).status).toBe(401)
  })

  it('uses the app’s own template and sender, keeping no copy in Sent', async () => {
    const shop = await t.appWithKey('shop')
    const acc = await (
      await t.request('POST', '/v1/accounts', { token: shop.key, body: { local_part: 'destek' } })
    ).json()
    const res = await create(shop.key, {
      from: 'Destek <destek@shop.mail.example.test>',
      language: 'en',
      subject: 'Welcome back',
      text: 'Go: {{link}}',
      html: '<a href="{{link}}">go</a>',
      redirect_url: 'http://localhost:5173/cb?next=%2Fhome',
    })
    expect(res.status).toBe(201)
    const { magic_link: link } = await res.json()
    const { parsed, token } = await sentMail(link.email_id)
    expect(parsed.subject).toBe('Welcome back')
    expect(parsed.text).toBe(`Go: http://localhost:5173/cb?next=%2Fhome&token=${token}`)
    expect(parsed.html).toContain(`href="http://localhost:5173/cb?next=%2Fhome&amp;token=${token}"`)

    const sent = await (
      await t.request('GET', `/v1/accounts/${acc.account.id}/messages?mailbox=sent`, {
        token: shop.key,
      })
    ).json()
    expect(sent.messages).toEqual([])
  })

  it('validates input', async () => {
    const shop = await t.appWithKey('shop')
    expect((await create(shop.key, { redirect_url: 'http://app.example.com/a' })).status).toBe(400)
    expect(
      (await create(shop.key, { redirect_url: 'https://a.example.com/?token=x' })).status,
    ).toBe(400)
    expect((await create(shop.key, { text: 'no link here' })).status).toBe(400)
    expect((await create(shop.key, { expires_in_minutes: 120 })).status).toBe(400)
    expect((await create(shop.key, { from: 'x@other.example.com' })).status).toBe(422)
  })

  it('limits links per address', async () => {
    const shop = await t.appWithKey('shop')
    for (let i = 0; i < 5; i++) expect((await create(shop.key, {})).status).toBe(201)
    expect((await create(shop.key, {})).status).toBe(429)
    expect((await create(shop.key, { email: 'other@example.com' })).status).toBe(201)
  })
})
