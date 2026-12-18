import { eq } from 'drizzle-orm'
import { simpleParser } from 'mailparser'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { magicLinks, outboundMessages, passes } from '../src/db/schema.js'
import { APP_FEATURES } from '../src/lib/features.js'
import { PassService } from '../src/services/passes.js'
import { setupTestApp, type TestResponse } from './helpers.js'

const BASE = 'mail.example.test'
let t: Awaited<ReturnType<typeof setupTestApp>>
beforeAll(async () => {
  t = await setupTestApp()
})
beforeEach(() => t.reset())
afterAll(() => t.close())

// Default features: everything but the opt-in catch_all.
const allOn = Object.fromEntries(APP_FEATURES.map((f) => [f, f !== 'catch_all']))
const cookieOf = (res: Response) => (res.headers.get('set-cookie') ?? '').split(';')[0] ?? ''

const form = (path: string, fields: Record<string, string>) =>
  t.app.request(path, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-forwarded-for': '198.51.100.7',
    },
    body: new URLSearchParams(fields).toString(),
  })

async function createPass(body: Record<string, unknown> = {}) {
  const res = await t.admin('POST', '/admin/passes', {
    note: 'Ali',
    max_apps: 2,
    features: { ...allOn, webhooks: false },
    max_daily_send_limit: 100,
    max_accounts: 5,
    base_domain_access: false,
    ...body,
  })
  expect(res.status).toBe(201)
  return (await res.json()) as { pass: { id: string }; code: string }
}

