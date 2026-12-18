import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ADMIN_TOKEN, setupTestApp } from './helpers.js'

const BASE = 'mail.example.test'
let t: Awaited<ReturnType<typeof setupTestApp>>
beforeAll(async () => {
  t = await setupTestApp()
})
beforeEach(() => t.reset())
afterAll(() => t.close())

/** An MCP client that talks to the in-process app with this bearer token. */
async function connect(token: string) {
  const client = new Client({ name: 'test', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: (url, init) => Promise.resolve(t.app.request(String(url), init as RequestInit)),
  })
  await client.connect(transport)
  return client
}

type CallResult = { structuredContent?: Record<string, unknown>; isError?: boolean }
const call = async (client: Client, name: string, args: Record<string, unknown> = {}) =>
  (await client.callTool({ name, arguments: args })) as CallResult

describe('MCP server', () => {
  it('refuses requests without a valid token', async () => {
    const res = await t.app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer nope' },
      body: '{}',
    })
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toMatch(/^Bearer/)
  })

  it('gives the admin the manager tools and sets up an app in one call', async () => {
    const client = await connect(ADMIN_TOKEN)
    const { tools } = await client.listTools()
    const names = tools.map((x) => x.name)
    expect(names).toEqual(expect.arrayContaining(['setup_app', 'create_pass', 'search_logs']))
    expect(names).not.toContain('send_email')
    const revoke = tools.find((x) => x.name === 'revoke_api_key')
    expect(revoke?.annotations?.destructiveHint).toBe(true)

    const out = await call(client, 'setup_app', { slug: 'shop', name: 'Shop' })
    expect(out.isError).toBeFalsy()
    const setup = out.structuredContent as {
      app: { id: string; mail_domain: string }
      api_key: { key: string }
      guide: { env: string }
    }
    expect(setup.app.mail_domain).toBe(`shop.${BASE}`)
    expect(setup.guide.env).toContain(setup.api_key.key)

    const list = await call(client, 'list_apps')
    expect(list.structuredContent?.apps).toHaveLength(1)
    const bad = await call(client, 'get_app', { app_id: '00000000-0000-4000-8000-000000000000' })
    expect(bad.isError).toBe(true)

    const guide = await client.readResource({ uri: 'biramail://guide' })
    expect(JSON.stringify(guide)).toContain('POST /v1/emails')
    await client.close()
  })

  it('acts as one app with its API key', async () => {
    const { app, key } = await t.appWithKey('shop')
    const client = await connect(key)
    const names = (await client.listTools()).tools.map((x) => x.name)
    expect(names).toEqual(expect.arrayContaining(['send_email', 'create_account']))
    expect(names).not.toContain('setup_app')

    const sent = await call(client, 'send_email', {
      from: `hello@${app.mail_domain}`,
      to: 'someone@example.org',
      subject: 'Hi',
      text: 'Hello',
    })
    expect(sent.isError).toBeFalsy()
    const id = sent.structuredContent?.id as string
    const status = await call(client, 'get_email', { email_id: id })
    expect(status.structuredContent?.id).toBe(id)
    await client.close()
  })

  it('acts as a guest within the pass with a console token', async () => {
    const { code } = await (
      await t.admin('POST', '/admin/passes', {
        max_apps: 1,
        features: { mailboxes: true },
        max_daily_send_limit: 50,
      })
    ).json()
    const login = await t.app.request('/console/login/pass', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, email: 'ali@example.org' }).toString(),
    })
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
    const made = await t.app.request('/console/api/tokens', {
      method: 'POST',
      headers: { cookie, 'x-biramail-ui': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'claude' }),
    })
    const { token } = (await made.json()) as { token: { id: string; token: string } }
    expect(token.token).toMatch(/^bmg_/)

    const client = await connect(token.token)
    const names = (await client.listTools()).tools.map((x) => x.name)
    expect(names).toContain('my_pass')
    expect(names).not.toContain('create_pass')

    const over = await call(client, 'setup_app', {
      slug: 'aliapp',
      name: 'A',
      daily_send_limit: 500,
    })
    expect(over.isError).toBe(true)
    const ok = await call(client, 'setup_app', { slug: 'aliapp', name: 'A' })
    expect(ok.isError).toBeFalsy()
    const app = (ok.structuredContent as { app: { features: Record<string, boolean> } }).app
    expect(app.features).toMatchObject({ mailboxes: true, webhooks: false })
    await client.close()

    // A revoked token stops working.
    await t.app.request(`/console/api/tokens/${token.id}`, {
      method: 'DELETE',
      headers: { cookie, 'x-biramail-ui': '1' },
    })
    await expect(connect(token.token)).rejects.toThrow()
  })
})
