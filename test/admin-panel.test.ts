import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { PANEL_JS } from '../src/admin/assets.js'
import { AdminSessions } from '../src/admin/session.js'
import { outboundMessages, outboundRecipients, suppressions } from '../src/db/schema.js'
import { ADMIN_TOKEN, setupTestApp } from './helpers.js'

let t: Awaited<ReturnType<typeof setupTestApp>>
beforeAll(async () => {
  t = await setupTestApp()
})
beforeEach(() => t.reset())
afterAll(() => t.close())

const login = async (token: string, ip = '203.0.113.9') => {
  const body = new URLSearchParams({ token })
  return t.app.request('/console/login/admin', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': ip },
    body: body.toString(),
  })
}
const cookieOf = (res: Response) => (res.headers.get('set-cookie') ?? '').split(';')[0] ?? ''

describe('admin panel', () => {
  it('panel script is valid JavaScript', () => {
    const file = join(tmpdir(), `panel-${process.pid}.js`)
    writeFileSync(file, PANEL_JS)
    execFileSync(process.execPath, ['--check', file])
    // Raw message downloads must use the role-aware BASE prefix so guest sessions work too.
    expect(PANEL_JS).not.toContain("'/admin/apps/'")
    expect(PANEL_JS).toContain("BASE + '/apps/'")
  })

  it('redirects to login without a session and serves the login page with a CSP', async () => {
    const root = await t.app.request('/')
    expect(root.status).toBe(302)
    expect(root.headers.get('location')).toBe('/console')
    const old = await t.app.request('/admin/ui')
    expect(old.status).toBe(301)
    expect(old.headers.get('location')).toBe('/console')
    const res = await t.app.request('/console')
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/console/login')
    const page = await t.app.request('/console/login')
    expect(page.status).toBe(200)
    expect(page.headers.get('content-security-policy')).toContain("script-src 'self'")
    expect(await page.text()).toContain('name="token"')
  })

  it('logs in with the admin token and uses the cookie for API calls with the panel header', async () => {
    const bad = await login('wrong-token')
    expect(bad.status).toBe(401)
    expect(bad.headers.get('set-cookie')).toBeNull()

    const ok = await login(ADMIN_TOKEN)
    expect(ok.status).toBe(302)
    const setCookie = ok.headers.get('set-cookie') ?? ''
    expect(setCookie).toMatch(/HttpOnly/i)
    expect(setCookie).toMatch(/SameSite=Strict/i)
    expect(setCookie).toMatch(/Path=\/;/)
    expect(setCookie).not.toContain(ADMIN_TOKEN)
    const cookie = cookieOf(ok)

    const page = await t.app.request('/console', { headers: { cookie } })
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('/console/app.js')
    expect(await (await t.app.request('/console/whoami', { headers: { cookie } })).json()).toEqual({
      role: 'admin',
    })

    // Cookie alone (a cross-site form or img) is not enough.
    expect((await t.app.request('/admin/apps', { headers: { cookie } })).status).toBe(401)
    const res = await t.app.request('/admin/apps', { headers: { cookie, 'x-biramail-ui': '1' } })
    expect(res.status).toBe(200)

    const out = await t.app.request('/console/logout', { method: 'POST', headers: { cookie } })
    expect(out.headers.get('set-cookie')).toMatch(/Max-Age=0/)
  })

  it('rejects expired and forged sessions', () => {
    const s = new AdminSessions(ADMIN_TOKEN)
    const v = s.issue(Date.now() - 13 * 3600_000)
    expect(s.verify(v)).toBe(false)
    expect(s.verify(s.issue())).toBe(true)
    expect(new AdminSessions('x'.repeat(40)).verify(s.issue())).toBe(false)
    expect(s.verify('9999999999.forged')).toBe(false)
    expect(s.verify(undefined)).toBe(false)
  })

  it('limits failed logins per IP', async () => {
    for (let i = 0; i < 10; i++) expect((await login('nope', '198.51.100.7')).status).toBe(401)
    expect((await login(ADMIN_TOKEN, '198.51.100.7')).status).toBe(429)
    expect((await login(ADMIN_TOKEN, '198.51.100.8')).status).toBe(302)
  })
})

