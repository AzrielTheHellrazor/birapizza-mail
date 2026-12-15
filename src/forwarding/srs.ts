import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * Sender Rewriting Scheme (SRS0, as in libsrs2 / Postfix postsrsd). A forwarded message keeps its
 * original From header but gets an envelope sender of our domain, so SPF passes at the next hop.
 * Bounces come back to `SRS0=HHHH=TT=domain=local@ourdomain`; the hash proves we made the address
 * and the timestamp limits how long it stays valid.
 */

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const DAY_MS = 86_400_000
/** Bounce addresses stay valid for this many days. */
const MAX_AGE_DAYS = 21

function timestamp(now: Date): string {
  const days = Math.floor(now.getTime() / DAY_MS) % 1024
  return (B32[days >> 5] ?? 'A') + (B32[days & 31] ?? 'A')
}

function ageDays(tt: string, now: Date): number | null {
  if (tt.length !== 2) return null
  const hi = B32.indexOf(tt[0]?.toUpperCase() ?? '')
  const lo = B32.indexOf(tt[1]?.toUpperCase() ?? '')
  if (hi < 0 || lo < 0) return null
  const then = (hi << 5) | lo
  const today = Math.floor(now.getTime() / DAY_MS) % 1024
  return (today - then + 1024) % 1024
}

export interface SrsAddress {
  /** The original envelope sender. */
  sender: string
}

export class Srs {
  constructor(private readonly secret: string) {}

  private hash(tt: string, domain: string, local: string): string {
    return createHmac('sha256', this.secret)
      .update(`${tt.toUpperCase()}=${domain.toLowerCase()}=${local.toLowerCase()}`)
      .digest('base64url')
      .slice(0, 4)
  }

  /** Rewrites `sender` into an address of `ourDomain`. */
  forward(sender: string, ourDomain: string, now = new Date()): string {
    const at = sender.lastIndexOf('@')
    const local = sender.slice(0, at)
    const domain = sender.slice(at + 1).toLowerCase()
    const tt = timestamp(now)
    return `SRS0=${this.hash(tt, domain, local)}=${tt}=${domain}=${local}@${ourDomain}`
  }

  /** True when the local part looks like an SRS address (valid or not). */
  static isSrs(localPart: string): boolean {
    return /^srs[01][=+-]/i.test(localPart)
  }

  /** Decodes and verifies an SRS0 local part; null if forged, malformed or expired. */
  reverse(localPart: string, now = new Date()): SrsAddress | null {
    const m = /^SRS0[=+-]([^=]{4})=([^=]{2})=([^=]+)=(.+)$/i.exec(localPart)
    if (!m) return null
    const [, hh = '', tt = '', domain = '', local = ''] = m
    const expected = this.hash(tt, domain, local)
    // Mail systems may lowercase the local part; compare case-insensitively like libsrs2.
    const a = Buffer.from(expected.toLowerCase())
    const b = Buffer.from(hh.toLowerCase())
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null
    const age = ageDays(tt, now)
    if (age === null || age > MAX_AGE_DAYS) return null
    return { sender: `${local}@${domain}` }
  }
}
