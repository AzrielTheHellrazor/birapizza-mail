import { promises as dns } from 'node:dns'
import { parsePolicy, parseStsRecord, type StsPolicy } from '../protocols/mta-sts.js'

export interface MtaStsResolverOptions {
  /** TXT lookup; tests replace it. */
  resolveTxt?: (name: string) => Promise<string[][]>
  /** Policy fetch; tests replace it. Must not follow redirects (RFC 8461 3.3). */
  fetchPolicy?: (domain: string) => Promise<string>
  now?: () => number
}

const MAX_POLICY_BYTES = 64 * 1024

/** HTTPS GET of https://mta-sts.<domain>/.well-known/mta-sts.txt with a verified certificate. */
async function httpsPolicy(domain: string): Promise<string> {
  const res = await fetch(`https://mta-sts.${domain}/.well-known/mta-sts.txt`, {
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  })
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`)
  if (!/^text\/plain/i.test(res.headers.get('content-type') ?? '')) {
    throw new Error('policy is not text/plain')
  }
  const text = await res.text()
  if (text.length > MAX_POLICY_BYTES) throw new Error('policy too large')
  return text
}

interface Cached {
  id: string
  policy: StsPolicy
  expires: number
}

/**
 * Finds a recipient domain's MTA-STS policy (RFC 8461 section 5). Policies are cached for their
 * max_age and refetched when the `_mta-sts` TXT id changes. A domain without a TXT record keeps
 * its unexpired cached policy, so an attacker cannot switch it off by blocking DNS.
 */
export class MtaStsResolver {
  private readonly cache = new Map<string, Cached>()
  private readonly resolveTxt: (name: string) => Promise<string[][]>
  private readonly fetchPolicy: (domain: string) => Promise<string>
  private readonly now: () => number

  constructor(o: MtaStsResolverOptions = {}) {
    this.resolveTxt = o.resolveTxt ?? ((name) => dns.resolveTxt(name))
    this.fetchPolicy = o.fetchPolicy ?? httpsPolicy
    this.now = o.now ?? Date.now
  }

  async policyFor(rawDomain: string): Promise<StsPolicy | null> {
    const domain = rawDomain.toLowerCase().replace(/\.$/, '')
    const t = this.now()
    let cached = this.cache.get(domain)
    if (cached && cached.expires <= t) {
      this.cache.delete(domain)
      cached = undefined
    }
    let id: string | null = null
    try {
      const records = (await this.resolveTxt(`_mta-sts.${domain}`)).map((r) => r.join(''))
      const ids = records.map(parseStsRecord).filter((x): x is string => x !== null)
      // Exactly one STSv1 record (RFC 8461 3.1); anything else counts as no record.
      id = ids.length === 1 ? (ids[0] ?? null) : null
    } catch {
      id = null
    }
    if (!id) return cached?.policy ?? null
    if (cached && cached.id === id) return cached.policy
    try {
      const policy = parsePolicy(await this.fetchPolicy(domain))
      if (!policy) return cached?.policy ?? null
      this.cache.set(domain, { id, policy, expires: t + policy.maxAge * 1000 })
      return policy
    } catch {
      return cached?.policy ?? null
    }
  }
}
