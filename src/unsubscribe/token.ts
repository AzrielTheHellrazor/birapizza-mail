import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * Unsubscribe tokens: `<base64url(appId|address)>.<hmac>`. Stateless, so no table is needed and
 * a link keeps working for as long as the secret stays the same.
 */
export class UnsubscribeTokens {
  constructor(private readonly secret: string) {}

  private mac(payload: string): string {
    return createHmac('sha256', this.secret).update(payload).digest('base64url').slice(0, 32)
  }

  create(appId: string, address: string): string {
    const payload = Buffer.from(`${appId}|${address.toLowerCase()}`).toString('base64url')
    return `${payload}.${this.mac(payload)}`
  }

  verify(token: string): { appId: string; address: string } | null {
    const [payload, mac] = token.split('.')
    if (!payload || !mac) return null
    const expected = Buffer.from(this.mac(payload))
    const given = Buffer.from(mac)
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null
    const [appId, address] = Buffer.from(payload, 'base64url').toString().split('|')
    return appId && address ? { appId, address } : null
  }
}