describe('admin overview API', () => {
  it('summarizes apps, accounts, queue and suppressions, and lists them across apps', async () => {
    const { app, key } = await t.appWithKey('overview-app')
    const acc = await t.request('POST', '/v1/accounts', {
      token: key,
      body: { local_part: 'alice', password: 'correct horse battery' },
    })
    expect(acc.status).toBe(201)
    const [msg] = await t.db
      .insert(outboundMessages)
      .values({
        appId: app.id,
        mailFrom: 'alice@overview-app.mail.example.test',
        blobId: 'x',
        size: 10,
        subject: 'Merhaba',
      })
      .returning()
    if (!msg) throw new Error('insert failed')
    await t.db.insert(outboundRecipients).values([
      { messageId: msg.id, address: 'a@gmail.test', domain: 'gmail.test', status: 'queued' },
      {
        messageId: msg.id,
        address: 'b@yahoo.test',
        domain: 'yahoo.test',
        status: 'bounced',
        lastResponse: '550 no such user',
      },
    ])
    await t.db
      .insert(suppressions)
      .values({ appId: app.id, address: 'b@yahoo.test', reason: 'hard_bounce' })

    const o = await (await t.admin('GET', '/admin/overview')).json()
    expect(o).toMatchObject({
      apps: { total: 1, suspended: 0, sending_paused: 0 },
      accounts: 1,
      outbound_queued: 1,
      outbound_24h: { queued: 1, bounced: 1 },
      suppressions: 1,
    })

    const { accounts } = await (
      await t.admin('GET', `/admin/accounts?app_id=${app.id}&q=ALI`)
    ).json()
    expect(accounts).toHaveLength(1)
    expect(accounts[0]).toMatchObject({
      address: 'alice@overview-app.mail.example.test',
      app_slug: 'overview-app',
      messages: 0,
    })

    const bounced = await (await t.admin('GET', '/admin/outbound?status=bounced')).json()
    expect(bounced.outbound).toHaveLength(1)
    expect(bounced.outbound[0]).toMatchObject({
      to: 'b@yahoo.test',
      subject: 'Merhaba',
      last_response: '550 no such user',
    })
    expect(
      (await (await t.admin('GET', '/admin/outbound?q=merhaba')).json()).outbound,
    ).toHaveLength(2)
    expect((await t.admin('GET', '/admin/outbound?status=nope')).status).toBe(400)

    const s = await (await t.admin('GET', '/admin/suppressions')).json()
    expect(s.suppressions[0]).toMatchObject({
      address: 'b@yahoo.test',
      reason: 'hard_bounce',
      app_slug: 'overview-app',
    })
    expect((await t.admin('DELETE', `/admin/suppressions/${app.id}/B@yahoo.test`)).status).toBe(204)
    expect((await t.admin('DELETE', `/admin/suppressions/${app.id}/b@yahoo.test`)).status).toBe(404)
  })

  it('requires admin auth', async () => {
    expect((await t.request('GET', '/admin/overview')).status).toBe(401)
    const { key } = await t.appWithKey('nokey')
    expect((await t.request('GET', '/admin/accounts', { token: key })).status).toBe(401)
  })
})

describe('admin acting as an app', () => {
  it('manages accounts, mail and webhooks of any app through /admin/apps/:id/v1', async () => {
    const shop = await t.appWithKey('shop')
    const other = await t.appWithKey('other')
    const base = `/admin/apps/${shop.app.id}/v1`

    const created = await t.admin('POST', `${base}/accounts`, { local_part: 'ali' })
    expect(created.status).toBe(201)
    const { account, password } = await created.json()
    expect(account.address).toBe('ali@shop.mail.example.test')
    expect(password).toMatch(/^\w{24}$/)

    const patched = await t.admin('PATCH', `${base}/accounts/${account.id}`, {
      display_name: 'Ali',
      forwarding: { to: ['ali@example.org'], keep_copy: true },
    })
    expect((await patched.json()).account.display_name).toBe('Ali')

    const delivered = await t.request('POST', `/v1/accounts/${account.id}/messages`, {
      token: shop.key,
      raw: 'From: veli@example.com\r\nTo: ali@shop.mail.example.test\r\nSubject: Selam\r\n\r\nNasılsın\r\n',
    })
    const { message } = await delivered.json()
    const shown = await (
      await t.admin('GET', `${base}/accounts/${account.id}/messages/${message.id}`)
    ).json()
    expect(shown.message.subject).toBe('Selam')
    expect(shown.message.text).toContain('Nasılsın')

    const hook = await t.admin('POST', `${base}/webhooks`, {
      url: 'https://example.org/hook',
      events: ['email.received'],
    })
    expect(hook.status).toBe(201)
    const { webhook } = await hook.json()
    const deliveries = await t.admin('GET', `${base}/webhooks/${webhook.id}/deliveries`)
    expect(deliveries.status).toBe(200)

    // Still tenant-scoped: the other app's path does not see shop's account.
    const cross = await t.admin('GET', `/admin/apps/${other.app.id}/v1/accounts/${account.id}`)
    expect(cross.status).toBe(404)
    // The app's own API key is no admin credential.
    const withKey = await t.request('GET', `${base}/accounts`, { token: shop.key })
    expect(withKey.status).toBe(401)
    const unknown = await t.admin(
      'GET',
      '/admin/apps/00000000-0000-4000-8000-000000000000/v1/accounts',
    )
    expect(unknown.status).toBe(404)

    const del = await t.admin('DELETE', `${base}/accounts/${account.id}`)
    expect(del.status).toBe(204)
  })

  it('works with a panel session cookie', async () => {
    const shop = await t.appWithKey('shop')
    const cookie = cookieOf(await login(ADMIN_TOKEN))
    const res = await t.app.request(`/admin/apps/${shop.app.id}/v1/accounts`, {
      headers: { cookie, 'x-biramail-ui': '1' },
    })
    expect(res.status).toBe(200)
    const noHeader = await t.app.request(`/admin/apps/${shop.app.id}/v1/accounts`, {
      headers: { cookie },
    })
    expect(noHeader.status).toBe(401)
  })
})
