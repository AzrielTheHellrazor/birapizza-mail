import type { Context } from 'hono'
import { Hono } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { z } from 'zod'
import { loginHtml, PANEL_CSS, PANEL_JS, panelHtml } from '../admin/assets.js'
import {
  ADMIN_COOKIE,
  type AdminSessions,
  GUEST_COOKIE,
  type GuestSessions,
  SESSION_TTL_SECONDS,
} from '../admin/session.js'
import { t } from '../i18n/index.js'
import { safeEqual } from '../lib/crypto.js'
import { ApiError } from '../lib/errors.js'
import type { Logger } from '../lib/logger.js'
import { type PassService, passUsable } from '../services/passes.js'

const FAILS_PER_WINDOW = 10
const WINDOW_MS = 15 * 60_000

/** Same client key as the public signup limiter: the last X-Forwarded-For hop (Traefik). */
export function clientIp(c: Context): string {
  const xff = c.req.header('x-forwarded-for')
  return xff?.split(',').pop()?.trim() || 'local'
}

function isHttps(c: Context): boolean {
  return c.req.header('x-forwarded-proto') === 'https' || new URL(c.req.url).protocol === 'https:'
}

export const SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
}

/** Sends and checks the guests' login links (magic links of the base domain app). */
export interface LoginLinks {
  send(email: string): Promise<void>
  /** The email the token was sent to; throws when it is not valid. */
  verify(token: string): Promise<string>
}

const Email = z.email().max(320)

/** Where a login may continue: only the OAuth consent page (no open redirects). */
export function safeNext(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 4000) return undefined
  return value.startsWith('/console/oauth?') ? value : undefined
}

/**
 * The console at `/console` (K4): one panel for the admin and for guests, screens by role.
 * Admins log in with ADMIN_TOKEN; guests with their pass code the first time (it is bound to
 * their email), later with a link mailed to that email (K2). Failures are limited per IP.
 */
