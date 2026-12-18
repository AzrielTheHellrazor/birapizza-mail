import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ADMIN_TOKEN, setupTestApp, type TestResponse } from './helpers.js'

let t: Awaited<ReturnType<typeof setupTestApp>>
beforeAll(async () => {
  t = await setupTestApp()
})
beforeEach(() => t.reset())
afterAll(() => t.close())

describe('admin auth', () => {
  it('rejects missing and wrong tokens', async () => {
    expect((await t.request('GET', '/admin/apps')).status).toBe(401)
    expect((await t.request('GET', '/admin/apps', { token: 'nope' })).status).toBe(401)
    const res = await t.request('GET', '/admin/apps', { token: 'x'.repeat(40) })
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({
      error: { code: 'unauthorized', message: 'Missing or invalid credentials' },
    })
  })

  it('does not accept an app API key on admin routes', async () => {
    const created = await (await t.admin('POST', '/admin/apps', { slug: 'demo', name: 'D' })).json()
    const key = await (
      await t.admin('POST', `/admin/apps/${created.app.id}/keys`, { name: 'k' })
    ).json()
    expect((await t.request('GET', '/admin/apps', { token: key.api_key.key })).status).toBe(401)
  })
})

describe('apps', () => {
  it('creates an app with its mail domain', async () => {
    const res = await t.admin('POST', '/admin/apps', { slug: 'letterboxd', name: 'Letterboxd' })
    expect(res.status).toBe(201)
    const { app } = await res.json()
    expect(app).toMatchObject({
      slug: 'letterboxd',
      name: 'Letterboxd',
      mail_domain: 'letterboxd.mail.example.test',
      status: 'active',
    })

    const list = await (await t.admin('GET', '/admin/apps')).json()
    expect(list.apps).toHaveLength(1)
    const one = await (await t.admin('GET', `/admin/apps/${app.id}`)).json()
    expect(one.app.id).toBe(app.id)
  })

  it('rejects duplicate slugs with 409', async () => {
    await t.admin('POST', '/admin/apps', { slug: 'dup', name: 'A' })
    const res = await t.admin('POST', '/admin/apps', { slug: 'dup', name: 'B' })
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('conflict')
  })

  it.each([
    'A',
    'ab',
    'Upper',
    '1abc',
    'ab-',
    'a--b',
    'www',
    'mail',
    'has_underscore',
    'x'.repeat(33),
  ])('rejects invalid slug %j', async (slug) => {
    const res = await t.admin('POST', '/admin/apps', { slug, name: 'X' })
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('validation_error')
  })

  it('rejects invalid JSON', async () => {
    const res: TestResponse = await t.app.request('/admin/apps', {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      body: '{nope',
    })
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('invalid_json')
  })

  it('updates name and status, slug is immutable', async () => {
    const { app } = await (await t.admin('POST', '/admin/apps', { slug: 'upd', name: 'A' })).json()
    const res = await t.admin('PATCH', `/admin/apps/${app.id}`, {
      name: 'B',
      status: 'suspended',
      slug: 'other',
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.app).toMatchObject({ name: 'B', status: 'suspended', slug: 'upd' })
    expect(new Date(body.app.updated_at).getTime()).toBeGreaterThanOrEqual(
      new Date(app.updated_at).getTime(),
    )
    expect((await t.admin('PATCH', `/admin/apps/${app.id}`, {})).status).toBe(400)
    expect((await t.admin('PATCH', `/admin/apps/${app.id}`, { tracking: {} })).status).toBe(400)
  })

  it('returns 404 for unknown and 400 for malformed ids', async () => {
    expect((await t.admin('GET', '/admin/apps/00000000-0000-4000-8000-000000000000')).status).toBe(
      404,
    )
    expect((await t.admin('GET', '/admin/apps/not-a-uuid')).status).toBe(400)
  })
})

describe('api keys', () => {
  it('creates, lists (without secret) and revokes keys', async () => {
    const { app } = await (await t.admin('POST', '/admin/apps', { slug: 'keys', name: 'K' })).json()
    const created = await t.admin('POST', `/admin/apps/${app.id}/keys`, { name: 'prod' })
    expect(created.status).toBe(201)
    const { api_key } = await created.json()
    expect(api_key.key).toMatch(/^bm_/)
    expect(api_key.key.startsWith(`${api_key.prefix}_`)).toBe(true)

    const list = await (await t.admin('GET', `/admin/apps/${app.id}/keys`)).json()
    expect(list.api_keys).toHaveLength(1)
    expect(list.api_keys[0]).not.toHaveProperty('key')
    expect(list.api_keys[0]).not.toHaveProperty('key_hash')

    const revoked = await t.admin('DELETE', `/admin/apps/${app.id}/keys/${api_key.id}`)
    expect(revoked.status).toBe(200)
    expect((await revoked.json()).api_key.revoked_at).not.toBeNull()
    // idempotent
    expect((await t.admin('DELETE', `/admin/apps/${app.id}/keys/${api_key.id}`)).status).toBe(200)
  })

  it("cannot revoke another app's key through a different app id", async () => {
    const a = (await (await t.admin('POST', '/admin/apps', { slug: 'app-a', name: 'A' })).json())
      .app
    const b = (await (await t.admin('POST', '/admin/apps', { slug: 'app-b', name: 'B' })).json())
      .app
    const key = (await (await t.admin('POST', `/admin/apps/${a.id}/keys`, { name: 'k' })).json())
      .api_key
    expect((await t.admin('DELETE', `/admin/apps/${b.id}/keys/${key.id}`)).status).toBe(404)
  })
})
