import type { Context } from 'hono'
import { Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import { escapeHtml } from '../admin/assets.js'
import {
  ADMIN_COOKIE,
  type AdminSessions,
  GUEST_COOKIE,
  type GuestSessions,
} from '../admin/session.js'
import type { App, OAuthClient, Pass } from '../db/schema.js'
import { language, t } from '../i18n/index.js'
import { brandName } from '../lib/brand.js'
import type { Logger } from '../lib/logger.js'
import type { AppService } from '../services/apps.js'
import {
  isCimdClientId,
  OAuthError,
  type OAuthService,
  redirectMatches,
} from '../services/oauth.js'
import { type PassService, passUsable } from '../services/passes.js'
import { clientIp, SECURITY_HEADERS } from './console.js'

const REGISTRATIONS_PER_HOUR = 30

interface Urls {
  /** Issuer and public base, e.g. https://api.mail.bira.pizza */
  issuer: string
  /** The MCP endpoint: the protected resource. */
  resource: string
}

/** Authorization server and protected resource metadata (RFC 8414, RFC 9728). */
export function oauthMetadata(urls: Urls) {
  return {
    resource: {
      resource: urls.resource,
      authorization_servers: [urls.issuer],
      scopes_supported: ['mcp'],
      bearer_methods_supported: ['header'],
      resource_name: brandName(),
    },
    server: {
      issuer: urls.issuer,
      authorization_endpoint: `${urls.issuer}/oauth/authorize`,
      token_endpoint: `${urls.issuer}/oauth/token`,
      registration_endpoint: `${urls.issuer}/oauth/register`,
      revocation_endpoint: `${urls.issuer}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
      client_id_metadata_document_supported: true,
      scopes_supported: ['mcp', 'offline_access'],
    },
  }
}

const sameResource = (a: string, b: string) => a.replace(/\/+$/, '') === b.replace(/\/+$/, '')

const oauthErrorResponse = (c: Context, err: OAuthError) =>
  c.json({ error: err.error, error_description: err.description }, err.status, {
    'cache-control': 'no-store',
  })

/**
 * Public OAuth endpoints for MCP clients (claude.ai, Claude Desktop and mobile, Claude Code):
 * discovery, registration, the token endpoint and revocation. Consent happens in the console
 * (`consoleOAuthRoutes`), where the user is logged in.
 */
export function oauthRoutes(deps: { oauth: OAuthService; urls: Urls; logger: Logger }) {
  const meta = oauthMetadata(deps.urls)
  const registrations = new Map<string, { n: number; until: number }>()

  return (
    new Hono()
      .get('/.well-known/oauth-protected-resource', (c) => c.json(meta.resource))
      .get('/.well-known/oauth-protected-resource/mcp', (c) => c.json(meta.resource))
      .get('/.well-known/oauth-authorization-server', (c) => c.json(meta.server))
      // A cross-site redirect (from claude.ai) does not carry SameSite=Strict console cookies,
      // so bounce once through a same-site navigation before showing the consent page.
      .get('/oauth/authorize', (c) => {
        const target = `/console/oauth?${new URL(c.req.url).search.slice(1)}`
        const href = escapeHtml(target)
        return c.body(
          `<!doctype html><html lang="${language()}"><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${href}"><title>${escapeHtml(brandName())}</title><link rel="stylesheet" href="/console/app.css"></head><body class="login"><div class="login-col"><h1>${escapeHtml(brandName())}</h1><p><a href="${href}">${t('Continue')}</a></p></div></body></html>`,
          200,
          { ...SECURITY_HEADERS, 'content-type': 'text/html; charset=utf-8' },
        )
      })
      .post('/oauth/register', async (c) => {
        const ip = clientIp(c)
        const now = Date.now()
        const r = registrations.get(ip)
        const cur = r && r.until > now ? r : { n: 0, until: now + 3600_000 }
        if (++cur.n > REGISTRATIONS_PER_HOUR) {
          return c.json({ error: 'too_many_requests', error_description: 'Try later' }, 429)
        }
        registrations.set(ip, cur)
        if (registrations.size > 10_000) registrations.clear()

        const body = (await c.req.json().catch(() => null)) as {
          redirect_uris?: unknown
          client_name?: unknown
          token_endpoint_auth_method?: unknown
        } | null
        try {
          if (!body || !Array.isArray(body.redirect_uris)) {
            throw new OAuthError('invalid_client_metadata', 'redirect_uris is required')
          }
          const method = body.token_endpoint_auth_method
          if (method !== undefined && method !== 'none') {
            throw new OAuthError(
              'invalid_client_metadata',
              'Only public clients (token_endpoint_auth_method "none") are supported',
            )
          }
          const client = await deps.oauth.register({
            redirectUris: body.redirect_uris.filter((u): u is string => typeof u === 'string'),
            name: typeof body.client_name === 'string' ? body.client_name : undefined,
          })
          deps.logger.info('oauth client registered', { client_id: client.id, name: client.name })
          return c.json(
            {
              client_id: client.id,
              client_id_issued_at: Math.floor(client.createdAt.getTime() / 1000),
              client_name: client.name ?? undefined,
              redirect_uris: client.redirectUris,
              token_endpoint_auth_method: 'none',
              grant_types: ['authorization_code', 'refresh_token'],
              response_types: ['code'],
            },
            201,
          )
        } catch (err) {
          if (err instanceof OAuthError) return oauthErrorResponse(c, err)
          throw err
        }
      })
      .post('/oauth/token', async (c) => {
        const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>)
        const field = (k: string) => (typeof form[k] === 'string' ? (form[k] as string) : '')
        let clientId = field('client_id')
        const basic = /^Basic\s+(\S+)$/i.exec(c.req.header('authorization') ?? '')
        if (!clientId && basic?.[1]) {
          clientId = decodeURIComponent(
            Buffer.from(basic[1], 'base64').toString('utf8').split(':')[0] ?? '',
          )
        }
        try {
          if (!clientId) throw new OAuthError('invalid_client', 'client_id is required', 401)
          const resource = field('resource')
          if (resource && !sameResource(resource, deps.urls.resource)) {
            throw new OAuthError('invalid_target', 'Unknown resource')
          }
          const grantType = field('grant_type')
          if (grantType === 'authorization_code') {
            const tokens = await deps.oauth.exchangeCode({
              code: field('code'),
              verifier: field('code_verifier'),
              clientId,
              redirectUri: field('redirect_uri'),
            })
            return c.json(tokens, 200, { 'cache-control': 'no-store' })
          }
          if (grantType === 'refresh_token') {
            const tokens = await deps.oauth.refresh({
              refreshToken: field('refresh_token'),
              clientId,
            })
            return c.json(tokens, 200, { 'cache-control': 'no-store' })
          }
          throw new OAuthError('unsupported_grant_type', 'Unsupported grant_type')
        } catch (err) {
          if (err instanceof OAuthError) return oauthErrorResponse(c, err)
          throw err
        }
      })
      .post('/oauth/revoke', async (c) => {
        const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>)
        const token = typeof form.token === 'string' ? form.token : ''
        const clientId = typeof form.client_id === 'string' ? form.client_id : undefined
        if (token) await deps.oauth.revokeToken(token, clientId)
        return c.body(null, 200)
      })
  )
}

