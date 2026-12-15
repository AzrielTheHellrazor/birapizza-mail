import type { Logger } from '../lib/logger.js'

export type AlertPriority = 'min' | 'low' | 'default' | 'high' | 'urgent'

export interface Alert {
  title: string
  message: string
  priority?: AlertPriority
  /** ntfy tags (emoji short codes or words). */
  tags?: string[]
  /**
   * Alerts with the same key are sent at most once per `repeatMs` (default 1 hour), so a
   * condition that stays true does not flood the phone.
   */
  key?: string
  repeatMs?: number
}

export interface Alerter {
  send(alert: Alert): Promise<void>
}

export interface NtfyOptions {
  /** Server base URL, e.g. https://ntfy.example.com */
  url: string
  topic: string
  /** Access token for a protected topic. */
  token?: string
  fetchFn?: typeof fetch
}

/**
 * Sends operator alerts. With ntfy configured they are pushed to the topic; they are always
 * logged as warnings too, so nothing is lost when ntfy is down or not set up.
 */
export class OpsAlerter implements Alerter {
  private readonly lastSent = new Map<string, number>()

  constructor(
    private readonly logger: Logger,
    private readonly ntfy?: NtfyOptions,
    private readonly now: () => number = Date.now,
  ) {}

  async send(alert: Alert): Promise<void> {
    if (alert.key) {
      const last = this.lastSent.get(alert.key)
      const repeat = alert.repeatMs ?? 3600_000
      if (last !== undefined && this.now() - last < repeat) return
      this.lastSent.set(alert.key, this.now())
    }
    this.logger.warn('alert', { title: alert.title, message: alert.message, key: alert.key })
    if (!this.ntfy) return
    const { url, topic, token, fetchFn = fetch } = this.ntfy
    try {
      const headers: Record<string, string> = {
        // ntfy reads non-ASCII titles only when RFC 2047 encoded.
        Title: `=?UTF-8?B?${Buffer.from(alert.title).toString('base64')}?=`,
        Priority: alert.priority ?? 'default',
      }
      if (alert.tags?.length) headers.Tags = alert.tags.join(',')
      if (token) headers.Authorization = `Bearer ${token}`
      const res = await fetchFn(`${url.replace(/\/+$/, '')}/${encodeURIComponent(topic)}`, {
        method: 'POST',
        headers,
        body: alert.message,
        signal: AbortSignal.timeout(10_000),
      })
      if (!res.ok) throw new Error(`ntfy answered ${res.status}`)
    } catch (err) {
      this.logger.error('alert delivery failed', { error: String(err), title: alert.title })
    }
  }
}

/** For tests and for code paths that do not need alerts. */
export const noAlerts: Alerter = { async send() {} }
