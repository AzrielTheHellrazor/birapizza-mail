import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * Open and click tracking (decision Y5): off by default, per send or per app, never for
 * sign-in mail. Links point at the public API host; tokens are signed, so the click redirect
 * cannot be abused as an open redirect.
 */

export type TrackingKind = 'o' | 'c'

export interface TrackingTarget {
  kind: TrackingKind
  messageId: string
  /** The recipient, or `*` for a message to several recipients (one body for all). */
  recipient: string
  url?: string
}

export class TrackingTokens {
  constructor(private readonly secret: string) {}

  private mac(payload: string): string {
    return createHmac('sha256', this.secret).update(payload).digest('base64url').slice(0, 22)
  }

  create(t: TrackingTarget): string {
    const parts = [t.kind, t.messageId, t.recipient, ...(t.url ? [t.url] : [])]
    const payload = Buffer.from(JSON.stringify(parts)).toString('base64url')
    return `${payload}.${this.mac(payload)}`
  }

  verify(token: string): TrackingTarget | null {
    const [payload, mac] = token.split('.')
    if (!payload || !mac) return null
    const expected = Buffer.from(this.mac(payload))
    const given = Buffer.from(mac)
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null
    try {
      const [kind, messageId, recipient, url] = JSON.parse(
        Buffer.from(payload, 'base64url').toString(),
      ) as string[]
      if ((kind !== 'o' && kind !== 'c') || !messageId || !recipient) return null
      if (kind === 'c' && !/^https?:\/\//i.test(url ?? '')) return null
      return { kind, messageId, recipient, ...(kind === 'c' ? { url } : {}) }
    } catch {
      return null
    }
  }
}

const decodeAttr = (v: string) =>
  v
    .replaceAll('&amp;', '&')
    .replaceAll('&#38;', '&')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
const encodeAttr = (v: string) => v.replaceAll('&', '&amp;').replaceAll('"', '&quot;')

/**
 * Rewrites the http(s) links of an HTML body to click-tracking links and/or adds an open pixel.
 * Links with `data-no-track` and our own unsubscribe links stay as they are.
 */
export function addTracking(
  html: string,
  opts: {
    messageId: string
    recipient: string
    opens: boolean
    clicks: boolean
    tokens: TrackingTokens
    baseUrl: string
  },
): string {
  const base = opts.baseUrl.replace(/\/+$/, '')
  const target = { messageId: opts.messageId, recipient: opts.recipient }
  let out = html
  if (opts.clicks) {
    out = out.replace(
      /<a\b([^>]*?)\shref\s*=\s*(["'])(https?:\/\/[^"']+)\2([^>]*)>/gi,
      (tag, before: string, _q: string, href: string, after: string) => {
        if (/\bdata-no-track\b/i.test(before + after)) return tag
        const url = decodeAttr(href)
        if (url.startsWith(`${base}/unsubscribe/`) || url.startsWith(`${base}/t/`)) return tag
        const link = `${base}/t/c/${opts.tokens.create({ kind: 'c', ...target, url })}`
        return `<a${before} href="${encodeAttr(link)}"${after}>`
      },
    )
  }
  if (opts.opens) {
    const pixel = `<img src="${base}/t/o/${opts.tokens.create({ kind: 'o', ...target })}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0" />`
    const close = out.search(/<\/body\s*>/i)
    out = close >= 0 ? `${out.slice(0, close)}${pixel}${out.slice(close)}` : `${out}${pixel}`
  }
  return out
}

/** Requests that are most likely security scanners or prefetchers, not a person. */
const MACHINE_UA =
  /bot\b|crawl|spider|slurp|preview|scanner|proofpoint|mimecast|barracuda|safelinks|urldefense|python-requests|curl\/|wget|headless|go-http-client|java\/|okhttp|libwww/i

export function looksLikeMachine(userAgent: string | undefined, method: string): boolean {
  if (method === 'HEAD') return true
  if (!userAgent?.trim()) return true
  return MACHINE_UA.test(userAgent)
}

/** A transparent 1x1 GIF. */
export const PIXEL_GIF = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64',
)