interface AuthorizeParams {
  client_id: string
  redirect_uri: string
  state: string
  code_challenge: string
  code_challenge_method: string
  response_type: string
  resource: string
  scope: string
}

const PARAM_KEYS: (keyof AuthorizeParams)[] = [
  'client_id',
  'redirect_uri',
  'state',
  'code_challenge',
  'code_challenge_method',
  'response_type',
  'resource',
  'scope',
]

function readParams(src: Record<string, unknown>): AuthorizeParams {
  const out = {} as AuthorizeParams
  for (const k of PARAM_KEYS) {
    const v = src[k]
    out[k] = typeof v === 'string' ? v.slice(0, 2000) : ''
  }
  return out
}

function redirectWith(uri: string, values: Record<string, string>): string {
  const u = new URL(uri)
  for (const [k, v] of Object.entries(values)) if (v) u.searchParams.set(k, v)
  return u.toString()
}

/**
 * The consent page at `/console/oauth`: the logged-in admin or guest picks what the MCP client
 * may do (everything they manage, or one app) and is sent back to the client with a code.
 * Console cookies are SameSite=Strict, so the POST cannot come from another site.
 */
export function consoleOAuthRoutes(deps: {
  oauth: OAuthService
  urls: Urls
  adminSessions: AdminSessions
  guestSessions: GuestSessions
  passes: PassService
  apps: AppService
  logger: Logger
}) {
  type Who = { role: 'admin' } | { role: 'guest'; pass: Pass }

  const who = async (c: Context): Promise<Who | null> => {
    if (deps.adminSessions.verify(getCookie(c, ADMIN_COOKIE))) return { role: 'admin' }
    const passId = deps.guestSessions.verify(getCookie(c, GUEST_COOKIE))
    if (!passId) return null
    const pass = await deps.passes.get(passId).catch(() => null)
    return pass && passUsable(pass) ? { role: 'guest', pass } : null
  }

  const page = (c: Context, body: string, status: 200 | 400 = 200, formTarget?: string) => {
    const headers: Record<string, string> = {
      ...SECURITY_HEADERS,
      'content-type': 'text/html; charset=utf-8',
    }
    // form-action also covers the redirect after the POST, so allow the client's origin.
    if (formTarget) {
      headers['content-security-policy'] = SECURITY_HEADERS['content-security-policy'].replace(
        "form-action 'self'",
        `form-action 'self' ${formTarget}`,
      )
    }
    return c.body(
      `<!doctype html><html lang="${language()}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(brandName())} · ${t('connection request')}</title><link rel="stylesheet" href="/console/app.css"></head><body class="login"><div class="login-col"><h1>${escapeHtml(brandName())}</h1>${body}</div></body></html>`,
      status,
      headers,
    )
  }
  const errorPage = (c: Context, message: string) =>
    page(c, `<div class="card login-card"><p class="error">${escapeHtml(message)}</p></div>`, 400)

  /** Checks the request; returns the client, or a response for errors that must not redirect. */
  const validate = async (
    c: Context,
    p: AuthorizeParams,
  ): Promise<{ client: OAuthClient; error?: string } | Response> => {
    if (!p.client_id) return errorPage(c, t('client_id is missing.'))
    const client = await deps.oauth.client(p.client_id)
    if (!client) return errorPage(c, t('Unknown client.'))
    if (!p.redirect_uri || !redirectMatches(client.redirectUris, p.redirect_uri)) {
      return errorPage(c, t('This redirect URL is not registered for the client.'))
    }
    if (p.response_type !== 'code') return { client, error: 'unsupported_response_type' }
    if (p.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(p.code_challenge)) {
      return { client, error: 'invalid_request' }
    }
    if (p.resource && !sameResource(p.resource, deps.urls.resource)) {
      return { client, error: 'invalid_target' }
    }
    return { client }
  }

  return new Hono()
    .get('/', async (c) => {
      const p = readParams(c.req.query())
      const v = await validate(c, p)
      if (v instanceof Response) return v
      if (v.error)
        return c.redirect(redirectWith(p.redirect_uri, { error: v.error, state: p.state }))

      const self = `/console/oauth?${new URL(c.req.url).search.slice(1)}`
      const clientName =
        v.client.name ?? new URL(isCimdClientId(v.client.id) ? v.client.id : p.redirect_uri).host
      const redirect = new URL(p.redirect_uri)
      const loopback = redirect.protocol === 'http:'
      const intro = `<p>${t('{client} wants to connect to the {brand} MCP server.')
        .replace('{client}', `<strong>${escapeHtml(clientName)}</strong>`)
        .replace(
          '{brand}',
          escapeHtml(brandName()),
        )}</p><p class="muted">${t('If you allow it, you are sent to {host}.').replace('{host}', `<span class="mono">${escapeHtml(redirect.host)}</span>`)}${loopback ? ` ${t('This is an app on your computer (e.g. Claude Code). Do not allow it if you did not start the connection.')}` : ''}</p>`

      const user = await who(c)
      if (!user) {
        return page(
          c,
          `<div class="card login-card">${intro}<p>${t('Sign in first to continue. If you sign in with an email link, reload this page afterwards.')}</p><p><a class="button" href="/console/login?next=${encodeURIComponent(self)}">${t('Sign in')}</a></p></div>`,
        )
      }

      const apps: App[] =
        user.role === 'admin' ? await deps.apps.list() : await deps.passes.appsOf(user.pass.id)
      const all =
        user.role === 'admin'
          ? t('Administrator: all apps and settings')
          : t('All my apps (those my invite allows)')
      const options = [
        `<option value="">${escapeHtml(all)}</option>`,
        ...apps.map(
          (a) =>
            `<option value="${escapeHtml(a.id)}">${t('Only this app:')} ${escapeHtml(a.name)} (${escapeHtml(a.slug)})</option>`,
        ),
      ].join('')
      const hidden = PARAM_KEYS.map(
        (k) => `<input type="hidden" name="${k}" value="${escapeHtml(p[k])}">`,
      ).join('')
      const as =
        user.role === 'admin' ? t('administrator') : escapeHtml(user.pass.email ?? t('guest'))
      return page(
        c,
        `<form method="post" action="/console/oauth" class="card login-card">${intro}<p class="muted">${t('Signed in as:')} ${as}</p>${hidden}<label>${t('Access')}<select name="app">${options}</select></label><div class="row"><button type="submit" name="decision" value="allow">${t('Allow')}</button> <button type="submit" name="decision" value="deny" class="link">${t('Deny')}</button></div></form>`,
        200,
        redirect.origin,
      )
    })
    .post('/', async (c) => {
      const form = await c.req.parseBody()
      const p = readParams(form)
      const v = await validate(c, p)
      if (v instanceof Response) return v
      if (v.error)
        return c.redirect(redirectWith(p.redirect_uri, { error: v.error, state: p.state }))
      const user = await who(c)
      if (!user) return errorPage(c, t('No session. Start the connection again from the client.'))
      if (form.decision !== 'allow') {
        return c.redirect(redirectWith(p.redirect_uri, { error: 'access_denied', state: p.state }))
      }
      const appId = typeof form.app === 'string' && form.app ? form.app : null
      if (appId) {
        const allowed =
          user.role === 'admin'
            ? (await deps.apps.list()).some((a) => a.id === appId)
            : (await deps.passes.appsOf(user.pass.id)).some((a) => a.id === appId)
        if (!allowed) return errorPage(c, t('You have no access to this app.'))
      }
      const code = await deps.oauth.createCode({
        client: v.client,
        redirectUri: p.redirect_uri,
        codeChallenge: p.code_challenge,
        owner: user.role === 'admin' ? { role: 'admin' } : { role: 'guest', passId: user.pass.id },
        appId,
      })
      deps.logger.info('oauth consent', {
        client_id: v.client.id,
        role: user.role,
        pass_id: user.role === 'guest' ? user.pass.id : undefined,
        app_id: appId ?? undefined,
      })
      return c.redirect(
        redirectWith(p.redirect_uri, { code, state: p.state, iss: deps.urls.issuer }),
      )
    })
}
