import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { outboundMessages } from '../src/db/schema.js'
import { findForDelivery } from '../src/services/accounts.js'
import type { DomainResolver } from '../src/services/domains.js'
import { setupTestApp } from './helpers.js'

/** Fake DNS: TXT and MX records by name. */
const txt = new Map<string, string[]>()
const mx = new Map<string, string[]>()
const resolver: DomainResolver = {
  resolveTxt: async (name) => {
    const v = txt.get(name)
    if (!v) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
    return v.map((r) => [r])
  },
  resolveMx: async (name) => (mx.get(name) ?? []).map((exchange) => ({ exchange, priority: 10 })),
}

let t: Awaited<ReturnType<typeof setupTestApp>>
beforeAll(async () => {
  t = await setupTestApp({ resolver })
})
beforeEach(async () => {
  await t.reset()
  txt.clear()
  mx.clear()
})
afterAll(() => t.close())

type Rec = { type: string; name: string; value: string }

async function addDomain(key: string, domain: string) {
  const res = await t.request('POST', '/v1/domains', { token: key, body: { domain } })
  expect(res.status).toBe(201)
  return (await res.json()) as { domain: { id: string; status: string }; records: Rec[] }
}

/** Publishes every record the service asked for. */
function publish(records: Rec[]) {
  for (const r of records) {
    if (r.type === 'MX') mx.set(r.name, [r.value])
    else txt.set(r.name, [...(txt.get(r.name) ?? []), r.value])
  }
}

const verify = (key: string, id: string) =>
  t.request('POST', `/v1/domains/${id}/verify`, { token: key })

async function verifiedDomain(key: string, domain: string) {
  const added = await addDomain(key, domain)
  publish(added.records)
  const res = await verify(key, added.domain.id)
  expect(res.status).toBe(200)
  return added.domain.id
}

