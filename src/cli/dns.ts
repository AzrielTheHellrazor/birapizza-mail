import { isIPv4, isIPv6 } from 'node:net'

export interface DnsRecord {
  type: 'A' | 'AAAA' | 'CNAME' | 'MX' | 'TXT' | 'SRV'
  /** Fully qualified name without the trailing dot. */
  name: string
  value: string
  priority?: number
  /** Why the record is there, in a few words. */
  purpose: string
  /** Optional records are nice to have; the rest are needed for mail to work. */
  optional?: boolean
}

export interface DnsInput {
  domain: string
  mailHost: string
  apiHost: string
  /** Public addresses of this server. Without them A/AAAA records show a placeholder. */
  ips: string[]
  /** `{ name, value }` of the base domain's DKIM key, once the service created it. */
  dkim?: { name: string; value: string }
  /** MTA-STS policy id (changes whenever the policy changes). */
  mtaStsId?: string
}

/** Every DNS record an install needs, in the order they are best added. */
export function installRecords(i: DnsInput): DnsRecord[] {
  const v4 = i.ips.filter((ip) => isIPv4(ip))
  const v6 = i.ips.filter((ip) => isIPv6(ip))
  const hostRecords = (name: string, purpose: string): DnsRecord[] => [
    ...(v4.length ? v4 : ['<server IPv4>']).map(
      (ip): DnsRecord => ({ type: 'A', name, value: ip, purpose }),
    ),
    ...v6.map((ip): DnsRecord => ({ type: 'AAAA', name, value: ip, purpose })),
  ]
  const d = i.domain
  const records: DnsRecord[] = [
    ...hostRecords(i.mailHost, 'mail server (MX, IMAP, SMTP)'),
    ...(i.apiHost === i.mailHost ? [] : hostRecords(i.apiHost, 'HTTP API, panel, JMAP, MCP')),
    {
      type: 'MX',
      name: d,
      value: i.mailHost,
      priority: 10,
      purpose: 'receive mail for the domain',
    },
    { type: 'TXT', name: d, value: 'v=spf1 mx ~all', purpose: 'SPF: this server may send' },
    i.dkim
      ? { type: 'TXT', name: i.dkim.name, value: i.dkim.value, purpose: 'DKIM signature key' }
      : {
          type: 'TXT',
          name: `<selector>._domainkey.${d}`,
          value: 'run `biramail dns` after the first start',
          purpose: 'DKIM signature key (created on first start)',
        },
    {
      type: 'TXT',
      name: `_dmarc.${d}`,
      value: 'v=DMARC1; p=none; adkim=r; aspf=r',
      purpose: 'DMARC policy (tighten to quarantine once mail flows)',
    },
    {
      type: 'MX',
      name: `*.${d}`,
      value: i.mailHost,
      priority: 10,
      purpose: 'app domains <slug>.<domain> receive mail',
    },
    {
      type: 'TXT',
      name: `*.${d}`,
      value: 'v=spf1 mx ~all',
      purpose: 'SPF for app domains',
    },
    ...['autoconfig', 'autodiscover', 'mta-sts'].map(
      (sub): DnsRecord => ({
        type: 'CNAME',
        name: `${sub}.${d}`,
        value: i.apiHost,
        purpose: sub === 'mta-sts' ? 'MTA-STS policy host' : 'mail client auto-configuration',
        optional: true,
      }),
    ),
    {
      type: 'TXT',
      name: `_mta-sts.${d}`,
      value: `v=STSv1; id=${i.mtaStsId ?? 'v1'}`,
      purpose: 'MTA-STS: senders must use TLS',
      optional: true,
    },
    {
      type: 'TXT',
      name: `_smtp._tls.${d}`,
      value: `v=TLSRPTv1; rua=https://${i.apiHost}/tlsrpt`,
      purpose: 'TLS reports',
      optional: true,
    },
    {
      type: 'SRV',
      name: `_submissions._tcp.${d}`,
      value: `0 1 465 ${i.mailHost}`,
      priority: 0,
      purpose: 'mail clients find SMTP (RFC 8314)',
      optional: true,
    },
    {
      type: 'SRV',
      name: `_imaps._tcp.${d}`,
      value: `0 1 993 ${i.mailHost}`,
      priority: 0,
      purpose: 'mail clients find IMAP',
      optional: true,
    },
  ]
  return records
}

/** The PTR (reverse DNS) the hosting provider must set; it is not part of the domain's zone. */
export function ptrRecords(i: Pick<DnsInput, 'ips' | 'mailHost'>): { ip: string; value: string }[] {
  return i.ips.map((ip) => ({ ip, value: i.mailHost }))
}

/** BIND zone file lines (paste into a DNS provider's import). */
export function zoneFile(records: DnsRecord[]): string {
  return `${records
    .filter((r) => !r.name.includes('<') && !r.value.includes('<') && !r.value.startsWith('run '))
    .map((r) => {
      const name = `${r.name}.`
      switch (r.type) {
        case 'MX':
          return `${name}\t3600\tIN\tMX\t${r.priority ?? 10} ${r.value}.`
        case 'CNAME':
          return `${name}\t3600\tIN\tCNAME\t${r.value}.`
        case 'SRV':
          return `${name}\t3600\tIN\tSRV\t${r.value}.`
        case 'TXT':
          return `${name}\t3600\tIN\tTXT\t${txtChunks(r.value)}`
        default:
          return `${name}\t3600\tIN\t${r.type}\t${r.value}`
      }
    })
    .join('\n')}\n`
}

