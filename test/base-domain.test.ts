import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { mailAccounts } from '../src/db/schema.js'
import { type Logger, silentLogger } from '../src/lib/logger.js'
import { signingKey } from '../src/outbound/dkim.js'
import { findForDelivery } from '../src/services/accounts.js'
import { AppService } from '../src/services/apps.js'
import { setupTestApp } from './helpers.js'

// helpers.ts runs the app with MAIL_BASE_DOMAIN=mail.example.test.
const BASE = 'mail.example.test'
let t: Awaited<ReturnType<typeof setupTestApp>>

beforeAll(async () => {
  t = await setupTestApp()
})
beforeEach(() => t.reset())
afterAll(() => t.close())

async function createAccount(key: string, body: Record<string, unknown>) {
  return t.request('POST', '/v1/accounts', { token: key, body })
}

describe('base domain', () => {
  it('gives the BASE_DOMAIN_APP app the base domain and others <slug>.<base>', async () => {
    const apps = new AppService(t.db, BASE, 'root')
    expect((await apps.create({ slug: 'root', name: 'Root' })).mailDomain).toBe(BASE)
    expect((await apps.create({ slug: 'shop', name: 'Shop' })).mailDomain).toBe(`shop.${BASE}`)
  })

  it('moves apps and their accounts when the base domain changes', async () => {
    const old = await t.appWithKey('shop')
    await createAccount(old.key, { local_part: 'ali' })
    await createAccount(old.key, { local_part: 'veli' })
    const other = await t.appWithKey('blog')
    // Another account already holds veli@<new domain>, so shop's veli cannot move.
    await createAccount(other.key, { local_part: 'veli' })
    await t.db
      .update(mailAccounts)
      .set({ address: 'veli@shop.example.test' })
      .where(eq(mailAccounts.address, `veli@blog.${BASE}`))
    await t.db
      .update(mailAccounts)
      .set({ address: 'veli@shop.example.test' })
      .where(eq(mailAccounts.address, `veli@blog.${BASE}`))

    const logs: string[] = []
    const logger: Logger = {
      ...silentLogger,
      warn: (msg) => logs.push(msg),
      info: (msg) => logs.push(msg),
    }
    const apps = new AppService(t.db, 'example.test', 'blog')
    await apps.reconcileDomains(logger)

    expect((await apps.get(old.app.id)).mailDomain).toBe('shop.example.test')
    expect((await apps.get(other.app.id)).mailDomain).toBe('example.test')
    const addresses = (await t.db.select().from(mailAccounts)).map((a) => a.address).sort()
    expect(addresses).toEqual([
      'ali@shop.example.test',
      'veli@shop.example.test',
      `veli@shop.${BASE}`,
    ])
    expect(logs).toContain('accounts left on the old domain: the new address is taken')

    // Idempotent: a second run changes nothing.
    logs.length = 0
    await apps.reconcileDomains(logger)
    expect(logs).toEqual([])
  })

  it('lets apps with base_domain_access use <local>@<base>', async () => {
    const root = await new AppService(t.db, BASE, 'root').create({ slug: 'root', name: 'Root' })
    const shop = await t.appWithKey('shop')

    const denied = await createAccount(shop.key, { local_part: 'kasa', domain: BASE })
    expect(denied.status).toBe(422)

    const patched = await t.admin('PATCH', `/admin/apps/${shop.app.id}`, {
      base_domain_access: true,
    })
    expect((await patched.json()).app.base_domain_access).toBe(true)
    const created = await createAccount(shop.key, { local_part: 'kasa', domain: BASE })
    expect(created.status).toBe(201)
    expect((await created.json()).account.address).toBe(`kasa@${BASE}`)

    const found = await findForDelivery(t.db, `kasa+x@${BASE}`)
    expect(found && found !== 'unknown-domain' ? found.app.id : found).toBe(shop.app.id)

    // Mail from the shared domain and from <slug>.<base> is signed with the base key.
    const app = await new AppService(t.db, BASE).get(shop.app.id)
    const k1 = await signingKey(t.db, app, BASE)
    const k2 = await signingKey(t.db, app, `shop.${BASE}`)
    expect(k1).toMatchObject({ appId: root.id, domain: BASE })
    expect(k2.id).toBe(k1.id)

    // Without access, the account is not delivered to anymore.
    await t.admin('PATCH', `/admin/apps/${shop.app.id}`, { base_domain_access: false })
    expect(await findForDelivery(t.db, `kasa@${BASE}`)).toBeNull()
  })

  it('reserves base domain send addresses for one app', async () => {
    await new AppService(t.db, BASE, 'root').create({ slug: 'root', name: 'Root' })
    const shop = await t.appWithKey('shop')
    const blog = await t.appWithKey('blog')
    const send = (key: string, from: string) =>
      t.request('POST', '/v1/emails', {
        token: key,
        body: { from, to: 'someone@example.org', subject: 's', text: 't' },
      })

    // Without access the app cannot claim.
    const denied = await t.request('POST', '/v1/addresses', {
      token: shop.key,
      body: { local_part: 'noreply' },
    })
    expect(denied.status).toBe(403)

    for (const a of [shop, blog]) {
      await t.admin('PATCH', `/admin/apps/${a.app.id}`, { base_domain_access: true })
    }
    // Access alone does not allow sending from an address nobody holds.
    expect((await send(shop.key, `noreply@${BASE}`)).status).toBe(422)

    const avail = await (
      await t.request('GET', '/v1/addresses/availability?local_part=noreply', { token: shop.key })
    ).json()
    expect(avail).toEqual({ address: `noreply@${BASE}`, available: true, held_by_you: false })

    const claimed = await t.request('POST', '/v1/addresses', {
      token: shop.key,
      body: { local_part: 'noreply' },
    })
    expect(claimed.status).toBe(201)
    const { address } = await claimed.json()
    expect(address.address).toBe(`noreply@${BASE}`)
    expect((await send(shop.key, `noreply@${BASE}`)).status).toBe(200)

    // The other app sees it taken, cannot claim it, send from it or open it as a mailbox.
    const taken = await (
      await t.request('GET', '/v1/addresses/availability?local_part=noreply', { token: blog.key })
    ).json()
    expect(taken.available).toBe(false)
    const again = await t.request('POST', '/v1/addresses', {
      token: blog.key,
      body: { local_part: 'noreply' },
    })
    expect(again.status).toBe(409)
    expect((await send(blog.key, `noreply@${BASE}`)).status).toBe(422)
    expect((await createAccount(blog.key, { local_part: 'noreply', domain: BASE })).status).toBe(
      409,
    )

    // An account on the base domain is also held: its app may send from it, others may not claim it.
    await createAccount(blog.key, { local_part: 'destek', domain: BASE })
    expect((await send(blog.key, `destek@${BASE}`)).status).toBe(200)
    const claimAccount = await t.request('POST', '/v1/addresses', {
      token: shop.key,
      body: { local_part: 'destek' },
    })
    expect(claimAccount.status).toBe(409)

    // Releasing frees it.
    const del = await t.request('DELETE', `/v1/addresses/${address.id}`, { token: shop.key })
    expect(del.status).toBe(204)
    const reclaimed = await t.request('POST', '/v1/addresses', {
      token: blog.key,
      body: { local_part: 'noreply' },
    })
    expect(reclaimed.status).toBe(201)
  })
})
