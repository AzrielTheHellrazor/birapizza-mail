import { promises as dnsPromises } from 'node:dns'
import { connect as netConnect } from 'node:net'
import { networkInterfaces } from 'node:os'
import { connect as tlsConnect } from 'node:tls'
import { BlocklistMonitor } from '../outbound/blocklist.js'

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'skip'

export interface CheckResult {
  id: string
  title: string
  status: CheckStatus
  detail: string
  /** What to do about a warn/fail. */
  fix?: string
}

/** Network access the checks use; tests replace it. */
export interface DoctorNet {
  resolveMx(name: string): Promise<{ exchange: string; priority: number }[]>
  resolve4(name: string): Promise<string[]>
  resolve6(name: string): Promise<string[]>
  resolveTxt(name: string): Promise<string[][]>
  reverse(ip: string): Promise<string[]>
  /** Resolves true when a TCP connection opens within the timeout. */
  tcp(host: string, port: number, timeoutMs: number): Promise<boolean>
  /** HTTPS GET; status code, or an error message. */
  https(url: string, timeoutMs: number): Promise<{ status?: number; error?: string }>
  /** Certificate presented on an implicit-TLS port. */
  tlsCert(
    host: string,
    port: number,
    timeoutMs: number,
  ): Promise<{ authorized: boolean; error?: string; validTo?: string }>
}

export interface DoctorInput {
  domain: string
  mailHost: string
  apiHost: string
  /** Expected public IPs of this server (from setup or detected). */
  ips: string[]
  /** DKIM record name (`<selector>._domainkey.<domain>`) when known. */
  dkimName?: string
  spamhausDqsKey?: string
  /** Skip the checks that connect to this server's own ports (inside CI, before start). */
  offline?: boolean
}

const errCode = (e: unknown) => (e as { code?: string }).code ?? String(e)

