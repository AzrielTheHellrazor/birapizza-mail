import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ADMIN_TOKEN, setupTestApp } from './helpers.js'

let t: Awaited<ReturnType<typeof setupTestApp>>
beforeAll(async () => {
  t = await setupTestApp()
})
beforeEach(() => t.reset())
afterAll(() => t.close())

async function appWithKey(slug: string) {
  const { app } = await (await t.admin('POST', '/admin/apps', { slug, name: slug })).json()
  const { api_key } = await (
    await t.admin('POST', `/admin/apps/${app.id}/keys`, { name: 'k' })
  ).json()
  return { app, key: api_key.key as string, keyId: api_key.id as string }
}

describe('GET /v1/app', () => {
  it('returns the app the key belongs to', async () => {
    const a = await appWithKey('alpha')
    const b = await appWithKey('beta')
    const ra = await (await t.request('GET', '/v1/app', { token: a.key })).json()
    const rb = await (await t.request('GET', '/v1/app', { token: b.key })).json()
    expect(ra.app.id).toBe(a.app.id)
    expect(rb.app.id).toBe(b.app.id)
  })

  it('records last_used_at', async () => {
    const a = await appWithKey('used')
    await t.request('GET', '/v1/app', { token: a.key })
    const keys = await (await t.admin('GET', `/admin/apps/${a.app.id}/keys`)).json()
    expect(keys.api_keys[0].last_used_at).not.toBeNull()
  })

  it('rejects missing, malformed, unknown and tampered keys', async () => {
    const a = await appWithKey('gamma')
    expect((await t.request('GET', '/v1/app')).status).toBe(401)
    expect((await t.request('GET', '/v1/app', { token: 'garbage' })).status).toBe(401)
    const tampered = `${a.key.slice(0, -1)}${a.key.endsWith('a') ? 'b' : 'a'}`
    expect((await t.request('GET', '/v1/app', { token: tampered })).status).toBe(401)
    const unknown = `bm_ZZZZZZZZ_${'a'.repeat(40)}`
    expect((await t.request('GET', '/v1/app', { token: unknown })).status).toBe(401)
  })

  it('rejects the admin token', async () => {
    expect((await t.request('GET', '/v1/app', { token: ADMIN_TOKEN })).status).toBe(401)
  })

  it('rejects revoked keys', async () => {
    const a = await appWithKey('delta')
    await t.admin('DELETE', `/admin/apps/${a.app.id}/keys/${a.keyId}`)
    expect((await t.request('GET', '/v1/app', { token: a.key })).status).toBe(401)
  })

  it('returns 403 for suspended apps and recovers when reactivated', async () => {
    const a = await appWithKey('eps')
    await t.admin('PATCH', `/admin/apps/${a.app.id}`, { status: 'suspended' })
    const res = await t.request('GET', '/v1/app', { token: a.key })
    expect(res.status).toBe(403)
    await t.admin('PATCH', `/admin/apps/${a.app.id}`, { status: 'active' })
    expect((await t.request('GET', '/v1/app', { token: a.key })).status).toBe(200)
  })
})

describe('health and errors', () => {
  it('serves health checks without auth', async () => {
    expect((await t.request('GET', '/health')).status).toBe(200)
    expect((await t.request('GET', '/health/ready')).status).toBe(200)
  })

  it('returns JSON 404 for unknown routes', async () => {
    const res = await t.request('GET', '/nope')
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('not_found')
  })
})
