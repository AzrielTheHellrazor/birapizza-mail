import { promises as dns } from 'node:dns'
import { isIPv4, isIPv6 } from 'node:net'
import type { Alerter } from '../alerts/alerter.js'
import { tf } from '../i18n/index.js'
import type { Logger } from '../lib/logger.js'

/** DNS blocklists that list sending IPs. `v6` marks lists that also take IPv6 queries. */
const PUBLIC_IP_LISTS: { zone: string; name: string; v6?: boolean }[] = [
  { zone: 'b.barracudacentral.org', name: 'Barracuda' },
  { zone: 'bl.spamcop.net', name: 'SpamCop' },
  { zone: 'psbl.surriel.com', name: 'PSBL' },
  { zone: 'bl.mailspike.net', name: 'Mailspike' },
  { zone: 'dnsbl-1.uceprotect.net', name: 'UCEPROTECT-1' },
]

export interface BlocklistHit {
  list: string
  /** The IP address or domain that is listed. */
  target: string
  codes: string[]
}

export type Resolve4 = (name: string) => Promise<string[]>

export interface BlocklistOptions {
  /** Our outbound IP addresses. */
  ips: string[]
  /** Our sending domains, checked against the Spamhaus DBL. */
  domains: string[]
  /** Spamhaus Data Query Service key; without it Spamhaus is not checked. */
  dqsKey?: string
  intervalMs?: number
  resolve4?: Resolve4
}

/** `1.2.3.4` → `4.3.2.1`; IPv6 → reversed nibbles. */
export function reverseIp(ip: string): string {
  if (isIPv4(ip)) return ip.split('.').reverse().join('.')
  if (!isIPv6(ip)) throw new Error(`not an IP address: ${ip}`)
  const [head = '', tail = ''] = ip.split('::')
  const h = head ? head.split(':') : []
  const t = tail ? tail.split(':') : []
  const groups = ip.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h
  return groups
    .map((g) => g.padStart(4, '0'))
    .join('')
    .split('')
    .reverse()
    .join('.')
}

/**
 * Checks hourly whether our IPs or domains appear on DNS blocklists and alerts when they do.
 * Answers in 127.255.255.0/24 are Spamhaus errors (bad key, refused resolver), not listings.
 */
export class BlocklistMonitor {
  private timer: NodeJS.Timeout | null = null
  private readonly resolve4: Resolve4

  constructor(
    private readonly o: BlocklistOptions,
    private readonly alerter: Alerter,
    private readonly logger: Logger,
  ) {
    this.resolve4 = o.resolve4 ?? ((name) => dns.resolve4(name))
  }

  start(): void {
    const loop = async () => {
      await this.check().catch((err) =>
        this.logger.error('blocklist check failed', { error: String(err) }),
      )
      if (this.timer !== null) this.timer = setTimeout(loop, this.o.intervalMs ?? 3600_000)
    }
    this.timer = setTimeout(loop, 60_000)
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  /** The queries to make: `[list name, target, DNS name]`. */
  queries(): [string, string, string][] {
    const out: [string, string, string][] = []
    const key = this.o.dqsKey
    for (const ip of this.o.ips) {
      const rev = reverseIp(ip)
      if (key) out.push(['Spamhaus ZEN', ip, `${rev}.${key}.zen.dq.spamhaus.net`])
      for (const l of PUBLIC_IP_LISTS) {
        if (isIPv4(ip) || l.v6) out.push([l.name, ip, `${rev}.${l.zone}`])
      }
    }
    if (key) {
      for (const d of this.o.domains)
        out.push(['Spamhaus DBL', d, `${d}.${key}.dbl.dq.spamhaus.net`])
    }
    return out
  }

  async check(): Promise<BlocklistHit[]> {
    const hits: BlocklistHit[] = []
    let failed = 0
    await Promise.all(
      this.queries().map(async ([list, target, name]) => {
        let codes: string[]
        try {
          codes = await this.resolve4(name)
        } catch (err) {
          const code = (err as { code?: string }).code
          if (code !== 'ENOTFOUND' && code !== 'ENODATA') {
            failed++
            this.logger.warn('blocklist query failed', { list, target, error: String(err) })
          }
          return
        }
        const errors = codes.filter((c) => c.startsWith('127.255.255.'))
        if (errors.length) {
          failed++
          this.logger.error('blocklist refused the query', { list, target, codes: errors })
          await this.alerter.send({
            title: tf('{list} refused the query', { list }),
            message: tf(
              '{list} returned an error code for {target} ({codes}). Check the DQS key.',
              { list, target, codes: errors.join(', ') },
            ),
            priority: 'default',
            key: `dnsbl-error:${list}`,
            repeatMs: 24 * 3600_000,
          })
        }
        const listed = codes.filter((c) => c.startsWith('127.') && !c.startsWith('127.255.255.'))
        if (listed.length) hits.push({ list, target, codes: listed })
      }),
    )
    for (const h of hits) {
      this.logger.error('listed on blocklist', { ...h })
      await this.alerter.send({
        title: tf('Blocklisted: {target}', { target: h.target }),
        message: tf(
          '{target} is on {list} ({codes}). Delivery may suffer; find the cause and request delisting.',
          { target: h.target, list: h.list, codes: h.codes.join(', ') },
        ),
        priority: 'urgent',
        tags: ['rotating_light'],
        key: `dnsbl:${h.list}:${h.target}`,
        repeatMs: 6 * 3600_000,
      })
    }
    const queries = this.queries().length
    // A failed query (SERVFAIL, refused key) is not evidence of a clean result.
    if (hits.length === 0 && failed === 0) this.logger.info('blocklist check clean', { queries })
    else if (hits.length === 0) this.logger.warn('blocklist check incomplete', { queries, failed })
    return hits
  }
}
