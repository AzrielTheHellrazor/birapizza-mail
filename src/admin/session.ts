import { createHmac } from 'node:crypto'
import { safeEqual } from '../lib/crypto.js'

/** Cookie of the admin panel. Path-scoped to /admin, HttpOnly, SameSite=Strict. */
export const ADMIN_COOKIE = 'biramail_admin'
/** Header the panel sends on every API call; cookie-authenticated writes need it (CSRF). */
export const ADMIN_UI_HEADER = 'x-biramail-ui'
export const SESSION_TTL_SECONDS = 12 * 3600

/**
 * Stateless panel session: `<expiry>.<hmac>`, keyed by ADMIN_TOKEN, so rotating the token
 * logs every browser out. The token itself never sits in the cookie.
 */
export class AdminSessions {
  constructor(private readonly adminToken: string) {}

  issue(now = Date.now()): string {
    const exp = Math.floor(now / 1000) + SESSION_TTL_SECONDS
    return `${exp}.${this.sign(exp)}`
  }

  verify(value: string | undefined, now = Date.now()): boolean {
    if (!value) return false
    const [expRaw, sig, ...rest] = value.split('.')
    if (rest.length > 0 || !expRaw || !sig || !/^\d{1,12}$/.test(expRaw)) return false
    const exp = Number(expRaw)
    if (exp * 1000 <= now) return false
    return safeEqual(sig, this.sign(exp))
  }

  private sign(exp: number) {
    return createHmac('sha256', this.adminToken).update(`admin-session:${exp}`).digest('base64url')
  }
}
