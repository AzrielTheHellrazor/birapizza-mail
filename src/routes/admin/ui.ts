import type { Context } from 'hono'
import { Hono } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { loginHtml, PANEL_CSS, PANEL_HTML, PANEL_JS } from '../../admin/assets.js'
import { ADMIN_COOKIE, type AdminSessions, SESSION_TTL_SECONDS } from '../../admin/session.js'
import { safeEqual } from '../../lib/crypto.js'
import type { Logger } from '../../lib/logger.js'

const FAILS_PER_WINDOW = 10
const WINDOW_MS = 15 * 60_000

/** Same client key as the public signup limiter: the last X-Forwarded-For hop (Traefik). */
function clientIp(c: Context): string {
  const xff = c.req.header('x-forwarded-for')
  return xff?.split(',').pop()?.trim() || 'local'
}

function isHttps(c: Context): boolean {
  return c.req.header('x-forwarded-proto') === 'https' || new URL(c.req.url).protocol === 'https:'
}

const SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
}

/**
 * The admin panel at `/admin/ui`: a static page that calls the /admin JSON API with a
 * session cookie. Login takes ADMIN_TOKEN once; failures are limited per IP.
 * Mounted before `adminAuth`, so it does its own session check.
 */
export function adminUiRoutes(adminToken: string, sessions: AdminSessions, logger: Logger) {
  const failures = new Map<string, { n: number; until: number }>()

  const page = (c: Context, body: string, type: string, status: 200 | 401 | 429 = 200) =>
    c.body(body, status, { ...SECURITY_HEADERS, 'content-type': type })

  return new Hono()
    .get('/', (c) => {
      if (!sessions.verify(getCookie(c, ADMIN_COOKIE))) return c.redirect('/admin/ui/login')
      return page(c, PANEL_HTML, 'text/html; charset=utf-8')
    })
    .get('/app.js', (c) => page(c, PANEL_JS, 'text/javascript; charset=utf-8'))
    .get('/app.css', (c) => page(c, PANEL_CSS, 'text/css; charset=utf-8'))
    .get('/login', (c) => page(c, loginHtml(), 'text/html; charset=utf-8'))
    .post('/login', async (c) => {
      const ip = clientIp(c)
      const now = Date.now()
      const f = failures.get(ip)
      if (f && f.until > now && f.n >= FAILS_PER_WINDOW) {
        return page(
          c,
          loginHtml('Çok fazla hatalı deneme. 15 dakika sonra tekrar dene.'),
          'text/html; charset=utf-8',
          429,
        )
      }
      const form = await c.req.parseBody()
      const token = typeof form.token === 'string' ? form.token.trim() : ''
      if (!token || !safeEqual(token, adminToken)) {
        const cur = f && f.until > now ? f : { n: 0, until: now + WINDOW_MS }
        cur.n++
        failures.set(ip, cur)
        if (failures.size > 10_000) failures.clear()
        logger.warn('admin login failed', { remote_ip: ip })
        return page(c, loginHtml('Token hatalı.'), 'text/html; charset=utf-8', 401)
      }
      failures.delete(ip)
      setCookie(c, ADMIN_COOKIE, sessions.issue(now), {
        path: '/admin',
        httpOnly: true,
        secure: isHttps(c),
        sameSite: 'Strict',
        maxAge: SESSION_TTL_SECONDS,
      })
      logger.info('admin login', { remote_ip: ip })
      return c.redirect('/admin/ui')
    })
    .post('/logout', (c) => {
      deleteCookie(c, ADMIN_COOKIE, { path: '/admin' })
      return c.redirect('/admin/ui/login')
    })
}
