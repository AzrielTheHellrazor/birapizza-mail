import { getCookie } from 'hono/cookie'
import { createMiddleware } from 'hono/factory'
import { ADMIN_COOKIE, ADMIN_UI_HEADER, type AdminSessions } from '../admin/session.js'
import { parseApiKey } from '../lib/api-key.js'
import { safeEqual, sha256Hex } from '../lib/crypto.js'
import { forbidden, unauthorized } from '../lib/errors.js'
import type { AppService } from '../services/apps.js'
import type { AppEnv } from '../types.js'

/** Don't write `last_used_at` more often than this per key. */
const TOUCH_INTERVAL_MS = 60_000

function bearerToken(header: string | undefined): string | null {
  if (!header) return null
  const [scheme, token, ...rest] = header.trim().split(/\s+/)
  if (rest.length > 0 || scheme?.toLowerCase() !== 'bearer' || !token) return null
  return token
}

/**
 * Guards operator-only routes with the static ADMIN_TOKEN, or with an admin panel session
 * cookie. Cookie-authenticated requests must carry the panel's header (no cross-site forms).
 */
export function adminAuth(adminToken: string, sessions?: AdminSessions) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const token = bearerToken(c.req.header('authorization'))
    if (token) {
      if (!safeEqual(token, adminToken)) throw unauthorized()
      return next()
    }
    if (sessions?.verify(getCookie(c, ADMIN_COOKIE)) && c.req.header(ADMIN_UI_HEADER) === '1') {
      return next()
    }
    throw unauthorized()
  })
}

/** Authenticates an app API key and scopes the request to that app. */
export function appAuth(apps: AppService) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const token = bearerToken(c.req.header('authorization'))
    const parsed = token ? parseApiKey(token) : null
    if (!token || !parsed) throw unauthorized()

    const found = await apps.findKeyByPrefix(parsed.prefix)
    if (!found || !safeEqual(sha256Hex(token), found.key.keyHash) || found.key.revokedAt) {
      throw unauthorized()
    }
    if (found.app.status !== 'active') throw forbidden('This app is suspended')

    const lastUsed = found.key.lastUsedAt?.getTime() ?? 0
    if (Date.now() - lastUsed > TOUCH_INTERVAL_MS) await apps.touchKey(found.key.id)

    c.set('app', found.app)
    c.set('apiKeyId', found.key.id)
    await next()
  })
}
