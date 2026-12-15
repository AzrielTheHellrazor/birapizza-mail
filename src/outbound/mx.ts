import { promises as dns } from 'node:dns'

export interface MxHost {
  host: string
  priority: number
}

/** Resolves where to deliver mail for a domain. Throws `NoMxError` for permanent failures. */
export type MxResolver = (domain: string) => Promise<MxHost[]>

export class NoMxError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NoMxError'
  }
}

const PERMANENT_DNS = new Set(['ENOTFOUND', 'ENODATA'])

/**
 * RFC 5321 5.1: MX records by preference; if there are none, the domain itself (implicit MX).
 * A "null MX" (RFC 7505, a single `.` exchange) means the domain accepts no mail.
 */
export const dnsMxResolver: MxResolver = async (domain) => {
  try {
    const records = await dns.resolveMx(domain)
    if (records.length === 1 && (records[0]?.exchange === '' || records[0]?.exchange === '.')) {
      throw new NoMxError(`${domain} does not accept mail (null MX)`)
    }
    if (records.length > 0) {
      return records
        .map((r) => ({ host: r.exchange, priority: r.priority }))
        .sort((a, b) => a.priority - b.priority)
    }
  } catch (err) {
    if (err instanceof NoMxError) throw err
    const code = (err as NodeJS.ErrnoException).code ?? ''
    if (!PERMANENT_DNS.has(code)) throw err // temporary: retry later
  }
  // No MX: fall back to the address records of the domain itself.
  const [v4, v6] = await Promise.allSettled([dns.resolve4(domain), dns.resolve6(domain)])
  const hasAddress =
    (v4.status === 'fulfilled' && v4.value.length > 0) ||
    (v6.status === 'fulfilled' && v6.value.length > 0)
  if (!hasAddress) throw new NoMxError(`${domain} has no MX or address records`)
  return [{ host: domain, priority: 0 }]
}
