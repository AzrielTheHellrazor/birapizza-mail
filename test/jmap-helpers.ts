import type { setupTestApp } from './helpers.js'

export const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail']

type T = Awaited<ReturnType<typeof setupTestApp>>

/** An app with one mail account, plus helpers to deliver mail and call JMAP as that account. */
export async function jmapAccount(t: T, slug = 'shop', local = 'ali') {
  const a = await t.appWithKey(slug)
  const res = await t.request('POST', '/v1/accounts', {
    token: a.key,
    body: { local_part: local, password: 'correct horse battery' },
  })
  const { account } = await res.json()
  const auth = `Basic ${Buffer.from(`${account.address}:correct horse battery`).toString('base64')}`
  const deliver = async (raw: string) => {
    const r = await t.request('POST', `/v1/accounts/${account.id}/messages`, {
      token: a.key,
      raw,
    })
    if (r.status !== 201) throw new Error(`deliver ${r.status} ${await r.text()}`)
    return (await r.json()).message as { id: string }
  }
  const api = async (methodCalls: unknown[], using = USING) => {
    const r = await t.request('POST', '/jmap/api', {
      headers: { authorization: auth },
      body: { using, methodCalls },
    })
    return { status: r.status, body: await r.json() }
  }
  const call = async (name: string, args: Record<string, unknown>) => {
    const { body } = await api([[name, { accountId: account.id, ...args }, 'c']])
    // biome-ignore lint/suspicious/noExplicitAny: JMAP responses are checked by the assertions
    return body.methodResponses[0] as [string, Record<string, any>, string]
  }
  return { ...a, account, auth, deliver, api, call }
}
