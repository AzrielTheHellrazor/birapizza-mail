import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { APP_FEATURES } from '../src/lib/features.js'
import { setupTestApp } from './helpers.js'

let t: Awaited<ReturnType<typeof setupTestApp>>
beforeAll(async () => {
  t = await setupTestApp()
})
beforeEach(() => t.reset())
afterAll(() => t.close())

// Every feature starts on except catch_all, which is opt-in.
const allOn = Object.fromEntries(APP_FEATURES.map((f) => [f, f !== 'catch_all']))
const basic = (address: string, password: string) =>
  `Basic ${Buffer.from(`${address}:${password}`).toString('base64')}`

describe('app features and limits', () => {
  it('starts with the default features and no account limit', async () => {
    const { app } = await t.appWithKey('feat')
    expect(app.features).toEqual(allOn)
    expect(app.max_accounts).toBeNull()
  })

  it('accepts features and limits on create, merges them on update', async () => {
    const res = await t.admin('POST', '/admin/apps', {
      slug: 'limited',
      name: 'L',
      features: { webhooks: false },
      max_accounts: 2,
      daily_send_limit: 50,
    })
    expect(res.status).toBe(201)
    const { app } = await res.json()
    expect(app).toMatchObject({
      max_accounts: 2,
      daily_send_limit: 50,
      features: { ...allOn, webhooks: false },
    })

    const patched = await (
      await t.admin('PATCH', `/admin/apps/${app.id}`, { features: { templates: false } })
    ).json()
    expect(patched.app.features).toEqual({ ...allOn, webhooks: false, templates: false })

    const cleared = await (
      await t.admin('PATCH', `/admin/apps/${app.id}`, { max_accounts: null })
    ).json()
    expect(cleared.app.max_accounts).toBeNull()
  })

  it('rejects unknown feature names', async () => {
    const res = await t.admin('POST', '/admin/apps', {
      slug: 'bad',
      name: 'B',
      features: { teleport: true },
    })
    expect(res.status).toBe(400)
  })

  it('answers 403 feature_disabled on the routes of a disabled feature', async () => {
    const { app, key } = await t.appWithKey('gated')
    await t.admin('PATCH', `/admin/apps/${app.id}`, {
      features: {
        mailboxes: false,
        webhooks: false,
        magic_links: false,
        invites: false,
        templates: false,
        custom_domains: false,
      },
    })
    const checks: [string, string, unknown?][] = [
      ['GET', '/v1/accounts'],
      ['POST', '/v1/accounts', { local_part: 'ali' }],
      ['GET', '/v1/webhooks'],
      ['GET', '/v1/invites'],
      ['GET', '/v1/templates'],
      ['GET', '/v1/domains'],
      ['POST', '/v1/magic-links', { email: 'a@b.test', redirect_url: 'https://b.test/x' }],
      [
        'POST',
        '/v1/emails',
        {
          from: `x@${app.mail_domain}`,
          to: 'someone@example.org',
          template: { name: 'notice', variables: { title: 'Hi', body: 'Hello' } },
        },
      ],
    ]
    for (const [method, path, body] of checks) {
      const res = await t.request(method, path, { token: key, body })
      expect(res.status, `${method} ${path}`).toBe(403)
      expect((await res.json()).error.code).toBe('feature_disabled')
    }
    // Sending without a template stays available.
    const sent = await t.request('POST', '/v1/emails', {
      token: key,
      body: { from: `x@${app.mail_domain}`, to: 'someone@example.org', subject: 's', text: 't' },
    })
    expect(sent.status).toBe(200)
  })

  it('refuses forwarding when the forwarding feature is off', async () => {
    const { app, key } = await t.appWithKey('nofwd')
    await t.admin('PATCH', `/admin/apps/${app.id}`, { features: { forwarding: false } })
    const { account } = await (
      await t.request('POST', '/v1/accounts', { token: key, body: { local_part: 'ali' } })
    ).json()
    const res = await t.request('PATCH', `/v1/accounts/${account.id}`, {
      token: key,
      body: { forwarding: { to: ['out@example.org'] } },
    })
    expect(res.status).toBe(403)
    const off = await t.request('PATCH', `/v1/accounts/${account.id}`, {
      token: key,
      body: { forwarding: null },
    })
    expect(off.status).toBe(200)
  })

  it('enforces max_accounts', async () => {
    const { app, key } = await t.appWithKey('cap')
    await t.admin('PATCH', `/admin/apps/${app.id}`, { max_accounts: 1 })
    const first = await t.request('POST', '/v1/accounts', {
      token: key,
      body: { local_part: 'one' },
    })
    expect(first.status).toBe(201)
    const second = await t.request('POST', '/v1/accounts', {
      token: key,
      body: { local_part: 'two' },
    })
    expect(second.status).toBe(403)
    expect((await second.json()).error).toMatchObject({
      code: 'account_limit_reached',
      details: { max_accounts: 1 },
    })
  })

  it('refuses JMAP logins when mail_access is off', async () => {
    const { app, key } = await t.appWithKey('nojmap')
    const password = 'correct horse battery'
    const { account } = await (
      await t.request('POST', '/v1/accounts', {
        token: key,
        body: { local_part: 'ali', password },
      })
    ).json()
    const session = () =>
      t.request('GET', '/jmap/session', {
        headers: { authorization: basic(account.address, password) },
      })
    expect((await session()).status).toBe(200)
    await t.admin('PATCH', `/admin/apps/${app.id}`, { features: { mail_access: false } })
    expect((await session()).status).toBe(403)
  })
})