/** Runs every check; never throws. */
export async function runDoctor(i: DoctorInput, net: DoctorNet = realNet): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  const add = (r: CheckResult) => results.push(r)
  const safe = async <T>(fn: () => Promise<T>): Promise<T | Error> => {
    try {
      return await fn()
    } catch (e) {
      return e instanceof Error ? e : new Error(String(e))
    }
  }

  // Host names -> this server.
  const hostIps: Record<string, string[]> = {}
  for (const host of [...new Set([i.mailHost, i.apiHost])]) {
    const v4 = await safe(() => net.resolve4(host))
    const v6 = await safe(() => net.resolve6(host))
    const found = [...(v4 instanceof Error ? [] : v4), ...(v6 instanceof Error ? [] : v6)]
    hostIps[host] = found
    if (!found.length) {
      add({
        id: `dns.host.${host}`,
        title: `${host} resolves`,
        status: 'fail',
        detail: 'no A/AAAA record',
        fix: `Add an A record for ${host} pointing to this server (see \`biramail dns\`).`,
      })
      continue
    }
    const foreign = i.ips.length ? found.filter((ip) => !i.ips.includes(ip)) : []
    add({
      id: `dns.host.${host}`,
      title: `${host} resolves`,
      status: foreign.length ? 'warn' : 'ok',
      detail: found.join(', '),
      fix: foreign.length
        ? `${foreign.join(', ')} is not one of this server's addresses (${i.ips.join(', ')}). If a CDN proxy is on (orange cloud), turn it off: mail needs the real IP.`
        : undefined,
    })
  }

  // MX
  const mx = await safe(() => net.resolveMx(i.domain))
  const mxHosts =
    mx instanceof Error ? [] : mx.map((m) => m.exchange.toLowerCase().replace(/\.$/, ''))
  add(
    mxHosts.includes(i.mailHost)
      ? { id: 'dns.mx', title: 'MX record', status: 'ok', detail: mxHosts.join(', ') }
      : {
          id: 'dns.mx',
          title: 'MX record',
          status: 'fail',
          detail: mxHosts.length ? `points to ${mxHosts.join(', ')}` : 'no MX record',
          fix: `Set MX ${i.domain} -> ${i.mailHost} (priority 10).`,
        },
  )

  // TXT based records
  const txt = async (name: string) => {
    const r = await safe(() => net.resolveTxt(name))
    return r instanceof Error ? [] : r.map((parts) => parts.join(''))
  }
  const spf = (await txt(i.domain)).filter((t) => t.toLowerCase().startsWith('v=spf1'))
  add(
    spf.length === 1
      ? {
          id: 'dns.spf',
          title: 'SPF',
          status: /\b(mx|a|ip[46]:)/.test(spf[0] ?? '') ? 'ok' : 'warn',
          detail: spf[0] ?? '',
          fix: /\b(mx|a|ip[46]:)/.test(spf[0] ?? '')
            ? undefined
            : 'Include `mx` in the SPF record.',
        }
      : {
          id: 'dns.spf',
          title: 'SPF',
          status: 'fail',
          detail: spf.length ? `${spf.length} SPF records (only one allowed)` : 'no SPF record',
          fix: `TXT ${i.domain} = "v=spf1 mx ~all" (exactly one).`,
        },
  )
  if (i.dkimName) {
    const dkim = (await txt(i.dkimName)).find((t) => t.includes('p='))
    add(
      dkim
        ? { id: 'dns.dkim', title: 'DKIM', status: 'ok', detail: i.dkimName }
        : {
            id: 'dns.dkim',
            title: 'DKIM',
            status: 'fail',
            detail: `nothing at ${i.dkimName}`,
            fix: 'Add the DKIM TXT record printed by `biramail dns`.',
          },
    )
  } else {
    add({
      id: 'dns.dkim',
      title: 'DKIM',
      status: 'skip',
      detail: 'key not created yet (it is created on first start)',
    })
  }
  const dmarc = (await txt(`_dmarc.${i.domain}`)).find((t) => t.startsWith('v=DMARC1'))
  add(
    dmarc
      ? { id: 'dns.dmarc', title: 'DMARC', status: 'ok', detail: dmarc }
      : {
          id: 'dns.dmarc',
          title: 'DMARC',
          status: 'warn',
          detail: 'no DMARC record',
          fix: `TXT _dmarc.${i.domain} = "v=DMARC1; p=none; adkim=r; aspf=r". Gmail and Yahoo require DMARC for bulk senders.`,
        },
  )

  // Reverse DNS of every address of the mail host.
  for (const ip of hostIps[i.mailHost] ?? []) {
    const names = await safe(() => net.reverse(ip))
    const list = names instanceof Error ? [] : names.map((n) => n.toLowerCase().replace(/\.$/, ''))
    add(
      list.includes(i.mailHost)
        ? {
            id: `dns.ptr.${ip}`,
            title: `Reverse DNS of ${ip}`,
            status: 'ok',
            detail: list.join(', '),
          }
        : {
            id: `dns.ptr.${ip}`,
            title: `Reverse DNS of ${ip}`,
            status: 'fail',
            detail: list.length ? `is ${list.join(', ')}` : 'no PTR record',
            fix: `Ask your hosting provider (or use its panel) to set the PTR of ${ip} to ${i.mailHost}. Big providers reject mail without it.`,
          },
    )
  }

  // Outbound port 25 (many clouds block it until asked).
  const out25 = await net.tcp('gmail-smtp-in.l.google.com', 25, 8000)
  add(
    out25
      ? { id: 'net.outbound25', title: 'Outbound port 25', status: 'ok', detail: 'can reach Gmail' }
      : {
          id: 'net.outbound25',
          title: 'Outbound port 25',
          status: 'fail',
          detail: 'connection to gmail-smtp-in.l.google.com:25 failed',
          fix: 'Your provider blocks outgoing SMTP. Ask them to open port 25 (Hetzner, AWS, GCP, DigitalOcean need a request) or deliver through a relay.',
        },
  )

  if (!i.offline) {
    // Own ports, as the internet sees them (hairpin NAT may hide them from inside).
    for (const [port, what] of [
      [25, 'SMTP (MX)'],
      [465, 'SMTP submission (TLS)'],
      [587, 'SMTP submission'],
      [993, 'IMAP (TLS)'],
    ] as const) {
      const open = await net.tcp(i.mailHost, port, 5000)
      add({
        id: `net.port${port}`,
        title: `${what} on ${i.mailHost}:${port}`,
        status: open ? 'ok' : port === 25 ? 'fail' : 'warn',
        detail: open ? 'open' : 'not reachable',
        fix: open
          ? undefined
          : `Open port ${port} in the firewall and check that the stack is running (\`biramail status\`).`,
      })
    }
    const cert = await net.tlsCert(i.mailHost, 993, 8000)
    add(
      cert.authorized
        ? {
            id: 'tls.mail',
            title: 'Mail TLS certificate',
            status: 'ok',
            detail: `valid until ${cert.validTo}`,
          }
        : {
            id: 'tls.mail',
            title: 'Mail TLS certificate',
            status: 'warn',
            detail: cert.error ?? 'not trusted',
            fix: 'The certificate comes from the proxy (Caddy/Traefik) a minute after DNS points here. Check `biramail logs caddy`.',
          },
    )
    const health = await net.https(`https://${i.apiHost}/health/ready`, 10_000)
    add(
      health.status === 200
        ? { id: 'http.health', title: `https://${i.apiHost}`, status: 'ok', detail: 'ready' }
        : {
            id: 'http.health',
            title: `https://${i.apiHost}`,
            status: 'fail',
            detail: health.error ?? `HTTP ${health.status}`,
            fix: 'Check `biramail status` and `biramail logs app`; HTTPS needs ports 80 and 443 open.',
          },
    )
  }

  // Blocklists for the public IPs.
  const publicIps = i.ips.length ? i.ips : (hostIps[i.mailHost] ?? [])
  if (publicIps.length) {
    const silent = { send: async () => {} }
    const quiet = { debug() {}, info() {}, warn() {}, error() {} }
    const monitor = new BlocklistMonitor(
      {
        ips: publicIps,
        domains: [i.domain],
        dqsKey: i.spamhausDqsKey,
        resolve4: (n) => net.resolve4(n),
      },
      silent as never,
      quiet as never,
    )
    const hits = await monitor.check().catch(() => [])
    add(
      hits.length
        ? {
            id: 'reputation.blocklists',
            title: 'Blocklists',
            status: 'fail',
            detail: hits.map((h) => `${h.target} on ${h.list}`).join('; '),
            fix: 'Request delisting on each list; a new server IP sometimes arrives listed.',
          }
        : {
            id: 'reputation.blocklists',
            title: 'Blocklists',
            status: 'ok',
            detail: `not listed (${i.spamhausDqsKey ? 'with Spamhaus' : 'Spamhaus skipped: no DQS key'})`,
          },
    )
  }
  return results
}

