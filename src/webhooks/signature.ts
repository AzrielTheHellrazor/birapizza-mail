import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

/**
 * Webhook signing compatible with Standard Webhooks (https://www.standardwebhooks.com), the scheme
 * Resend uses through Svix: `v1,<base64 HMAC-SHA256("<id>.<timestamp>.<body>")>`.
 */
export const SECRET_PREFIX = 'whsec_'

export function generateWebhookSecret(): string {
  return SECRET_PREFIX + randomBytes(24).toString('base64')
}

function keyOf(secret: string): Buffer {
  return Buffer.from(
    secret.startsWith(SECRET_PREFIX) ? secret.slice(SECRET_PREFIX.length) : secret,
    'base64',
  )
}

export function signWebhook(secret: string, id: string, timestamp: number, body: string): string {
  const mac = createHmac('sha256', keyOf(secret))
    .update(`${id}.${timestamp}.${body}`)
    .digest('base64')
  return `v1,${mac}`
}

/** Headers for one delivery; `svix-*` duplicates let Resend/Svix verifiers work unchanged. */
export function webhookHeaders(secret: string, id: string, timestamp: number, body: string) {
  const signature = signWebhook(secret, id, timestamp, body)
  return {
    'webhook-id': id,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': signature,
    'svix-id': id,
    'svix-timestamp': String(timestamp),
    'svix-signature': signature,
  }
}

/** Verifies a received webhook; `toleranceSeconds` guards against replays. */
export function verifyWebhook(
  secret: string,
  headers: { id: string; timestamp: string; signature: string },
  body: string,
  opts: { toleranceSeconds?: number; now?: number } = {},
): boolean {
  const ts = Number(headers.timestamp)
  const now = opts.now ?? Math.floor(Date.now() / 1000)
  if (!Number.isInteger(ts) || Math.abs(now - ts) > (opts.toleranceSeconds ?? 300)) return false
  const expected = Buffer.from(signWebhook(secret, headers.id, ts, body).slice(3))
  return headers.signature.split(' ').some((part) => {
    const [version, sig] = part.split(',')
    if (version !== 'v1' || !sig) return false
    const given = Buffer.from(sig)
    return given.length === expected.length && timingSafeEqual(given, expected)
  })
}