describe('custom domains', () => {
  it('lists the records to publish and verifies by TXT', async () => {
    const shop = await t.appWithKey('shop')
    const { domain, records } = await addDomain(shop.key, 'Shop.Example.')
    expect(domain).toMatchObject({ status: 'pending' })
    expect(records.map((r) => `${r.type} ${r.name}`)).toEqual([
      'TXT _biramail.shop.example',
      'MX shop.example',
      'TXT shop.example',
      expect.stringMatching(/^TXT bm\d{6}\._domainkey\.shop\.example$/),
      'TXT _dmarc.shop.example',
      'SRV _submissions._tcp.shop.example',
      'SRV _submission._tcp.shop.example',
      'SRV _imaps._tcp.shop.example',
      'SRV _imap._tcp.shop.example',
      'SRV _autodiscover._tcp.shop.example',
      'TXT _smtp._tls.shop.example',
    ])
    expect(records.find((r) => r.name.startsWith('_imaps'))).toMatchObject({
      value: '0 1 993 mx.example.test',
      optional: true,
    })
    expect(records.at(-1)?.value).toBe(
      'v=TLSRPTv1; rua=mailto:tls-reports@mail.example.test,https://api.mail.example.test/tlsrpt',
    )
    expect(records[0]?.value).toMatch(/^biramail-verify=\w{32}$/)
    expect(records[2]?.value).toBe('v=spf1 a:mx.example.test ~all')

    const before = await (await verify(shop.key, domain.id)).json()
    expect(before).toMatchObject({
      domain: { status: 'pending' },
      checks: { verification: false, mx: false, spf: false, dkim: false, dmarc: false },
    })

    publish(records)
    const after = await (await verify(shop.key, domain.id)).json()
    expect(after).toMatchObject({
      domain: { status: 'verified' },
      checks: { verification: true, mx: true, spf: true, dkim: true, dmarc: true },
    })
  })

  it('rejects invalid, reserved and duplicate domains', async () => {
    const shop = await t.appWithKey('shop')
    const post = (domain: string) =>
      t.request('POST', '/v1/domains', { token: shop.key, body: { domain } })
    expect((await post('not a domain')).status).toBe(400)
    expect((await post('mail.example.test')).status).toBe(422)
    expect((await post('blog.mail.example.test')).status).toBe(422)
    expect((await post('shop.example')).status).toBe(201)
    expect((await post('shop.example')).status).toBe(409)
  })

  it('lets only one app verify a domain', async () => {
    const shop = await t.appWithKey('shop')
    const blog = await t.appWithKey('blog')
    await verifiedDomain(shop.key, 'shop.example')
    // Another app may claim it, but cannot take it over.
    const claim = await addDomain(blog.key, 'shop.example')
    publish(claim.records)
    expect((await verify(blog.key, claim.domain.id)).status).toBe(409)
    expect(
      (await t.request('GET', `/v1/domains/${claim.domain.id}`, { token: shop.key })).status,
    ).toBe(404)
  })

  it('opens accounts and receives mail on verified domains only', async () => {
    const shop = await t.appWithKey('shop')
    const added = await addDomain(shop.key, 'shop.example')
    const create = (body: Record<string, unknown>) =>
      t.request('POST', '/v1/accounts', { token: shop.key, body })
    expect((await create({ local_part: 'ali', domain: 'shop.example' })).status).toBe(422)
    expect((await create({ local_part: 'ali', domain: 'other.example' })).status).toBe(422)
    expect(await findForDelivery(t.db, 'ali@shop.example')).toBe('unknown-domain')

    publish(added.records)
    await verify(shop.key, added.domain.id)
    const res = await create({ local_part: 'ali', domain: 'SHOP.example' })
    expect(res.status).toBe(201)
    expect((await res.json()).account.address).toBe('ali@shop.example')
    // The same local part on the primary domain is a different account.
    expect((await create({ local_part: 'ali' })).status).toBe(201)
    expect((await create({ local_part: 'ali', domain: 'shop.example' })).status).toBe(409)

    const found = await findForDelivery(t.db, 'Ali+news@shop.example')
    expect(found && found !== 'unknown-domain' ? found.account.address : null).toBe(
      'ali@shop.example',
    )
    expect(await findForDelivery(t.db, 'veli@shop.example')).toBeNull()
  })

  it('sends from a verified domain, signed with its own DKIM key', async () => {
    const shop = await t.appWithKey('shop')
    const send = (from: string) =>
      t.request('POST', '/v1/emails', {
        token: shop.key,
        body: { from, to: 'x@example.com', subject: 'hi', text: 'hi' },
      })
    expect((await send('info@shop.example')).status).toBe(422)
    await verifiedDomain(shop.key, 'shop.example')
    expect((await send('Shop <info@shop.example>')).status).toBe(200)

    const [m] = await t.db.select().from(outboundMessages)
    const raw = (await t.blobs.get(m?.blobId ?? ''))?.toString() ?? ''
    expect(raw).toMatch(/DKIM-Signature:[\s\S]*d=shop\.example;/)
    expect(raw).toMatch(/Message-ID: <[^@]+@shop\.example>/)
  })

  it('removes a domain only when it has no accounts', async () => {
    const shop = await t.appWithKey('shop')
    const id = await verifiedDomain(shop.key, 'shop.example')
    const acc = await (
      await t.request('POST', '/v1/accounts', {
        token: shop.key,
        body: { local_part: 'ali', domain: 'shop.example' },
      })
    ).json()
    expect((await t.request('DELETE', `/v1/domains/${id}`, { token: shop.key })).status).toBe(409)
    await t.request('DELETE', `/v1/accounts/${acc.account.id}`, { token: shop.key })
    expect((await t.request('DELETE', `/v1/domains/${id}`, { token: shop.key })).status).toBe(204)
    const list = await (await t.request('GET', '/v1/domains', { token: shop.key })).json()
    expect(list.domains).toEqual([])
  })
})
