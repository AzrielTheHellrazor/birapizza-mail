import { createHash, randomBytes } from 'node:crypto'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { redirectMatches } from '../src/services/oauth.js'
import { setupTestApp } from './helpers.js'

const ISSUER = 'https://api.mail.example.test'
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback'
const CIMD_ID = 'https://claude.ai/oauth/claude-code-client-metadata'

let t: Awaited<ReturnType<typeof setupTestApp>>
let cimdFetches = 0
beforeAll(async () => {
  t = await setupTestApp({
    fetchClientMetadata: async (url) => {
      cimdFetches++
      if (url !== CIMD_ID) throw new Error('not found')
      return {
        client_id: CIMD_ID,
        client_name: 'Claude Code',
        redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'],
      }
    },
  })
})
beforeEach(() => t.reset())
afterAll(() => t.close())

const cookieOf = (res: Response) => (res.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
const form = (path: string, fields: Record<string, string>, cookie = '') =>
  t.app.request(path, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-forwarded-for': '198.51.100.9',
      ...(cookie ? { cookie } : {}),
    },
    body: new URLSearchParams(fields).toString(),
  })

function pkce() {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

async function register(redirectUris = [CALLBACK]) {
  const res = await t.request('POST', '/oauth/register', {
    body: {
      redirect_uris: redirectUris,
      client_name: 'Claude',
      token_endpoint_auth_method: 'none',
    },
  })
  expect(res.status).toBe(201)
  return (await res.json()) as { client_id: string }
}

async function adminCookie() {
  const res = await form('/console/login/admin', { token: 'test-admin-token-0123456789abcdefghij' })
  expect(res.status).toBe(302)
  return cookieOf(res)
}

/** Runs the consent step and returns the code from the redirect. */
async function authorize(opts: {
  clientId: string
  cookie: string
  challenge: string
  redirectUri?: string
  app?: string
}) {
  const params = {
    response_type: 'code',
    client_id: opts.clientId,
    redirect_uri: opts.redirectUri ?? CALLBACK,
    code_challenge: opts.challenge,
    code_challenge_method: 'S256',
    state: 'st-1',
    resource: `${ISSUER}/mcp`,
    scope: 'mcp',
  }
  const page = await t.app.request(`/console/oauth?${new URLSearchParams(params)}`, {
    headers: { cookie: opts.cookie },
  })
  expect(page.status).toBe(200)
  const html = await page.text()
  expect(html).toContain('İzin ver')
  const res = await form(
    '/console/oauth',
    { ...params, decision: 'allow', app: opts.app ?? '' },
    opts.cookie,
  )
  expect(res.status).toBe(302)
  const location = new URL(res.headers.get('location') ?? '')
  expect(location.searchParams.get('state')).toBe('st-1')
  expect(location.searchParams.get('iss')).toBe(ISSUER)
  return location.searchParams.get('code') ?? ''
}

const token = (fields: Record<string, string>) => form('/oauth/token', fields)

async function connect(accessToken: string) {
  const client = new Client({ name: 'test', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
    requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
    fetch: (url, init) => Promise.resolve(t.app.request(String(url), init as RequestInit)),
  })
  await client.connect(transport)
  return client
}

describe('MCP OAuth', () => {
  it('serves discovery metadata and points the 401 at it', async () => {
    const res = await t.request('POST', '/mcp', { body: {} })
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/mcp"`,
    )
    const prm = await (await t.request('GET', '/.well-known/oauth-protected-resource/mcp')).json()
    expect(prm).toMatchObject({ resource: `${ISSUER}/mcp`, authorization_servers: [ISSUER] })
    const as = await (await t.request('GET', '/.well-known/oauth-authorization-server')).json()
    expect(as).toMatchObject({
      issuer: ISSUER,
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      client_id_metadata_document_supported: true,
      registration_endpoint: `${ISSUER}/oauth/register`,
    })
  })

  it('bounces /oauth/authorize to the console consent page', async () => {
    const res = await t.request('GET', '/oauth/authorize?client_id=x&state=a%22b')
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('url=/console/oauth?client_id=x&#38;state=a%22b')
  })

  it('runs the whole flow for claude.ai as admin: register, consent, token, MCP, refresh', async () => {
    const { client_id } = await register()
    const cookie = await adminCookie()
    const { verifier, challenge } = pkce()
    const code = await authorize({ clientId: client_id, cookie, challenge })

    const wrong = await token({
      grant_type: 'authorization_code',
      code,
      code_verifier: pkce().verifier,
      client_id,
      redirect_uri: CALLBACK,
    })
    expect(wrong.status).toBe(400)
    expect(((await wrong.json()) as { error: string }).error).toBe('invalid_grant')

    const res = await token({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id,
      redirect_uri: CALLBACK,
      resource: `${ISSUER}/mcp`,
    })
    expect(res.status).toBe(200)
    const tokens = (await res.json()) as { access_token: string; refresh_token: string }
    expect(tokens.access_token).toMatch(/^bmo_/)

    const client = await connect(tokens.access_token)
    const names = (await client.listTools()).tools.map((x) => x.name)
    expect(names).toContain('setup_app')
    await client.close()

    // The code is single use: a second exchange ends the grant.
    const again = await token({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id,
      redirect_uri: CALLBACK,
    })
    expect(again.status).toBe(400)
    const dead = await t.request('POST', '/mcp', { token: tokens.access_token, body: {} })
    expect(dead.status).toBe(401)
  })

  it('rotates refresh tokens and lets the owner revoke the connection', async () => {
    const { client_id } = await register()
    const cookie = await adminCookie()
    const { verifier, challenge } = pkce()
    const code = await authorize({ clientId: client_id, cookie, challenge })
    const first = (await (
      await token({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        client_id,
        redirect_uri: CALLBACK,
      })
    ).json()) as { refresh_token: string }

    const r1 = await token({
      grant_type: 'refresh_token',
      refresh_token: first.refresh_token,
      client_id,
    })
    expect(r1.status).toBe(200)
    const second = (await r1.json()) as { access_token: string; refresh_token: string }
    const reuse = await token({
      grant_type: 'refresh_token',
      refresh_token: first.refresh_token,
      client_id,
    })
    expect(reuse.status).toBe(400)
    expect(((await reuse.json()) as { error: string }).error).toBe('invalid_grant')

    const { grants } = await (await t.admin('GET', '/admin/oauth/grants')).json()
    expect(grants).toHaveLength(1)
    expect(grants[0]).toMatchObject({
      client_name: 'Claude',
      redirect_host: 'claude.ai',
      role: 'admin',
    })
    expect((await t.admin('DELETE', `/admin/oauth/grants/${grants[0].id}`)).status).toBe(200)
    const after = await t.request('POST', '/mcp', { token: second.access_token, body: {} })
    expect(after.status).toBe(401)
  })

  it('accepts Claude Code by its metadata document with a loopback redirect on any port', async () => {
    const cookie = await adminCookie()
    const { verifier, challenge } = pkce()
    const redirectUri = 'http://localhost:51234/callback'
    const code = await authorize({ clientId: CIMD_ID, cookie, challenge, redirectUri })
    const res = await token({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id: CIMD_ID,
      redirect_uri: redirectUri,
    })
    expect(res.status).toBe(200)
    expect(cimdFetches).toBeGreaterThan(0)
  })

  it('scopes a grant to one app, which then gets the app tools', async () => {
    const { app } = await t.appWithKey('shop')
    const { client_id } = await register()
    const cookie = await adminCookie()
    const { verifier, challenge } = pkce()
    const code = await authorize({ clientId: client_id, cookie, challenge, app: app.id })
    const { access_token } = (await (
      await token({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        client_id,
        redirect_uri: CALLBACK,
      })
    ).json()) as { access_token: string }
    const client = await connect(access_token)
    const names = (await client.listTools()).tools.map((x) => x.name)
    expect(names).toContain('send_email')
    expect(names).not.toContain('setup_app')
    const out = (await client.callTool({ name: 'list_accounts', arguments: {} })) as {
      isError?: boolean
    }
    expect(out.isError).toBeFalsy()
    await client.close()
  })

  it('gives a guest their own scope and stops when the pass is suspended', async () => {
    const created = await t.admin('POST', '/admin/passes', { note: 'Ali', max_apps: 1 })
    expect(created.status).toBe(201)
    const { pass, code: passCode } = (await created.json()) as {
      pass: { id: string }
      code: string
    }
    const login = await form('/console/login/pass', {
      code: passCode,
      email: 'ali@example.org',
      next: '/console/oauth?x=1',
    })
    expect(login.status).toBe(302)
    expect(login.headers.get('location')).toBe('/console/oauth?x=1')
    const cookie = cookieOf(login)
    const { client_id } = await register()
    const { verifier, challenge } = pkce()
    const code = await authorize({ clientId: client_id, cookie, challenge })
    const { access_token } = (await (
      await token({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        client_id,
        redirect_uri: CALLBACK,
      })
    ).json()) as { access_token: string }
    const client = await connect(access_token)
    const names = (await client.listTools()).tools.map((x) => x.name)
    expect(names).toContain('my_pass')
    expect(names).not.toContain('create_pass')
    await client.close()

    const guestGrants = await t.app.request('/console/api/oauth/grants', {
      headers: { cookie, 'x-biramail-ui': '1' },
    })
    expect(((await guestGrants.json()) as { grants: unknown[] }).grants).toHaveLength(1)

    expect(
      (await t.admin('PATCH', `/admin/passes/${pass.id}`, { status: 'suspended' })).status,
    ).toBe(200)
    const after = await t.request('POST', '/mcp', { token: access_token, body: {} })
    expect(after.status).toBe(401)
  })

  it('refuses unknown redirect URIs without redirecting, and asks to log in first', async () => {
    const { client_id } = await register()
    const { challenge } = pkce()
    const bad = await t.app.request(
      `/console/oauth?${new URLSearchParams({
        response_type: 'code',
        client_id,
        redirect_uri: 'https://evil.example/cb',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      })}`,
    )
    expect(bad.status).toBe(400)
    const anon = await t.app.request(
      `/console/oauth?${new URLSearchParams({
        response_type: 'code',
        client_id,
        redirect_uri: CALLBACK,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      })}`,
    )
    expect(anon.status).toBe(200)
    expect(await anon.text()).toContain('/console/login?next=%2Fconsole%2Foauth%3F')
    const reg = await t.request('POST', '/oauth/register', {
      body: { redirect_uris: ['http://evil.example/cb'] },
    })
    expect(reg.status).toBe(400)
  })

  it('matches loopback redirects port-agnostically and others exactly', () => {
    expect(redirectMatches(['http://127.0.0.1/callback'], 'http://127.0.0.1:3118/callback')).toBe(
      true,
    )
    expect(redirectMatches(['http://localhost/callback'], 'http://localhost:9/other')).toBe(false)
    expect(redirectMatches([CALLBACK], `${CALLBACK}?x=1`)).toBe(false)
  })
})