export function consoleRoutes(deps: {
  adminToken: string
  adminSessions: AdminSessions
  guestSessions: GuestSessions
  passes: PassService
  loginLinks: LoginLinks
  logger: Logger
}) {
  const { adminToken, adminSessions, guestSessions, passes, loginLinks, logger } = deps
  const failures = new Map<string, { n: number; until: number }>()
  const html = 'text/html; charset=utf-8'

  const page = (c: Context, body: string, type: string, status: 200 | 401 | 429 = 200) =>
    c.body(body, status, { ...SECURITY_HEADERS, 'content-type': type })
  const loginPage = (
    c: Context,
    opts: { error?: string; info?: string },
    status: 200 | 401 | 429 = 200,
    next?: string,
  ) => page(c, loginHtml({ ...opts, next }), html, status)

  /** Returns a response when the IP is locked out; otherwise null. */
  const locked = (c: Context) => {
    const f = failures.get(clientIp(c))
    if (f && f.until > Date.now() && f.n >= FAILS_PER_WINDOW) {
      return loginPage(c, { error: t('Too many failed attempts. Try again in 15 minutes.') }, 429)
    }
    return null
  }
  const fail = (c: Context) => {
    const ip = clientIp(c)
    const now = Date.now()
    const f = failures.get(ip)
    const cur = f && f.until > now ? f : { n: 0, until: now + WINDOW_MS }
    cur.n++
    failures.set(ip, cur)
    if (failures.size > 10_000) failures.clear()
  }
  const cookieOpts = (c: Context, path: string) => ({
    path,
    httpOnly: true,
    secure: isHttps(c),
    sameSite: 'Strict' as const,
    maxAge: SESSION_TTL_SECONDS,
  })
  const startGuest = (c: Context, passId: string, next?: string) => {
    setCookie(c, GUEST_COOKIE, guestSessions.issue(passId), cookieOpts(c, '/console'))
    return c.redirect(next ?? '/console')
  }
  const role = async (c: Context): Promise<'admin' | 'guest' | null> => {
    if (adminSessions.verify(getCookie(c, ADMIN_COOKIE))) return 'admin'
    const passId = guestSessions.verify(getCookie(c, GUEST_COOKIE))
    if (!passId) return null
    const pass = await passes.get(passId).catch(() => null)
    return pass && passUsable(pass) ? 'guest' : null
  }

  return new Hono()
    .get('/', async (c) => {
      if (!(await role(c))) return c.redirect('/console/login')
      return page(c, panelHtml(), html)
    })
    .get('/app.js', (c) => page(c, PANEL_JS, 'text/javascript; charset=utf-8'))
    .get('/app.css', (c) => page(c, PANEL_CSS, 'text/css; charset=utf-8'))
    .get('/whoami', async (c) => {
      const r = await role(c)
      return r ? c.json({ role: r }) : c.json({ error: { code: 'unauthorized' } }, 401)
    })
    .get('/login', (c) => loginPage(c, {}, 200, safeNext(c.req.query('next'))))
    .post('/login/admin', async (c) => {
      const lock = locked(c)
      if (lock) return lock
      const form = await c.req.parseBody()
      const next = safeNext(form.next)
      const token = typeof form.token === 'string' ? form.token.trim() : ''
      if (!token || !safeEqual(token, adminToken)) {
        fail(c)
        logger.warn('admin login failed', { remote_ip: clientIp(c) })
        return loginPage(c, { error: t('Wrong token.') }, 401, next)
      }
      failures.delete(clientIp(c))
      // Path `/`: the page lives under /console, its API under /admin.
      setCookie(c, ADMIN_COOKIE, adminSessions.issue(), cookieOpts(c, '/'))
      logger.info('admin login', { remote_ip: clientIp(c) })
      return c.redirect(next ?? '/console')
    })
    .post('/login/pass', async (c) => {
      const lock = locked(c)
      if (lock) return lock
      const form = await c.req.parseBody()
      const next = safeNext(form.next)
      const code = typeof form.code === 'string' ? form.code : ''
      const email = Email.safeParse(typeof form.email === 'string' ? form.email.trim() : '')
      if (!code || !email.success) {
        return loginPage(c, { error: 'Kod ve e-posta gerekli.' }, 401, next)
      }
      try {
        const pass = await passes.bindCode(code, email.data)
        logger.info('guest pass bound', { pass_id: pass.id, remote_ip: clientIp(c) })
        return startGuest(c, pass.id, next)
      } catch (err) {
        if (!(err instanceof ApiError)) throw err
        if (err.code === 'invalid_pass') fail(c)
        const error =
          err.code === 'invalid_pass'
            ? t('Invalid invite code.')
            : err.code === 'pass_bound'
              ? t('This invite code was already used. Ask for a sign-in link by email.')
              : t('Another invite is bound to this email.')
        return loginPage(c, { error }, 401, next)
      }
    })
    .post('/login/email', async (c) => {
      const form = await c.req.parseBody()
      const email = Email.safeParse(typeof form.email === 'string' ? form.email.trim() : '')
      if (!email.success) return loginPage(c, { error: t('Enter a valid email address.') }, 401)
      const pass = await passes.findByEmail(email.data)
      if (pass) {
        await loginLinks.send(email.data).catch((err) => {
          logger.warn('guest login link not sent', { pass_id: pass.id, error: String(err) })
        })
      }
      // Same answer either way: the page does not tell which emails have a pass.
      return loginPage(c, {
        info: t('If an invite is bound to this email, a sign-in link was sent.'),
      })
    })
    .get('/login/verify', async (c) => {
      const token = c.req.query('token') ?? ''
      const email = token ? await loginLinks.verify(token).catch(() => null) : null
      const pass = email ? await passes.findByEmail(email) : null
      if (!pass) return loginPage(c, { error: t('The link is invalid or expired.') }, 401)
      await passes.touchLogin(pass.id)
      logger.info('guest login', { pass_id: pass.id, remote_ip: clientIp(c) })
      return startGuest(c, pass.id)
    })
    .post('/logout', (c) => {
      deleteCookie(c, ADMIN_COOKIE, { path: '/' })
      deleteCookie(c, GUEST_COOKIE, { path: '/console' })
      return c.redirect('/console/login')
    })
}
