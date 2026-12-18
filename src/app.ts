import { createHmac } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { AdminSessions, GuestSessions } from './admin/session.js'
import type { Config } from './config.js'
import type { Db, Listen } from './db/client.js'
import { setBaseDomain } from './lib/base-domain.js'
import { ApiError } from './lib/errors.js'
import { TLS_REPORT_LOCAL_PART } from './lib/local-part.js'
import type { Logger } from './lib/logger.js'
import { parseWith } from './lib/validation.js'
import { mcpRoutes } from './mcp/server.js'
import { adminAuth, appAuth } from './middleware/auth.js'
import { OutboundQueue, type OutboundScanOptions } from './outbound/queue.js'
import { adminAppRoutes } from './routes/admin/apps.js'
import { adminFeedbackRoutes } from './routes/admin/feedback.js'
import { adminLogRoutes } from './routes/admin/logs.js'
import { adminOverviewRoutes } from './routes/admin/overview.js'
import { adminPassRoutes } from './routes/admin/passes.js'
import { adminSetupRoutes } from './routes/admin/setup.js'
import { adminUiRoutes } from './routes/admin/ui.js'
import { clientConfigRoutes } from './routes/client-config.js'
import { consoleRoutes, type LoginLinks } from './routes/console.js'
import { consoleApiRoutes } from './routes/console-api.js'
import { jmapRoutes } from './routes/jmap.js'
import { consoleOAuthRoutes, oauthRoutes } from './routes/oauth.js'
import { trackingRoutes } from './routes/tracking.js'
import { unsubscribeRoutes } from './routes/unsubscribe.js'
import { v1AccountSettingsRoutes } from './routes/v1/account-settings.js'
import { v1AccountRoutes } from './routes/v1/accounts.js'
import { v1AddressRoutes } from './routes/v1/addresses.js'
import { v1AppRoutes } from './routes/v1/app.js'
import { v1CatchAllRoutes } from './routes/v1/catch-all.js'
import { v1DomainRoutes } from './routes/v1/domains.js'
import { v1EmailRoutes } from './routes/v1/emails.js'
import { v1InviteRoutes, v1SignupRoutes } from './routes/v1/invites.js'
import { v1MagicLinkRoutes } from './routes/v1/magic-links.js'
import { v1MessageRoutes } from './routes/v1/messages.js'
import { v1TemplateRoutes } from './routes/v1/templates.js'
import { v1WebhookRoutes } from './routes/v1/webhooks.js'
import { AccountService } from './services/accounts.js'
import { AppService } from './services/apps.js'
import { BaseAddressService } from './services/base-addresses.js'
import { CatchAllService } from './services/catch-all.js'
import { type DomainResolver, DomainService } from './services/domains.js'
import { EmailService } from './services/emails.js'
import { InviteService } from './services/invites.js'
import { MagicLinkService } from './services/magic-links.js'
import { MessageStore } from './services/messages.js'
import { OAuthService, serializeGrant } from './services/oauth.js'
import { PassTokenService } from './services/pass-tokens.js'
import { PassService } from './services/passes.js'
import { SetupService } from './services/setup.js'
import { WebhookService } from './services/webhooks.js'
import type { BlobStore } from './store/blobs.js'
import { TrackingTokens } from './tracking/tracking.js'
import type { AppEnv } from './types.js'
import { UnsubscribeTokens } from './unsubscribe/token.js'

export interface AppDeps {
  db: Db
  config: Pick<Config, 'ADMIN_TOKEN' | 'MAIL_BASE_DOMAIN' | 'MAX_MESSAGE_BYTES' | 'SMTP_HOSTNAME'> &
    Partial<
      Pick<
        Config,
        | 'FORWARD_MAX_TARGETS'
        | 'PUBLIC_API_URL'
        | 'BASE_DOMAIN_APP'
        | 'MAIL_CLIENT_HOST'
        | 'MTA_STS_MODE'
        | 'MTA_STS_MAX_AGE'
        | 'POP3_PORT'
        | 'POP3S_PORT'
      >
    >
  logger: Logger
  blobs: BlobStore
  /** Postgres LISTEN, for JMAP push. */
  listen?: Listen
  /** DNS lookups for custom domain verification (tests replace it). */
  resolver?: DomainResolver
  /** Rspamd scan of outgoing mail. */
  outboundScan?: OutboundScanOptions
  /** MCP OAuth state (tests replace the CIMD fetcher through it). */
  oauthService?: OAuthService
}

