import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { emailEvents, outboundMessages, webhookDeliveries } from '../src/db/schema.js'
import { addTracking, looksLikeMachine, TrackingTokens } from '../src/tracking/tracking.js'
import { setupTestApp } from './helpers.js'

let t: Awaited<ReturnType<typeof setupTestApp>>
beforeAll(async () => {
  t = await setupTestApp()
})
beforeEach(() => t.reset())
afterAll(() => t.close())

const DOMAIN = 'shop.mail.example.test'
const HTML =
  '<html><body><p>Merhaba</p><a href="https://shop.example/urun?a=1&amp;b=2">Ürün</a> ' +
  '<a href="mailto:x@y.z">yaz</a> <a data-no-track href="https://gizli.example">gizli</a></body></html>'

async function setup() {
  const a = await t.appWithKey('shop')
  const send = (body: Record<string, unknown>) =>
    t.request('POST', '/v1/emails', {
      token: a.key,
      body: { from: `hello@${DOMAIN}`, to: 'ayse@example.com', subject: 'Kampanya', ...body },
    })
  const hook = await t.request('POST', '/v1/webhooks', {
    token: a.key,
    body: { url: 'https://hooks.example/x', events: ['email.opened', 'email.clicked'] },
  })
  expect(hook.status).toBe(201)
  return { ...a, send }
}

/** The HTML part of the queued message, quoted-printable soft breaks removed. */
async function queuedHtml(id: string) {
  const [m] = await t.db.select().from(outboundMessages).where(eq(outboundMessages.id, id))
  const raw = (await t.blobs.get(m?.blobId as string))?.toString() ?? ''
  return raw.replace(/=\r\n/g, '').replace(/=3D/g, '=')
}

const linksIn = (html: string) => [
  ...html.matchAll(/https?:\/\/[^"'\s<>]+\/t\/(o|c)\/([^"'\s<>]+)/g),
]

describe('tracking helpers', () => {
  const tokens = new TrackingTokens('secret')

  it('rewrites http links, skips mailto and data-no-track, adds the pixel before </body>', () => {
    const out = addTracking(HTML, {
      messageId: 'm1',
      recipient: 'a@b.c',
      opens: true,
      clicks: true,
      tokens,
      baseUrl: 'https://api.test/',
    })
    const clicks = [...out.matchAll(/href="https:\/\/api\.test\/t\/c\/([^"]+)"/g)]
    expect(clicks).toHaveLength(1)
    expect(tokens.verify(clicks[0]?.[1] as string)).toEqual({
      kind: 'c',
      messageId: 'm1',
      recipient: 'a@b.c',
      url: 'https://shop.example/urun?a=1&b=2',
    })
    expect(out).toContain('href="mailto:x@y.z"')
    expect(out).toContain('href="https://gizli.example"')
    expect(out).toMatch(/<img src="https:\/\/api\.test\/t\/o\/[^"]+"[^>]*\/><\/body>/)
  })

  it('rejects tampered tokens and flags machines', () => {
    const tok = tokens.create({ kind: 'c', messageId: 'm', recipient: '*', url: 'https://a.b' })
    expect(tokens.verify(`${tok}x`)).toBeNull()
    expect(new TrackingTokens('other').verify(tok)).toBeNull()
    expect(looksLikeMachine('Mozilla/5.0 (Macintosh)', 'GET')).toBe(false)
    expect(looksLikeMachine('Mozilla/5.0 (compatible; Proofpoint)', 'GET')).toBe(true)
    expect(looksLikeMachine(undefined, 'GET')).toBe(true)
    expect(looksLikeMachine('Mozilla/5.0', 'HEAD')).toBe(true)
  })
})

describe('open and click tracking', () => {
  it('is off by default', async () => {
    const s = await setup()
    const res = await s.send({ html: HTML })
    expect(linksIn(await queuedHtml((await res.json()).id))).toHaveLength(0)
  })

  it('tracks opens and clicks per send and records events with webhooks', async () => {
    const s = await setup()
    const res = await s.send({ html: HTML, tracking: { opens: true, clicks: true } })
    expect(res.status).toBe(200)
    const { id } = await res.json()
    const links = linksIn(await queuedHtml(id))
    const open = links.find((l) => l[1] === 'o')?.[2] as string
    const click = links.find((l) => l[1] === 'c')?.[2] as string
    expect(open && click).toBeTruthy()

    const pixel = await t.request('GET', `/t/o/${open}`, {
      headers: { 'user-agent': 'Mozilla/5.0 (iPhone)' },
    })
    expect(pixel.status).toBe(200)
    expect(pixel.headers.get('content-type')).toBe('image/gif')
    const go = await t.request('GET', `/t/c/${click}`, {
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; Barracuda scanner)' },
    })
    expect(go.status).toBe(302)
    expect(go.headers.get('location')).toBe('https://shop.example/urun?a=1&b=2')

    const events = await t.db
      .select({
        type: emailEvents.type,
        recipient: emailEvents.recipient,
        detail: emailEvents.detail,
      })
      .from(emailEvents)
      .where(and(eq(emailEvents.messageId, id)))
    expect(events).toEqual(
      expect.arrayContaining([
        { type: 'opened', recipient: 'ayse@example.com', detail: null },
        {
          type: 'clicked',
          recipient: 'ayse@example.com',
          detail: 'https://shop.example/urun?a=1&b=2',
        },
      ]),
    )
    const hooks = await t.db.select().from(webhookDeliveries)
    const byType = Object.fromEntries(
      hooks.map((h) => [h.eventType, (h.payload as { data: Record<string, unknown> }).data]),
    )
    expect(byType['email.opened']).toMatchObject({ email_id: id, machine: false })
    expect(byType['email.clicked']).toMatchObject({
      email_id: id,
      machine: true,
      link: 'https://shop.example/urun?a=1&b=2',
    })
    const status = await (await t.request('GET', `/v1/emails/${id}`, { token: s.key })).json()
    expect(['opened', 'clicked']).toContain(status.last_event)
  })

  it('follows the app default and never tracks auth templates', async () => {
    const s = await setup()
    const patched = await t.admin('PATCH', `/admin/apps/${s.app.id}`, {
      tracking: { opens: true, clicks: true },
    })
    const pj = await patched.json()
    expect(pj.app?.tracking, JSON.stringify(pj)).toEqual({ opens: true, clicks: true })
    const tracked = await s.send({ html: HTML })
    expect(linksIn(await queuedHtml((await tracked.json()).id)).length).toBeGreaterThan(0)
    const optOut = await s.send({ html: HTML, tracking: { opens: false, clicks: false } })
    expect(linksIn(await queuedHtml((await optOut.json()).id))).toHaveLength(0)

    const auth = await s.send({
      subject: undefined,
      template: { name: 'magic_link', variables: { link: 'https://shop.example/giris?t=abc' } },
      tracking: { opens: true, clicks: true },
    })
    expect(auth.status).toBe(200)
    const html = await queuedHtml((await auth.json()).id)
    expect(linksIn(html)).toHaveLength(0)
    expect(html).toContain('https://shop.example/giris?t=abc')
  })

  it('answers unknown tokens safely', async () => {
    const pixel = await t.request('GET', '/t/o/bozuk.token')
    expect(pixel.status).toBe(200)
    expect((await t.request('GET', '/t/c/bozuk.token')).status).toBe(404)
    expect(await t.db.select().from(emailEvents)).toHaveLength(0)
  })
})
