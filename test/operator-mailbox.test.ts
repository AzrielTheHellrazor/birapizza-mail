import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { findForDelivery } from '../src/services/accounts.js'
import { setupTestApp } from './helpers.js'

let t: Awaited<ReturnType<typeof setupTestApp>>

beforeAll(async () => {
  t = await setupTestApp()
})
beforeEach(() => t.reset())
afterAll(() => t.close())

async function account(slug: string, localPart: string) {
  const a = await t.appWithKey(slug)
  const res = await t.request('POST', '/v1/accounts', {
    token: a.key,
    body: { local_part: localPart },
  })
  expect(res.status).toBe(201)
  return (await res.json()).account as { id: string; address: string }
}

describe('operator mailbox (RFC 2142)', () => {
  it('delivers reserved addresses of every served domain to the operator account', async () => {
    const op = await account('ops', 'batu')
    await t.appWithKey('shop')
    const opts = { operatorMailbox: op.address }
    for (const addr of [
      'postmaster@ops.mail.example.test',
      'Abuse@shop.mail.example.test',
      'hostmaster@shop.mail.example.test',
      'mailer-daemon@ops.mail.example.test',
    ]) {
      const found = await findForDelivery(t.db, addr, opts)
      expect(found && found !== 'unknown-domain' ? found.account.id : found).toBe(op.id)
    }
    // Ordinary unknown users stay unknown; foreign domains stay foreign.
    expect(await findForDelivery(t.db, 'nobody@shop.mail.example.test', opts)).toBeNull()
    expect(await findForDelivery(t.db, 'postmaster@example.com', opts)).toBe('unknown-domain')
  })

  it('refuses reserved addresses when no operator mailbox is set or it does not exist', async () => {
    await t.appWithKey('ops')
    expect(await findForDelivery(t.db, 'postmaster@ops.mail.example.test')).toBeNull()
    expect(
      await findForDelivery(t.db, 'abuse@ops.mail.example.test', {
        operatorMailbox: 'missing@ops.mail.example.test',
      }),
    ).toBeNull()
    expect(
      await findForDelivery(t.db, 'abuse@ops.mail.example.test', {
        operatorMailbox: 'batu@unknown.example',
      }),
    ).toBeNull()
  })

  it('does not loop when the operator mailbox is itself a reserved address', async () => {
    await t.appWithKey('ops')
    expect(
      await findForDelivery(t.db, 'postmaster@ops.mail.example.test', {
        operatorMailbox: 'postmaster@ops.mail.example.test',
      }),
    ).toBeNull()
  })
})