/** Public addresses of this machine's interfaces (works on most VPSs, not behind NAT). */
export function localPublicIps(): string[] {
  const out: string[] = []
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.internal) continue
      if (a.family === 'IPv4' && !isPrivateV4(a.address)) out.push(a.address)
      if (a.family === 'IPv6' && /^[23]/.test(a.address)) out.push(a.address)
    }
  }
  return [...new Set(out)]
}

function isPrivateV4(ip: string): boolean {
  const [a = 0, b = 0] = ip.split('.').map(Number)
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254)
  )
}

export const realNet: DoctorNet = {
  resolveMx: (n) => dnsPromises.resolveMx(n),
  resolve4: (n) => dnsPromises.resolve4(n),
  resolve6: (n) => dnsPromises.resolve6(n),
  resolveTxt: (n) => dnsPromises.resolveTxt(n),
  reverse: (ip) => dnsPromises.reverse(ip),
  tcp: (host, port, timeoutMs) =>
    new Promise((resolve) => {
      const s = netConnect({ host, port })
      const done = (ok: boolean) => {
        s.destroy()
        resolve(ok)
      }
      s.setTimeout(timeoutMs, () => done(false))
      s.once('connect', () => done(true))
      s.once('error', () => done(false))
    }),
  https: async (url, timeoutMs) => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
      return { status: res.status }
    } catch (e) {
      return { error: String((e as Error).cause ?? errCode(e)) }
    }
  },
  tlsCert: (host, port, timeoutMs) =>
    new Promise((resolve) => {
      const s = tlsConnect({ host, port, servername: host, rejectUnauthorized: false })
      s.setTimeout(timeoutMs, () => {
        s.destroy()
        resolve({ authorized: false, error: 'timeout' })
      })
      s.once('secureConnect', () => {
        const cert = s.getPeerCertificate()
        resolve({
          authorized: s.authorized,
          error: s.authorized ? undefined : String(s.authorizationError),
          validTo: cert?.valid_to,
        })
        s.destroy()
      })
      s.once('error', (e) => resolve({ authorized: false, error: errCode(e) }))
    }),
}
