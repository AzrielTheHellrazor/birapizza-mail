import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { mailAccounts } from '../src/db/schema.js'
import { verifyPassword } from '../src/lib/password.js'
import { setupTestApp } from './helpers.js'

let t: Awaited<ReturnType<typeof setupTestApp>>
beforeAll(async () => {
  t = await setupTestApp()
})
beforeEach(() => t.reset())
afterAll(() => t.close())

const create = (key: string, body: unknown) =>
  t.request('POST', '/v1/accounts', { token: key, body })

async function stored(address: string) {
  const [row] = await t.db.select().from(mailAccounts).where(eq(mailAccounts.address, address))
  if (!row) throw new Error(`no account ${address}`)
  return row
}

describe('POST /v1/accounts', () => {
  it('creates a mailbox under the app domain with a generated password', async () => {
    const a = await t.appWithKey('shop')
    const res = await create(a.key, { local_part: 'Ali.Veli', display_name: 'Ali Veli' })
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.account).toMatchObject({
      address: 'ali.veli@shop.mail.example.test',
      local_part: 'ali.veli',
      display_name: 'Ali Veli',
    })
    expect(body.account).not.toHaveProperty('password_hash')
    expect(body.password).toMatch(/^[A-Za-z0-9]{24}$/)
    const row = await stored('ali.veli@shop.mail.example.test')
    expect(row.passwordHash).toMatch(/^scrypt\$/)
    expect(await verifyPassword(body.password, row.passwordHash)).toBe(true)
  })

  it('hashes the given password and does not echo it', async () => {
    const a = await t.appWithKey('pwd')
    const res = await create(a.key, { local_part: 'x', password: 'correct-horse-battery' })
    expect(await res.json()).not.toHaveProperty('password')
    const row = await stored('x@pwd.mail.example.test')
    expect(await verifyPassword('correct-horse-battery', row.passwordHash)).toBe(true)
    expect(await verifyPassword('wrong-horse-battery', row.passwordHash)).toBe(false)
  })

  it('rejects duplicates with 409', async () => {
    const a = await t.appWithKey('dups')
    await create(a.key, { local_part: 'ali' })
    const res = await create(a.key, { local_part: 'ALI' })
    expect(res.status).toBe(409)
  })

  it('lets two apps use the same local part on their own domains', async () => {
    const a = await t.appWithKey('one')
    const b = await t.appWithKey('two')
    expect((await create(a.key, { local_part: 'info' })).status).toBe(201)
    expect((await create(b.key, { local_part: 'info' })).status).toBe(201)
  })

  it.each(['postmaster', 'a..b', '.ab', 'ab-', 'ali+tag', 'ali veli', 'çağrı', 'x'.repeat(65)])(
    'rejects invalid local part %j',
    async (local_part) => {
      const a = await t.appWithKey('valid')
      expect((await create(a.key, { local_part })).status).toBe(400)
    },
  )

  it('rejects short passwords', async () => {
    const a = await t.appWithKey('short')
    expect((await create(a.key, { local_part: 'x', password: 'short' })).status).toBe(400)
  })
})

describe('reading, updating and deleting', () => {
  it('lists with cursor pagination, ordered by address', async () => {
    const a = await t.appWithKey('pages')
    for (const lp of ['c', 'a', 'b']) await create(a.key, { local_part: lp })
    const p1 = await (await t.request('GET', '/v1/accounts?limit=2', { token: a.key })).json()
    expect(p1.accounts.map((x: { local_part: string }) => x.local_part)).toEqual(['a', 'b'])
    expect(p1.next_cursor).toBe('b@pages.mail.example.test')
    const p2 = await (
      await t.request('GET', `/v1/accounts?limit=2&cursor=${encodeURIComponent(p1.next_cursor)}`, {
        token: a.key,
      })
    ).json()
    expect(p2.accounts.map((x: { local_part: string }) => x.local_part)).toEqual(['c'])
    expect(p2.next_cursor).toBeNull()
  })

  it('updates display name and password', async () => {
    const a = await t.appWithKey('upd')
    const { account } = await (await create(a.key, { local_part: 'ali' })).json()
    const res = await t.request('PATCH', `/v1/accounts/${account.id}`, {
      token: a.key,
      body: { display_name: 'Ali', password: 'another-long-password' },
    })
    expect(res.status).toBe(200)
    expect((await res.json()).account.display_name).toBe('Ali')
    const row = await stored('ali@upd.mail.example.test')
    expect(await verifyPassword('another-long-password', row.passwordHash)).toBe(true)

    const cleared = await t.request('PATCH', `/v1/accounts/${account.id}`, {
      token: a.key,
      body: { display_name: null },
    })
    expect((await cleared.json()).account.display_name).toBeNull()
    expect(
      (await t.request('PATCH', `/v1/accounts/${account.id}`, { token: a.key, body: {} })).status,
    ).toBe(400)
  })

  it('deletes the account and frees the address', async () => {
    const a = await t.appWithKey('del')
    const { account } = await (await create(a.key, { local_part: 'ali' })).json()
    const res = await t.request('DELETE', `/v1/accounts/${account.id}`, { token: a.key })
    expect(res.status).toBe(204)
    expect((await t.request('GET', `/v1/accounts/${account.id}`, { token: a.key })).status).toBe(
      404,
    )
    expect((await create(a.key, { local_part: 'ali' })).status).toBe(201)
  })

  it("never exposes or changes another app's accounts", async () => {
    const a = await t.appWithKey('owner')
    const b = await t.appWithKey('intruder')
    const { account } = await (await create(a.key, { local_part: 'secret' })).json()
    const path = `/v1/accounts/${account.id}`
    expect((await t.request('GET', path, { token: b.key })).status).toBe(404)
    expect(
      (await t.request('PATCH', path, { token: b.key, body: { display_name: 'x' } })).status,
    ).toBe(404)
    expect((await t.request('DELETE', path, { token: b.key })).status).toBe(404)
    const list = await (await t.request('GET', '/v1/accounts', { token: b.key })).json()
    expect(list.accounts).toHaveLength(0)
    expect((await t.request('GET', path, { token: a.key })).status).toBe(200)
  })
})
