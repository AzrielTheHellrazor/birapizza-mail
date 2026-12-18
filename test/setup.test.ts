import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { APP_FEATURES } from '../src/lib/features.js'
import { resolveSetupValues, type SetupCeilings } from '../src/services/setup.js'
import { setupTestApp } from './helpers.js'

const BASE = 'mail.example.test'
let t: Awaited<ReturnType<typeof setupTestApp>>
beforeAll(async () => {
  t = await setupTestApp()
})
beforeEach(() => t.reset())
afterAll(() => t.close())

// Default features: everything but the opt-in catch_all.
const allOn = Object.fromEntries(APP_FEATURES.map((f) => [f, f !== 'catch_all']))

describe('admin setup wizard API', () => {
  it('lists the options and checks slugs', async () => {
    const options = await (await t.admin('GET', '/admin/setup/options')).json()
    expect(options).toMatchObject({ base_domain: BASE, features: APP_FEATURES })
    const free = await (await t.admin('GET', '/admin/setup/slug?slug=shop')).json()
    expect(free).toEqual({
      slug: 'shop',
      valid: true,
      available: true,
      mail_domain: `shop.${BASE}`,
    })
    await t.admin('POST', '/admin/apps', { slug: 'shop', name: 'Shop' })
    const taken = await (await t.admin('GET', '/admin/setup/slug?slug=shop')).json()
    expect(taken.available).toBe(false)
    const bad = await (await t.admin('GET', '/admin/setup/slug?slug=A!')).json()
    expect(bad.valid).toBe(false)
  })

  it('sets up an app in one call and returns a working key', async () => {
    const res = await t.admin('POST', '/admin/setup', {
      slug: 'shop',
      name: 'Shop',
      features: { invites: false },
      max_accounts: 10,
      daily_send_limit: 300,
      base_addresses: ['shop-noreply'],
      custom_domains: ['shop.example.org'],
      webhook: { url: 'https://shop.example.org/hook', events: ['email.delivered'] },
      key_name: 'prod',
    })
    expect(res.status).toBe(201)
    const out = await res.json()
    expect(out.app).toMatchObject({
      slug: 'shop',
      mail_domain: `shop.${BASE}`,
      max_accounts: 10,
      daily_send_limit: 300,
      base_domain_access: true,
      features: { ...allOn, invites: false },
    })
    expect(out.addresses.map((a: { address: string }) => a.address)).toEqual([
      `shop-noreply@${BASE}`,
    ])
    expect(out.domains[0].domain.domain).toBe('shop.example.org')
    expect(out.domains[0].records.length).toBeGreaterThan(3)
    expect(out.webhook.secret).toMatch(/^whsec_/)
    expect(out.api_key).toMatchObject({ name: 'prod' })
    expect(out.guide.env).toContain(`BIRAMAIL_API_KEY=${out.api_key.key}`)
    expect(out.guide.from).toBe(`shop-noreply@${BASE}`)
    expect(out.guide.mcp.claude_code).toContain('/mcp')

    const sent = await t.request('POST', '/v1/emails', {
      token: out.api_key.key,
      body: { from: out.guide.from, to: 'a@example.org', subject: 's', text: 't' },
    })
    expect(sent.status).toBe(200)
  })

  it('undoes everything when a step fails', async () => {
    const other = await t.appWithKey('blog')
    await t.admin('PATCH', `/admin/apps/${other.app.id}`, { base_domain_access: true })
    await t.request('POST', '/v1/addresses', { token: other.key, body: { local_part: 'taken' } })

    const res = await t.admin('POST', '/admin/setup', {
      slug: 'shop',
      name: 'Shop',
      base_addresses: ['taken'],
    })
    expect(res.status).toBe(409)
    const slug = await (await t.admin('GET', '/admin/setup/slug?slug=shop')).json()
    expect(slug.available).toBe(true)
  })

  it('refuses a webhook or domains when their feature is off', async () => {
    const res = await t.admin('POST', '/admin/setup', {
      slug: 'shop',
      name: 'Shop',
      features: { webhooks: false },
      webhook: { url: 'https://x.example.org/h', events: ['email.delivered'] },
    })
    expect(res.status).toBe(422)
  })
})

describe('setup ceilings', () => {
  const ceilings: SetupCeilings = {
    features: { ...(allOn as SetupCeilings['features']), webhooks: false },
    maxDailySendLimit: 100,
    maxAccounts: 5,
    baseDomainAccess: false,
  }
  const input = { slug: 'shop', name: 'Shop' }

  it('fills defaults from the ceilings and forces disallowed features off', () => {
    expect(resolveSetupValues(input, ceilings)).toEqual({
      features: { ...allOn, webhooks: false },
      dailySendLimit: 100,
      maxAccounts: 5,
      baseDomainAccess: false,
    })
  })

  it('rejects values over the ceilings', () => {
    const over = (extra: object) => () => resolveSetupValues({ ...input, ...extra }, ceilings)
    expect(over({ daily_send_limit: 101 })).toThrow(/at most 100/)
    expect(over({ max_accounts: 6 })).toThrow(/at most 5/)
    expect(over({ features: { webhooks: true } })).toThrow(/not allowed/)
    expect(over({ base_addresses: ['x'] })).toThrow(/not allowed/)
  })
})