/** TXT strings are limited to 255 bytes each; long values (DKIM) are split. */
function txtChunks(v: string): string {
  const parts: string[] = []
  for (let i = 0; i < v.length; i += 255)
    parts.push(`"${v.slice(i, i + 255).replace(/"/g, '\\"')}"`)
  return parts.join(' ')
}

// ---------------------------------------------------------------------------------------------
// Cloudflare (optional, K6): create the records when the user gives an API token.

type Fetch = typeof fetch

interface CfRecord {
  id: string
  type: string
  name: string
  content: string
  priority?: number
}

export interface CfChange {
  action: 'created' | 'updated' | 'unchanged' | 'skipped'
  record: DnsRecord
  detail?: string
}

/**
 * Creates or updates the records in the Cloudflare zone of `domain` (token needs Zone:DNS:Edit).
 * Records stay unproxied (mail and ACME need the real IP). A TXT at the same name is only
 * replaced when it is the same kind (SPF, DMARC, DKIM, STS), so other TXT records stay.
 */
export async function applyCloudflare(
  token: string,
  domain: string,
  records: DnsRecord[],
  fetchImpl: Fetch = fetch,
): Promise<CfChange[]> {
  const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await fetchImpl(`https://api.cloudflare.com/client/v4${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const json = (await res.json()) as {
      success: boolean
      result: T
      errors?: { message: string }[]
    }
    if (!json.success) {
      throw new Error(
        `Cloudflare ${method} ${path}: ${json.errors?.map((e) => e.message).join('; ') || res.status}`,
      )
    }
    return json.result
  }

  const zones = await api<{ id: string; name: string }[]>(
    'GET',
    `/zones?name=${encodeURIComponent(domain)}`,
  )
  const zone = zones[0]
  if (!zone) throw new Error(`Cloudflare: no zone named ${domain} for this token`)

  const changes: CfChange[] = []
  /** Records written in this run: a second record of the same name (two IPs) must not replace them. */
  const touched = new Set<string>()
  for (const r of records) {
    if (r.name.includes('<') || r.value.includes('<') || r.value.startsWith('run ')) {
      changes.push({ action: 'skipped', record: r, detail: 'value not known yet' })
      continue
    }
    const content = r.type === 'SRV' ? undefined : r.value
    const existing = await api<CfRecord[]>(
      'GET',
      `/zones/${zone.id}/dns_records?type=${r.type}&name=${encodeURIComponent(r.name)}`,
    )
    const same = existing.find((e) => sameRecord(e, r))
    if (same) {
      touched.add(same.id)
      changes.push({ action: 'unchanged', record: r })
      continue
    }
    const body =
      r.type === 'SRV'
        ? { type: 'SRV', name: r.name, ttl: 3600, data: srvData(r.value) }
        : {
            type: r.type,
            name: r.name,
            content,
            ttl: 3600,
            proxied: false,
            ...(r.type === 'MX' ? { priority: r.priority ?? 10 } : {}),
          }
    const replace = existing.find((e) => !touched.has(e.id) && replaceable(e, r))
    if (replace) {
      touched.add(replace.id)
      await api('PUT', `/zones/${zone.id}/dns_records/${replace.id}`, body)
      changes.push({ action: 'updated', record: r, detail: `was ${replace.content}` })
    } else {
      const created = await api<CfRecord>('POST', `/zones/${zone.id}/dns_records`, body)
      touched.add(created.id)
      changes.push({ action: 'created', record: r })
    }
  }
  return changes
}

const unquote = (s: string) => s.replace(/^"|"$/g, '').replace(/" "/g, '')

function sameRecord(e: CfRecord, r: DnsRecord): boolean {
  if (r.type === 'TXT') return unquote(e.content) === r.value
  if (r.type === 'SRV') {
    const d = srvData(r.value)
    return (
      e.content.replace(/\.$/, '') === `${d.weight} ${d.port} ${d.target}` &&
      e.priority === d.priority
    )
  }
  if (r.type === 'MX')
    return e.content.toLowerCase() === r.value && (e.priority ?? 10) === (r.priority ?? 10)
  return e.content.toLowerCase() === r.value.toLowerCase()
}

/** Which existing record at the same name ours replaces. */
function replaceable(e: CfRecord, r: DnsRecord): boolean {
  if (r.type === 'TXT') {
    const kind = (v: string) => /^v=(spf1|DMARC1|DKIM1|STSv1|TLSRPTv1)/i.exec(v)?.[1]?.toLowerCase()
    return kind(unquote(e.content)) !== undefined && kind(unquote(e.content)) === kind(r.value)
  }
  // A/AAAA/CNAME/MX/SRV at our names point somewhere else (an old server): replace them.
  return true
}

function srvData(value: string) {
  const [priority, weight, port, target] = value.split(' ')
  return { priority: Number(priority), weight: Number(weight), port: Number(port), target }
}
