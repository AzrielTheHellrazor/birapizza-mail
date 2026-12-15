import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { generateInviteCode, normalizeInviteCode } from '../src/services/invites.js'
import { setupTestApp } from './helpers.js'

let t: Awaited<ReturnType<typeof setupTestApp>>
beforeAll(async () => {
  t = await setupTestApp()
})
beforeEach(() => t.reset())
afterAll(() => t.close())

const PASSWORD = 'correct horse battery'

async function invite(key: string, body: Record<string, unknown> = {}) {
  const res = await t.request('POST', '/v1/invites', { token: key, body })
  expect(res.status).toBe(201)
  return (await res.json()) as { invite: { id: string; uses: number }; code: string }
}

const signup = (body: Record<string, unknown>, ip = '203.0.113.7') =>
  t.request('POST', '/v1/signup', {
    body: { password: PASSWORD, ...body },
    headers: { 'x-forwarded-for': `10.0.0.1, ${ip}` },
  })

describe('invite codes', () => {
  it('generates readable codes and normalizes typing mistakes', () => {
    const code = generateInviteCode()
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/)
    expect(normalizeInviteCode('ab1o-il22 x')).toBe('AB101122X')
  })

  it('opens an account without an API key and counts the use', async () => {
    const shop = await t.appWithKey('shop')
    const { invite: inv, code } = await invite(shop.key, { note: 'Ayşe için' })
    expect(inv).toMatchObject({ uses: 0, max_uses: 1, note: 'Ayşe için', hint: code.slice(0, 4) })

    const res = await signup({ code: code.toLowerCase(), local_part: 'ayse', display_name: 'Ayşe' })
    expect(res.status).toBe(201)
    const { account } = await res.json()
    expect(account).toMatchObject({ address: 'ayse@shop.mail.example.test', display_name: 'Ayşe' })

    const after = await (
      await t.request('GET', `/v1/invites/${inv.id}`, { token: shop.key })
    ).json()
    expect(after.invite.uses).toBe(1)
    // Single use by default.
    expect((await signup({ code, local_part: 'veli' })).status).toBe(403)
  })

  it('does not use up the invite when the address is taken', async () => {
    const shop = await t.appWithKey('shop')
    await t.request('POST', '/v1/accounts', { token: shop.key, body: { local_part: 'ali' } })
    const { invite: inv, code } = await invite(shop.key)
    const res = await signup({ code, local_part: 'ali' })
    expect(res.status).toBe(409)
    const after = await (
      await t.request('GET', `/v1/invites/${inv.id}`, { token: shop.key })
    ).json()
    expect(after.invite.uses).toBe(0)
    expect((await signup({ code, local_part: 'ali2' })).status).toBe(201)
  })

  it('respects max_uses under concurrent signups', async () => {
    const shop = await t.appWithKey('shop')
    const { code } = await invite(shop.key, { max_uses: 2 })
    const results = await Promise.all(
      ['a1', 'a2', 'a3', 'a4'].map((lp) => signup({ code, local_part: lp })),
    )
    expect(results.map((r) => r.status).sort()).toEqual([201, 201, 403, 403])
  })

  it('binds an invite to its address when local_part is set', async () => {
    const shop = await t.appWithKey('shop')
    const { code } = await invite(shop.key, { local_part: 'Ayse' })
    expect((await signup({ code, local_part: 'veli' })).status).toBe(422)
    const res = await signup({ code })
    expect(res.status).toBe(201)
    expect((await res.json()).account.address).toBe('ayse@shop.mail.example.test')
  })

  it('rejects revoked, expired and suspended-app invites', async () => {
    const shop = await t.appWithKey('shop')
    const revoked = await invite(shop.key)
    const del = await t.request('DELETE', `/v1/invites/${revoked.invite.id}`, { token: shop.key })
    expect((await del.json()).invite.revoked_at).not.toBeNull()
    expect((await signup({ code: revoked.code, local_part: 'a' })).status).toBe(403)

    const past = await t.request('POST', '/v1/invites', {
      token: shop.key,
      body: { expires_at: '2020-01-01T00:00:00Z' },
    })
    expect(past.status).toBe(422)

    const live = await invite(shop.key)
    await t.admin('PATCH', `/admin/apps/${shop.app.id}`, { status: 'suspended' })
    expect((await signup({ code: live.code, local_part: 'b' })).status).toBe(403)
    await t.admin('PATCH', `/admin/apps/${shop.app.id}`, { status: 'active' })
    // The failed attempt did not use the invite up.
    expect((await signup({ code: live.code, local_part: 'b' })).status).toBe(201)
  })

  it('keeps invites per app', async () => {
    const shop = await t.appWithKey('shop')
    const blog = await t.appWithKey('blog')
    const { invite: inv } = await invite(shop.key)
    expect((await t.request('GET', `/v1/invites/${inv.id}`, { token: blog.key })).status).toBe(404)
    const list = await (await t.request('GET', '/v1/invites', { token: blog.key })).json()
    expect(list.invites).toEqual([])
  })

  it('slows down clients that guess codes', async () => {
    for (let i = 0; i < 10; i++) {
      expect(
        (await signup({ code: 'AAAA-BBBB-CCCC', local_part: 'x' }, '198.51.100.9')).status,
      ).toBe(403)
    }
    expect((await signup({ code: 'AAAA-BBBB-CCCC', local_part: 'x' }, '198.51.100.9')).status).toBe(
      429,
    )
    // Other clients are not affected.
    expect(
      (await signup({ code: 'AAAA-BBBB-CCCC', local_part: 'x' }, '198.51.100.10')).status,
    ).toBe(403)
  })
})
