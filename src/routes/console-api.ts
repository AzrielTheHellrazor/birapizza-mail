import { Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import { createMiddleware } from 'hono/factory'
import { z } from 'zod'
import { ADMIN_UI_HEADER, GUEST_COOKIE, type GuestSessions } from '../admin/session.js'
import type { Db } from '../db/client.js'
import type { App, Pass } from '../db/schema.js'
import { baseDomain } from '../lib/base-domain.js'
import { ApiError, notFound, unauthorized } from '../lib/errors.js'
import { APP_FEATURES, featurePatchSchema } from '../lib/features.js'
import { localPartSchema } from '../lib/local-part.js'
import { appSlugSchema } from '../lib/slug.js'
import { parseBody, parseWith } from '../lib/validation.js'
import { LogQuerySchema, queryLogs } from '../logs/query.js'
import { type AppService, serializeApp, serializeKey } from '../services/apps.js'
import type { BaseAddressService } from '../services/base-addresses.js'
import { type OAuthService, serializeGrant } from '../services/oauth.js'
import { type PassTokenService, serializePassToken } from '../services/pass-tokens.js'
import {
  type PassService,
  passCeilings,
  passFeatures,
  passUsable,
  serializePass,
} from '../services/passes.js'
import { DEFAULT_DAILY_SEND_LIMIT, type SetupService, setupInputSchema } from '../services/setup.js'
import type { AppEnv } from '../types.js'
import { WEBHOOK_EVENTS } from '../webhooks/events.js'
import { appDnsRecords } from './admin/apps.js'

type GuestEnv = AppEnv & { Variables: { pass: Pass } }

const IdParam = z.uuid()
const nameSchema = z.string().trim().min(1).max(100)
const UpdateAppBody = z
  .object({
    name: nameSchema.optional(),
    features: featurePatchSchema.optional(),
    daily_send_limit: z.number().int().min(0).max(1_000_000).optional(),
    max_accounts: z.number().int().min(0).max(1_000_000).nullable().optional(),
    base_domain_access: z.boolean().optional(),
  })
  .refine((b) => Object.values(b).some((v) => v !== undefined), 'nothing to update')
const CreateKeyBody = z.object({ name: nameSchema })
const SlugQuery = z.object({ slug: z.string().max(64) })
const AddressQuery = z.object({ local_part: localPartSchema })

const overLimit = (message: string, path: string) =>
  new ApiError(422, 'over_limit', message, [{ path, message }])

/**
 * `/console/api`: what a guest (pass holder) may do in the console. Only the pass's own apps,
 * and every value within the pass's ceilings (K6). Uses the same services as the admin API.
 */
export function consoleApiRoutes(deps: {
  db: Db
  guestSessions: GuestSessions
  passes: PassService
  apps: AppService
  setup: SetupService
  addresses: BaseAddressService
  passTokens: PassTokenService
  oauth: OAuthService
  mxHost: string
  /** The tenant routers (accounts, messages, domains, webhooks, addresses), by path. */
  tenant: [string, Hono<AppEnv>][]
}) {
  const { db, guestSessions, passes, apps, setup, addresses } = deps

  const guestAuth = createMiddleware<GuestEnv>(async (c, next) => {
    const passId = guestSessions.verify(getCookie(c, GUEST_COOKIE))
    if (!passId || c.req.header(ADMIN_UI_HEADER) !== '1') throw unauthorized()
    const pass = await passes.get(passId).catch(() => null)
    if (!pass || !passUsable(pass)) throw unauthorized('This pass is not active')
    c.set('pass', pass)
    await next()
  })

  const ownApp = async (pass: Pass, raw: string | undefined): Promise<App> => {
    const app = await apps.get(parseWith(IdParam, raw)).catch(() => null)
    if (!app || app.ownerPassId !== pass.id) throw notFound('App')
    return app
  }

  const router = new Hono<GuestEnv>().use(guestAuth)

  router.get('/me', async (c) => {
    const pass = c.get('pass')
    const own = await passes.appsOf(pass.id)
    return c.json({ role: 'guest', pass: serializePass(pass, own.length) })
  })

  router.get('/setup/options', (c) => {
    const pass = c.get('pass')
    return c.json({
      base_domain: baseDomain() ?? null,
      features: APP_FEATURES,
      webhook_events: WEBHOOK_EVENTS,
      defaults: {
        daily_send_limit: Math.min(DEFAULT_DAILY_SEND_LIMIT, pass.maxDailySendLimit),
        max_accounts: pass.maxAccounts,
      },
      ceilings: {
        features: passFeatures(pass),
        max_daily_send_limit: pass.maxDailySendLimit,
        max_accounts: pass.maxAccounts,
        base_domain_access: pass.baseDomainAccess,
        max_apps: pass.maxApps,
      },
    })
  })
  router.get('/setup/slug', async (c) => {
    const { slug } = parseWith(SlugQuery, c.req.query())
    const parsed = appSlugSchema.safeParse(slug)
    if (!parsed.success) {
      return c.json({
        slug,
        valid: false,
        available: false,
        message: parsed.error.issues[0]?.message,
      })
    }
    const sub = baseDomain() ? `${slug}.${baseDomain()}` : null
    return c.json({
      slug,
      valid: true,
      available: await apps.slugAvailable(slug),
      mail_domain: sub,
    })
  })
  router.get('/setup/address', async (c) => {
    const q = parseWith(AddressQuery, c.req.query())
    return c.json(await addresses.availability(null, q.local_part))
  })
  router.post('/setup', async (c) => {
    const pass = c.get('pass')
    const body = await parseBody(c, setupInputSchema)
    await passes.assertCanOpenApp(pass)
    const result = await setup.setupApp(body, {
      ceilings: passCeilings(pass),
      ownerPassId: pass.id,
    })
    return c.json(result, 201)
  })

  router.get('/apps', async (c) =>
    c.json({ apps: (await passes.appsOf(c.get('pass').id)).map(serializeApp) }),
  )
  router.get('/apps/:id', async (c) =>
    c.json({ app: serializeApp(await ownApp(c.get('pass'), c.req.param('id'))) }),
  )
  router.patch('/apps/:id', async (c) => {
    const pass = c.get('pass')
    const app = await ownApp(pass, c.req.param('id'))
    const body = await parseBody(c, UpdateAppBody)
    const allowed = passFeatures(pass)
    for (const [f, on] of Object.entries(body.features ?? {})) {
      if (on && !allowed[f as keyof typeof allowed]) {
        throw overLimit(`The "${f}" feature is not allowed by your pass`, `features.${f}`)
      }
    }
    if (body.daily_send_limit !== undefined && body.daily_send_limit > pass.maxDailySendLimit) {
      throw overLimit(
        `daily_send_limit may be at most ${pass.maxDailySendLimit}`,
        'daily_send_limit',
      )
    }
    if (body.max_accounts !== undefined && pass.maxAccounts !== null) {
      if (body.max_accounts === null || body.max_accounts > pass.maxAccounts) {
        throw overLimit(`max_accounts may be at most ${pass.maxAccounts}`, 'max_accounts')
      }
    }
    if (body.base_domain_access && !pass.baseDomainAccess) {
      throw overLimit(
        `@${baseDomain()} addresses are not allowed by your pass`,
        'base_domain_access',
      )
    }
    const updated = await apps.update(app.id, {
      name: body.name,
      features: body.features,
      dailySendLimit: body.daily_send_limit,
      maxAccounts: body.max_accounts,
      baseDomainAccess: body.base_domain_access,
    })
    return c.json({ app: serializeApp(updated) })
  })
  router.get('/apps/:id/dns', async (c) =>
    c.json(await appDnsRecords(db, await ownApp(c.get('pass'), c.req.param('id')), deps.mxHost)),
  )
  router.post('/apps/:id/keys', async (c) => {
    const app = await ownApp(c.get('pass'), c.req.param('id'))
    const body = await parseBody(c, CreateKeyBody)
    const { key, record } = await apps.createKey(app.id, body.name)
    return c.json({ api_key: { ...serializeKey(record), key } }, 201)
  })
  router.get('/apps/:id/keys', async (c) => {
    const app = await ownApp(c.get('pass'), c.req.param('id'))
    return c.json({ api_keys: (await apps.listKeys(app.id)).map(serializeKey) })
  })
  router.delete('/apps/:id/keys/:keyId', async (c) => {
    const app = await ownApp(c.get('pass'), c.req.param('id'))
    const record = await apps.revokeKey(app.id, parseWith(IdParam, c.req.param('keyId')))
    return c.json({ api_key: serializeKey(record) })
  })

  // The guest acts as one of its apps through the same tenant routers as the API.
  router.use('/apps/:appId/v1/*', async (c, next) => {
    c.set('app', await ownApp(c.get('pass'), c.req.param('appId')))
    await next()
  })
  for (const [path, routes] of deps.tenant) router.route(`/apps/:appId/v1${path}`, routes)

  // Bearer tokens for MCP clients, acting as this guest.
  router.get('/tokens', async (c) =>
    c.json({ tokens: (await deps.passTokens.list(c.get('pass'))).map(serializePassToken) }),
  )
  router.post('/tokens', async (c) => {
    const body = await parseBody(c, CreateKeyBody)
    const { token, record } = await deps.passTokens.create(c.get('pass'), body.name)
    return c.json({ token: { ...serializePassToken(record), token } }, 201)
  })
  router.delete('/tokens/:id', async (c) => {
    const record = await deps.passTokens.revoke(
      c.get('pass'),
      parseWith(IdParam, c.req.param('id')),
    )
    return c.json({ token: serializePassToken(record) })
  })

  // OAuth connections (claude.ai connectors and the like) this guest allowed.
  router.get('/oauth/grants', async (c) => {
    const grants = await deps.oauth.listGrants({ role: 'guest', passId: c.get('pass').id })
    return c.json({ grants: grants.map(serializeGrant) })
  })
  router.delete('/oauth/grants/:id', async (c) => {
    const id = parseWith(IdParam, c.req.param('id'))
    if (!(await deps.oauth.revoke({ role: 'guest', passId: c.get('pass').id }, id))) {
      throw notFound('Connection')
    }
    return c.json({ revoked: true })
  })

  router.get('/logs', async (c) => {
    const own = (await passes.appsOf(c.get('pass').id)).map((a) => a.id)
    return c.json(await queryLogs(db, parseWith(LogQuerySchema, c.req.query()), own))
  })

  return router
}