/** Binds the code and returns a function that calls the guest API with the session. */
async function guestLogin(code: string, email = 'ali@example.org') {
  const res = await form('/console/login/pass', { code, email })
  expect(res.status).toBe(302)
  const cookie = cookieOf(res)
  return async (method: string, path: string, body?: unknown): Promise<TestResponse> =>
    t.app.request(`/console/api${path}`, {
      method,
      headers: {
        cookie,
        'x-biramail-ui': '1',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    })
}

describe('developer passes', () => {
  it('creates a pass with a one-time code and lists it', async () => {
    const { pass, code } = await createPass()
    expect(code).toMatch(/^BIRA(-[A-Z2-9]{4}){4}$/)
    const list = await (await t.admin('GET', '/admin/passes')).json()
    expect(list.passes).toHaveLength(1)
    expect(list.passes[0]).toMatchObject({
      id: pass.id,
      email: null,
      max_apps: 2,
      apps: 0,
      usable: true,
      features: { ...allOn, webhooks: false },
    })
    expect(JSON.stringify(list)).not.toContain(code)
  })

  it('binds the code to an email on first login and refuses it afterwards', async () => {
    const { code } = await createPass()
    const bad = await form('/console/login/pass', { code: 'BIRA-AAAA', email: 'x@example.org' })
    expect(bad.status).toBe(401)

    // Case and spacing do not matter.
    const guest = await guestLogin(code.toLowerCase().replaceAll('-', ' '))
    const me = await (await guest('GET', '/me')).json()
    expect(me).toMatchObject({ role: 'guest', pass: { email: 'ali@example.org', apps: 0 } })

    const again = await form('/console/login/pass', { code, email: 'ali@example.org' })
    expect(again.status).toBe(401)
    expect(await again.text()).toContain('zaten kullanıldı')
  })

  it('gives guests no admin access', async () => {
    const { code } = await createPass()
    const res = await form('/console/login/pass', { code, email: 'ali@example.org' })
    const cookie = cookieOf(res)
    expect(cookie).toMatch(/^biramail_guest=/)
    const admin = await t.app.request('/admin/apps', { headers: { cookie, 'x-biramail-ui': '1' } })
    expect(admin.status).toBe(401)
    // Without the panel header the cookie does nothing (CSRF).
    expect((await t.app.request('/console/api/apps', { headers: { cookie } })).status).toBe(401)
  })

  it('lets the guest set up apps only within the pass ceilings', async () => {
    const { code } = await createPass()
    const guest = await guestLogin(code)

    const options = await (await guest('GET', '/setup/options')).json()
    expect(options.ceilings).toMatchObject({ max_daily_send_limit: 100, max_apps: 2 })

    const over = await guest('POST', '/setup', { slug: 'aliapp', name: 'A', daily_send_limit: 500 })
    expect(over.status).toBe(422)
    const hook = await guest('POST', '/setup', {
      slug: 'aliapp',
      name: 'A',
      webhook: { url: 'https://a.example.org/h', events: ['email.delivered'] },
    })
    expect(hook.status).toBe(422)
    const base = await guest('POST', '/setup', {
      slug: 'aliapp',
      name: 'A',
      base_addresses: ['ali'],
    })
    expect(base.status).toBe(422)

    const ok = await guest('POST', '/setup', { slug: 'aliapp', name: 'A' })
    expect(ok.status).toBe(201)
    const { app, api_key } = await ok.json()
    expect(app).toMatchObject({
      mail_domain: `aliapp.${BASE}`,
      daily_send_limit: 100,
      max_accounts: 5,
      features: { ...allOn, webhooks: false },
    })
    expect(app.owner_pass_id).toBeTruthy()

    // The key works on the API.
    const acc = await t.request('POST', '/v1/accounts', {
      token: api_key.key,
      body: { local_part: 'destek' },
    })
    expect(acc.status).toBe(201)

    await guest('POST', '/setup', { slug: 'aliapp2', name: 'A2' })
    const third = await guest('POST', '/setup', { slug: 'aliapp3', name: 'A3' })
    expect(third.status).toBe(403)
    expect((await third.json()).error.code).toBe('app_limit_reached')
  })

  it('shows the guest only its own apps', async () => {
    const admins = await t.appWithKey('adminapp')
    const { code } = await createPass()
    const guest = await guestLogin(code)
    const { app } = await (await guest('POST', '/setup', { slug: 'aliapp', name: 'A' })).json()

    const list = await (await guest('GET', '/apps')).json()
    expect(list.apps.map((a: { slug: string }) => a.slug)).toEqual(['aliapp'])
    expect((await guest('GET', `/apps/${admins.app.id}`)).status).toBe(404)
    expect((await guest('GET', `/apps/${admins.app.id}/v1/accounts`)).status).toBe(404)
    expect((await guest('GET', `/apps/${admins.app.id}/keys`)).status).toBe(404)

    const created = await guest('POST', `/apps/${app.id}/v1/accounts`, { local_part: 'ali' })
    expect(created.status).toBe(201)
    const keys = await (await guest('GET', `/apps/${app.id}/keys`)).json()
    expect(keys.api_keys).toHaveLength(1)

    // Edits stay within the ceilings.
    expect((await guest('PATCH', `/apps/${app.id}`, { daily_send_limit: 101 })).status).toBe(422)
    expect((await guest('PATCH', `/apps/${app.id}`, { features: { webhooks: true } })).status).toBe(
      422,
    )
    expect((await guest('PATCH', `/apps/${app.id}`, { max_accounts: null })).status).toBe(422)
    const patched = await guest('PATCH', `/apps/${app.id}`, { daily_send_limit: 50, name: 'B' })
    expect((await patched.json()).app).toMatchObject({ daily_send_limit: 50, name: 'B' })
  })

  it('pulls apps down to lowered ceilings and suspends them with the pass', async () => {
    const { pass, code } = await createPass()
    const guest = await guestLogin(code)
    const { app, api_key } = await (
      await guest('POST', '/setup', { slug: 'aliapp', name: 'A' })
    ).json()

    await t.admin('PATCH', `/admin/passes/${pass.id}`, {
      max_daily_send_limit: 20,
      max_accounts: 1,
      features: { templates: false },
    })
    const lowered = (await (await t.admin('GET', `/admin/apps/${app.id}`)).json()).app
    expect(lowered).toMatchObject({ daily_send_limit: 20, max_accounts: 1 })
    expect(lowered.features.templates).toBe(false)

    const send = () =>
      t.request('POST', '/v1/emails', {
        token: api_key.key,
        body: { from: `x@${app.mail_domain}`, to: 'a@example.org', subject: 's', text: 't' },
      })
    expect((await send()).status).toBe(200)

    await t.admin('PATCH', `/admin/passes/${pass.id}`, { status: 'suspended' })
    expect((await send()).status).toBe(403)
    expect((await guest('GET', '/apps')).status).toBe(401)
    const detail = await (await t.admin('GET', `/admin/passes/${pass.id}`)).json()
    expect(detail.apps[0]).toMatchObject({ status: 'suspended', suspended_by_pass: true })

    await t.admin('PATCH', `/admin/passes/${pass.id}`, { status: 'active' })
    expect((await send()).status).toBe(200)
    expect((await guest('GET', '/apps')).status).toBe(200)
  })

  it('leaves an app the admin suspended alone when the pass comes back', async () => {
    const { pass, code } = await createPass()
    const guest = await guestLogin(code)
    const { app } = await (await guest('POST', '/setup', { slug: 'aliapp', name: 'A' })).json()
    await t.admin('PATCH', `/admin/apps/${app.id}`, { status: 'suspended' })
    await t.admin('PATCH', `/admin/passes/${pass.id}`, { status: 'revoked' })
    await t.admin('PATCH', `/admin/passes/${pass.id}`, { status: 'active' })
    expect((await (await t.admin('GET', `/admin/apps/${app.id}`)).json()).app.status).toBe(
      'suspended',
    )
  })

  it('suspends the apps of expired passes', async () => {
    const { pass, code } = await createPass()
    const guest = await guestLogin(code)
    const { app } = await (await guest('POST', '/setup', { slug: 'aliapp', name: 'A' })).json()
    await t.db
      .update(passes)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(passes.id, pass.id))
    expect(await new PassService(t.db).sweepExpired()).toBe(1)
    expect((await (await t.admin('GET', `/admin/apps/${app.id}`)).json()).app.status).toBe(
      'suspended',
    )
    expect((await guest('GET', '/apps')).status).toBe(401)
  })

  it('mails a login link to the bound email and signs in with it', async () => {
    await t.admin('POST', '/admin/apps', { slug: 'bira', name: 'bira' })
    const { code } = await createPass()
    await guestLogin(code, 'ali@example.org')

    const unknown = await form('/console/login/email', { email: 'nobody@example.org' })
    expect(unknown.status).toBe(200)
    expect(await t.db.select().from(magicLinks)).toHaveLength(0)

    const sent = await form('/console/login/email', { email: 'Ali@Example.org' })
    expect(sent.status).toBe(200)
    const [link] = await t.db.select().from(magicLinks)
    const [m] = await t.db
      .select()
      .from(outboundMessages)
      .where(eq(outboundMessages.id, link?.emailId ?? ''))
    const parsed = await simpleParser((await t.blobs.get(m?.blobId ?? '')) ?? Buffer.alloc(0))
    const token = /token=([\w-]+)/.exec(parsed.text ?? '')?.[1] ?? ''
    expect(parsed.text).toContain('/console/login/verify?token=')

    const ok = await t.app.request(`/console/login/verify?token=${token}`)
    expect(ok.status).toBe(302)
    const cookie = cookieOf(ok)
    const who = await t.app.request('/console/whoami', { headers: { cookie } })
    expect(await who.json()).toEqual({ role: 'guest' })

    const reused = await t.app.request(`/console/login/verify?token=${token}`)
    expect(reused.status).toBe(401)
  })
})