/** Where TLS reports for our domains go: our report sink address and the HTTPS endpoint. */
export const tlsRptRua = (baseDomain: string, publicApiUrl: string) =>
  `mailto:${TLS_REPORT_LOCAL_PART}@${baseDomain},${publicApiUrl}/tlsrpt`

export function createApp({
  db,
  config,
  logger,
  blobs,
  listen,
  resolver,
  outboundScan,
  oauthService,
}: AppDeps) {
  setBaseDomain(config.MAIL_BASE_DOMAIN)
  const apps = new AppService(db, config.MAIL_BASE_DOMAIN, config.BASE_DOMAIN_APP)
  const store = new MessageStore(db, blobs)
  const accounts = new AccountService(db, store)
  const queue = new OutboundQueue(db, blobs, outboundScan)
  const unsubscribeTokens = new UnsubscribeTokens(
    createHmac('sha256', config.ADMIN_TOKEN).update('unsubscribe').digest('hex'),
  )
  const publicApiUrl = config.PUBLIC_API_URL ?? `https://api.${config.MAIL_BASE_DOMAIN}`
  const trackingTokens = new TrackingTokens(
    createHmac('sha256', config.ADMIN_TOKEN).update('tracking').digest('hex'),
  )
  const emails = new EmailService(
    db,
    queue,
    store,
    logger,
    undefined,
    { tokens: unsubscribeTokens, baseUrl: publicApiUrl },
    { tokens: trackingTokens, baseUrl: publicApiUrl },
  )
  const invites = new InviteService(db, accounts, { emails, queue })
  const app = new Hono<AppEnv>()

  app.use('*', async (c, next) => {
    const start = performance.now()
    await next()
    logger.info('request', {
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      duration_ms: Math.round(performance.now() - start),
      app_id: c.var.app?.id,
    })
  })

  app.get('/health', (c) => c.json({ status: 'ok' }))
  app.get('/health/ready', async (c) => {
    await db.execute(sql`select 1`)
    return c.json({ status: 'ok' })
  })

  // Tenant routers, shared by the API (/v1, as the API key's app) and the admin panel
  // (/admin/apps/:appId/v1, as any app).
  const accountRoutes = v1AccountRoutes(accounts, {
    maxForwardTargets: config.FORWARD_MAX_TARGETS,
  })
  const messageRoutes = v1MessageRoutes(accounts, store, config.MAX_MESSAGE_BYTES)
  const accountSettingsRoutes = v1AccountSettingsRoutes(accounts, db)
  const domains = new DomainService(db, {
    mailBaseDomain: config.MAIL_BASE_DOMAIN,
    mxHost: config.SMTP_HOSTNAME ?? config.MAIL_BASE_DOMAIN,
    resolver,
    clientHost: config.MAIL_CLIENT_HOST,
    apiHost: new URL(publicApiUrl).hostname,
    tlsRptRua: tlsRptRua(config.MAIL_BASE_DOMAIN, publicApiUrl),
    pop3: (config.POP3_PORT ?? 0) > 0 || (config.POP3S_PORT ?? 0) > 0,
  })
  const webhookService = new WebhookService(db)
  const baseAddresses = new BaseAddressService(db)
  const domainRoutes = v1DomainRoutes(domains)
  const webhookRoutes = v1WebhookRoutes(webhookService)
  const addressRoutes = v1AddressRoutes(baseAddresses)
  const catchAllRoutes = v1CatchAllRoutes(new CatchAllService(db))
  const setup = new SetupService({
    apps,
    domains,
    addresses: baseAddresses,
    webhooks: webhookService,
    apiUrl: publicApiUrl,
  })

  // The panel's pages and login are public; everything else under /admin needs the token
  // or a panel session.
  const adminSessions = new AdminSessions(config.ADMIN_TOKEN)
  const guestSessions = new GuestSessions(config.ADMIN_TOKEN)
  const passes = new PassService(db)
  const passTokens = new PassTokenService(db)
  const oauth = oauthService ?? new OAuthService(db)
  const magicLinks = new MagicLinkService(db, emails, queue)
  // Guests' login links are magic links of the base domain app (`bira`).
  const loginApp = async () => {
    const slug = config.BASE_DOMAIN_APP
    const found = slug ? (await apps.list()).find((a) => a.slug === slug) : undefined
    if (!found) throw new Error('BASE_DOMAIN_APP is not set or has no app: cannot mail login links')
    return found
  }
  const loginLinks: LoginLinks = {
    async send(email) {
      await magicLinks.create(await loginApp(), {
        email,
        redirectUrl: `${publicApiUrl}/console/login/verify`,
      })
    },
    async verify(token) {
      return (await magicLinks.verify(await loginApp(), token)).email
    },
  }
  // The bare host (mail.<domain>, the API host) opens the panel.
  app.get('/', (c) => c.redirect('/console', 302))
  app.route('/admin/ui', adminUiRoutes())
  // OAuth for MCP clients (claude.ai custom connectors): discovery, register, token, consent.
  const oauthUrls = { issuer: publicApiUrl, resource: `${publicApiUrl}/mcp` }
  app.route('/', oauthRoutes({ oauth, urls: oauthUrls, logger }))
  app.route(
    '/console/oauth',
    consoleOAuthRoutes({
      oauth,
      urls: oauthUrls,
      adminSessions,
      guestSessions,
      passes,
      apps,
      logger,
    }),
  )
  app.route(
    '/mcp',
    mcpRoutes({
      adminToken: config.ADMIN_TOKEN,
      apps,
      passTokens,
      guestSessions,
      fetchApi: (req, env) => Promise.resolve(app.fetch(req, env)),
      apiUrl: publicApiUrl,
      logger,
      resourceMetadataUrl: `${publicApiUrl}/.well-known/oauth-protected-resource/mcp`,
      extraTokens: async (token) => {
        const sub = await oauth.verifyAccess(token)
        if (!sub) return null
        if (sub.appId) return { scope: 'app', subject: sub.appId }
        return sub.role === 'admin'
          ? { scope: 'admin' }
          : { scope: 'guest', subject: sub.passId as string }
      },
    }),
  )
  app.route(
    '/console/api',
    consoleApiRoutes({
      db,
      guestSessions,
      passes,
      apps,
      setup,
      addresses: baseAddresses,
      passTokens,
      oauth,
      mxHost: config.SMTP_HOSTNAME ?? config.MAIL_BASE_DOMAIN,
      tenant: [
        ['/accounts', accountRoutes],
        ['/accounts', messageRoutes],
        ['/accounts', accountSettingsRoutes],
        ['/domains', domainRoutes],
        ['/webhooks', webhookRoutes],
        ['/addresses', addressRoutes],
        ['/catch-all', catchAllRoutes],
      ],
    }),
  )
  app.route(
    '/console',
    consoleRoutes({
      adminToken: config.ADMIN_TOKEN,
      adminSessions,
      guestSessions,
      passes,
      loginLinks,
      logger,
    }),
  )
  app.use('/admin/*', adminAuth(config.ADMIN_TOKEN, adminSessions))
  app.route(
    '/admin/apps',
    adminAppRoutes(apps, db, config.SMTP_HOSTNAME ?? config.MAIL_BASE_DOMAIN),
  )

  // The admin acts as one app on its accounts, mail, domains and webhooks, through the same
  // tenant-scoped routes as the API.
  app.use('/admin/apps/:appId/v1/*', async (c, next) => {
    c.set('app', await apps.get(parseWith(z.uuid(), c.req.param('appId'))))
    await next()
  })
  app.route('/admin/apps/:appId/v1/accounts', accountRoutes)
  app.route('/admin/apps/:appId/v1/accounts', messageRoutes)
  app.route('/admin/apps/:appId/v1/accounts', accountSettingsRoutes)
  app.route('/admin/apps/:appId/v1/domains', domainRoutes)
  app.route('/admin/apps/:appId/v1/webhooks', webhookRoutes)
  app.route('/admin/apps/:appId/v1/addresses', addressRoutes)
  app.route('/admin/apps/:appId/v1/catch-all', catchAllRoutes)

  app.route('/admin/setup', adminSetupRoutes(setup, apps, baseAddresses))
  app.route('/admin/passes', adminPassRoutes(passes))
  app.get('/admin/oauth/grants', async (c) =>
    c.json({ grants: (await oauth.listGrants({ role: 'admin' })).map(serializeGrant) }),
  )
  app.delete('/admin/oauth/grants/:id', async (c) => {
    if (!(await oauth.revoke({ role: 'admin' }, parseWith(z.uuid(), c.req.param('id'))))) {
      throw new ApiError(404, 'not_found', 'Connection not found')
    }
    return c.json({ revoked: true })
  })
  app.route('/admin/feedback', adminFeedbackRoutes(db))
  app.route('/admin/logs', adminLogRoutes(db))
  app.route('/admin', adminOverviewRoutes(db))

  // Public: mail client autoconfiguration, MTA-STS policy and TLS reports.
  const mailHost = config.SMTP_HOSTNAME ?? config.MAIL_BASE_DOMAIN
  app.route(
    '/',
    clientConfigRoutes({
      db,
      logger,
      servers: {
        host: config.MAIL_CLIENT_HOST ?? mailHost,
        pop3: (config.POP3_PORT ?? 0) > 0 || (config.POP3S_PORT ?? 0) > 0,
      },
      sts: {
        mode: config.MTA_STS_MODE ?? 'testing',
        mx: [mailHost],
        maxAge: config.MTA_STS_MAX_AGE ?? 604_800,
      },
    }),
  )

  // Public: one-click unsubscribe links in mail (RFC 8058).
  app.route('/unsubscribe', unsubscribeRoutes(db, unsubscribeTokens, logger))
  app.route('/t', trackingRoutes(db, trackingTokens, logger))

  // Public: invite holders have no API key. Must stay above the API key middleware.
  app.route('/v1/signup', v1SignupRoutes(invites))
  app.use('/v1/*', appAuth(apps))
  app.route('/v1/app', v1AppRoutes())
  app.route('/v1/accounts', accountRoutes)
  app.route('/v1/accounts', messageRoutes)
  app.route('/v1/accounts', accountSettingsRoutes)
  app.route('/v1/emails', v1EmailRoutes(emails, db, config.MAX_MESSAGE_BYTES))
  app.route('/v1/invites', v1InviteRoutes(invites))
  app.route('/v1/templates', v1TemplateRoutes())
  app.route('/v1/domains', domainRoutes)
  app.route('/v1/magic-links', v1MagicLinkRoutes(magicLinks))
  app.route('/v1/webhooks', webhookRoutes)
  app.route('/v1/addresses', addressRoutes)
  app.route('/v1/catch-all', catchAllRoutes)

  const jmap = jmapRoutes({
    db,
    store,
    blobs,
    logger,
    queue,
    listen,
    maxMessageBytes: config.MAX_MESSAGE_BYTES,
  })
  // JMAP service discovery (RFC 8620 section 2.2). Answered directly instead of with a
  // redirect: browsers refuse to follow a redirect on a CORS preflight, and web clients
  // (Bulwark) send Authorization from another origin.
  app.on(['GET', 'OPTIONS'], '/.well-known/jmap', (c) =>
    jmap.fetch(new Request(new URL('/session', c.req.url), c.req.raw)),
  )
  app.route('/jmap', jmap)

  app.notFound((c) => c.json({ error: { code: 'not_found', message: 'Route not found' } }, 404))
  app.onError((err, c) => {
    if (err instanceof ApiError) {
      if (err.status >= 500) {
        const cause = err.cause as { message?: string; detail?: unknown } | undefined
        logger.error(err.message, {
          path: c.req.path,
          cause: cause?.message,
          detail: cause?.detail,
        })
      }
      const body: Record<string, unknown> = { code: err.code, message: err.message }
      if (err.details !== undefined) body.details = err.details
      return c.json({ error: body }, err.status)
    }
    logger.error('unhandled error', { path: c.req.path, error: String(err), stack: err.stack })
    return c.json({ error: { code: 'internal_error', message: 'Internal server error' } }, 500)
  })

  return app
}
