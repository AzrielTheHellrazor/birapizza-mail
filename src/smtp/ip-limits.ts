/** Limits per client address: open connections, and new connections per minute. */
export interface IpLimitOptions {
  maxConnections: number
  connectionsPerMinute: number
  now?: () => number
}

/**
 * IPv6 clients usually hold a whole /64, so they are counted per /64 rather than per address.
 */
export function ipKey(ip: string): string {
  const addr = ip.startsWith('::ffff:') ? ip.slice(7) : ip
  if (!addr.includes(':')) return addr
  const [head = '', tail = ''] = addr.split('::')
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const groups = addr.includes('::')
    ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right]
    : left
  return `${groups
    .slice(0, 4)
    .map((g) => Number.parseInt(g || '0', 16).toString(16))
    .join(':')}::/64`
}

export class IpLimiter {
  private readonly open = new Map<string, number>()
  private readonly recent = new Map<string, number[]>()
  private readonly now: () => number

  constructor(private readonly opts: IpLimitOptions) {
    this.now = opts.now ?? Date.now
  }

  /** Registers a new connection, or returns why it is refused. */
  connect(ip: string): { ok: true } | { ok: false; reason: string } {
    if (this.recent.size > 10_000) this.prune()
    const key = ipKey(ip)
    const t = this.now()
    const times = (this.recent.get(key) ?? []).filter((x) => t - x < 60_000)
    if ((this.open.get(key) ?? 0) >= this.opts.maxConnections) {
      this.recent.set(key, times)
      return { ok: false, reason: 'too many connections' }
    }
    if (times.length >= this.opts.connectionsPerMinute) {
      this.recent.set(key, times)
      return { ok: false, reason: 'connection rate' }
    }
    times.push(t)
    this.recent.set(key, times)
    this.open.set(key, (this.open.get(key) ?? 0) + 1)
    return { ok: true }
  }

  disconnect(ip: string): void {
    const key = ipKey(ip)
    const n = (this.open.get(key) ?? 0) - 1
    if (n > 0) this.open.set(key, n)
    else this.open.delete(key)
  }

  /** Forgets addresses with no connection in the last minute. */
  prune(): void {
    const t = this.now()
    for (const [key, times] of this.recent) {
      const left = times.filter((x) => t - x < 60_000)
      if (left.length === 0) this.recent.delete(key)
      else this.recent.set(key, left)
    }
  }
}
