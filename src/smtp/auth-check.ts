import { type AuthenticateResult, authenticate, type DNSResolver } from 'mailauth'

export type { DNSResolver }

/** What to do with a message after SPF, DKIM and DMARC. */
export type AuthVerdict =
  | { action: 'accept' }
  /** DMARC failed and the author domain asks for quarantine: file it as junk. */
  | { action: 'junk'; reason: string }
  /** DMARC failed and the author domain asks for rejection. */
  | { action: 'reject'; reason: string }

export interface AuthCheck {
  /** Authentication-Results and Received-SPF headers to prepend, CRLF terminated. */
  headers: string
  verdict: AuthVerdict
  result: AuthenticateResult
}

export interface AuthCheckInput {
  raw: Buffer
  ip: string
  helo: string
  /** MAIL FROM, empty for bounces. */
  sender: string
  /** Our host name, the authserv-id of the Authentication-Results header. */
  hostname: string
  resolver?: DNSResolver
}

/**
 * Runs SPF, DKIM, ARC and DMARC for one incoming message and turns the DMARC policy into a
 * verdict. Only a DMARC `fail` with an enforced policy changes delivery: a temporary DNS error
 * never rejects mail, and SPF or DKIM failures alone are left to the spam filter.
 */
export async function checkAuth(input: AuthCheckInput): Promise<AuthCheck> {
  const result = await authenticate(input.raw, {
    ip: input.ip,
    helo: input.helo,
    sender: input.sender,
    mta: input.hostname,
    resolver: input.resolver,
    disableBimi: true,
    // Bound the SPF walk so a slow or hostile record cannot hold the SMTP session.
    maxElapsedTime: 10_000,
  })
  return { headers: normalizeHeaders(result.headers), verdict: verdictOf(result), result }
}

export function verdictOf(result: AuthenticateResult): AuthVerdict {
  const dmarc = result.dmarc
  if (dmarc === false || dmarc.status.result !== 'fail') return { action: 'accept' }
  const domain = dmarc.status.header?.from ?? dmarc.domain
  if (dmarc.policy === 'reject') {
    // A valid ARC chain usually means a forwarder or list broke alignment. Anyone can seal a
    // chain, so it only softens the reject to junk rather than letting the message through.
    const arcPass = result.arc && result.arc.status.result === 'pass'
    return arcPass
      ? { action: 'junk', reason: `DMARC policy of ${domain} (ARC pass)` }
      : { action: 'reject', reason: `DMARC policy of ${domain}` }
  }
  if (dmarc.policy === 'quarantine') return { action: 'junk', reason: `DMARC policy of ${domain}` }
  return { action: 'accept' }
}

function normalizeHeaders(headers: string): string {
  const text = headers.replace(/\r?\n/g, '\r\n')
  return text && !text.endsWith('\r\n') ? `${text}\r\n` : text
}

/**
 * Drops Authentication-Results fields that claim to come from us (RFC 8601 section 5), so a
 * sender cannot forge our verdict. Only the header block is touched.
 */
export function stripForgedAuthResults(raw: Buffer, hostname: string): Buffer {
  const text = raw.toString('latin1')
  let end = text.indexOf('\r\n\r\n')
  let sep = 4
  if (end === -1) {
    end = text.indexOf('\n\n')
    sep = 2
  }
  if (end === -1) return raw
  const head = text.slice(0, end)
  const lines = head.split(/\r?\n/)
  const fields: string[][] = []
  for (const line of lines) {
    if (/^[ \t]/.test(line) && fields.length > 0) fields[fields.length - 1]?.push(line)
    else fields.push([line])
  }
  const id = hostname.toLowerCase()
  const kept = fields.filter((f) => {
    const m = /^authentication-results:\s*([^\s;]+)/i.exec(f.join(' '))
    return !m || m[1]?.toLowerCase() !== id
  })
  if (kept.length === fields.length) return raw
  const eol = sep === 4 ? '\r\n' : '\n'
  const newHead = kept.map((f) => f.join(eol)).join(eol)
  return Buffer.concat([Buffer.from(newHead, 'latin1'), raw.subarray(end)])
}
