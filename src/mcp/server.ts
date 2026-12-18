import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import { Hono } from 'hono'
import { GUEST_COOKIE, type GuestSessions } from '../admin/session.js'
import { parseApiKey } from '../lib/api-key.js'
import { baseDomain } from '../lib/base-domain.js'
import { brandName } from '../lib/brand.js'
import { safeEqual, sha256Hex } from '../lib/crypto.js'
import type { Logger } from '../lib/logger.js'
import { INTERNAL_APP } from '../middleware/auth.js'
import type { AppService } from '../services/apps.js'
import { isPassToken, type PassTokenService } from '../services/pass-tokens.js'
import { developerGuide, GUIDE_URI, setupPrompt } from './guide.js'
import { type ApiCall, type McpScope, registerTools } from './tools.js'

/** The connected identity, resolved from the bearer token before the MCP handler runs. */
export interface McpIdentity {
  scope: McpScope
  /** Guest: the pass id. App: the app id. */
  subject?: string
  /** App scope: the API key itself (forwarded to /v1). Unset for OAuth tokens. */
  apiKey?: string
}

/** Extra resolver for OAuth access tokens (step 6); returns null when not one of ours. */
export type TokenResolver = (token: string) => Promise<McpIdentity | null>

function bearerToken(header: string | undefined): string | null {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '')
  return m?.[1] ?? null
}

/**
 * The MCP server at `/mcp` (Streamable HTTP, stateless). The bearer token decides the scope:
 * ADMIN_TOKEN = admin, a guest token (`bmg_...`, made in the console) = that guest, an app API
 * key (`bm_...`) = that app. Every tool calls the service's own HTTP API as that identity, so MCP
 * can do exactly what the panel and the API allow it, nothing more.
 */
export function mcpRoutes(deps: {
  adminToken: string
  apps: AppService
  passTokens: PassTokenService
  guestSessions: GuestSessions
  /** The service's own HTTP app, called in-process (env reaches the middlewares). */
  fetchApi: (req: Request, env?: Record<symbol, unknown>) => Promise<Response>
  apiUrl: string
  logger: Logger
  /** Answers 401 with this resource metadata URL (OAuth discovery), when set. */
  resourceMetadataUrl?: string
  extraTokens?: TokenResolver
}) {
  const resolve = async (token: string): Promise<McpIdentity | null> => {
    if (safeEqual(token, deps.adminToken)) return { scope: 'admin' }
    if (isPassToken(token)) {
      const pass = await deps.passTokens.verify(token)
      return pass ? { scope: 'guest', subject: pass.id } : null
    }
    const parsed = parseApiKey(token)
    if (parsed) {
      const found = await deps.apps.findKeyByPrefix(parsed.prefix)
      if (!found || found.key.revokedAt || !safeEqual(sha256Hex(token), found.key.keyHash)) {
        return null
      }
      return { scope: 'app', subject: found.app.id, apiKey: token }
    }
    return (await deps.extraTokens?.(token)) ?? null
  }

  const callerFor = (id: McpIdentity): ApiCall => {
    const base = id.scope === 'admin' ? '/admin' : id.scope === 'guest' ? '/console/api' : '/v1'
    const headers: Record<string, string> = {}
    if (id.scope === 'admin') headers.authorization = `Bearer ${deps.adminToken}`
    if (id.scope === 'app' && id.apiKey) headers.authorization = `Bearer ${id.apiKey}`
    const env = id.scope === 'app' && !id.apiKey ? { [INTERNAL_APP]: id.subject } : undefined
    if (id.scope === 'guest') {
      headers.cookie = `${GUEST_COOKIE}=${deps.guestSessions.issue(id.subject as string)}`
      headers['x-biramail-ui'] = '1'
    }
    return async (method, path, body) => {
      const res = await deps.fetchApi(
        new Request(`http://internal${base}${path}`, {
          method,
          headers:
            body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        env,
      )
      const text = await res.text()
      let parsed: unknown = null
      try {
        parsed = text ? JSON.parse(text) : null
      } catch {
        parsed = { text }
      }
      return { ok: res.ok, status: res.status, body: parsed }
    }
  }

  const handler = createMcpHandler(
    (ctx) => {
      const id = ctx.authInfo?.extra?.identity as McpIdentity
      const server = new McpServer(
        { name: brandName(), version: '1.0.0' },
        {
          instructions:
            `${brandName()} is the mail service of ${baseDomain() ?? 'this server'}. ` +
            (id.scope === 'app'
              ? 'You act as one app (its API key): send mail, manage its mailboxes, domains and webhooks.'
              : 'You manage apps (setup_app sets up a whole app in one call). ') +
            `Read ${GUIDE_URI} for the API.`,
        },
      )
      registerTools(server, id.scope, callerFor(id))
      server.registerResource(
        'guide',
        GUIDE_URI,
        { title: `${brandName()} developer guide`, mimeType: 'text/markdown' },
        async (uri) => ({ contents: [{ uri: uri.href, text: developerGuide(deps.apiUrl) }] }),
      )
      server.registerPrompt(
        'add_email_to_project',
        {
          title: `Add ${brandName()} to this project`,
          description: 'Step by step: set up an app and wire email sending into the code.',
        },
        () => ({
          messages: [
            { role: 'user' as const, content: { type: 'text' as const, text: setupPrompt() } },
          ],
        }),
      )
      return server
    },
    { onerror: (err) => deps.logger.warn('mcp error', { error: String(err) }) },
  )

  const unauthorized = () =>
    new Response(
      JSON.stringify({ error: { code: 'unauthorized', message: 'Missing or invalid token' } }),
      {
        status: 401,
        headers: {
          'content-type': 'application/json',
          'www-authenticate': deps.resourceMetadataUrl
            ? `Bearer resource_metadata="${deps.resourceMetadataUrl}"`
            : 'Bearer',
        },
      },
    )

  return new Hono().all('/', async (c) => {
    const token = bearerToken(c.req.header('authorization'))
    const identity = token ? await resolve(token) : null
    if (!token || !identity) return unauthorized()
    return handler.fetch(c.req.raw, {
      authInfo: {
        token,
        clientId: identity.scope,
        scopes: [identity.scope],
        extra: { identity },
      },
    })
  })
}
