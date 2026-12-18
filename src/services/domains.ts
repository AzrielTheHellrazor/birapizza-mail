import { resolveMx as dnsResolveMx, resolveTxt as dnsResolveTxt } from 'node:dns/promises'
import { and, asc, count, eq, isNotNull, like } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import {
  type App,
  type AppDomain,
  appDomains,
  apps,
  baseAddresses,
  mailAccounts,
} from '../db/schema.js'
import { baseDomain } from '../lib/base-domain.js'
import { randomBase62 } from '../lib/crypto.js'
import { ApiError, conflict, notFound } from '../lib/errors.js'
import { splitPlus } from '../lib/plus.js'
import { dkimTxt, ensureDkimKey } from '../outbound/dkim.js'

export interface DomainResolver {
  resolveTxt(name: string): Promise<string[][]>
  resolveMx(name: string): Promise<{ exchange: string; priority: number }[]>
}

export const systemResolver: DomainResolver = {
  resolveTxt: dnsResolveTxt,
  resolveMx: dnsResolveMx,
}

const DOMAIN = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

export const VERIFY_PREFIX = 'biramail-verify='
export const MAX_DOMAINS_PER_APP = 20

const PG_UNIQUE_VIOLATION = '23505'
const isUniqueViolation = (err: unknown) => {
  const e = err as { code?: string; cause?: { code?: string } }
  return e?.code === PG_UNIQUE_VIOLATION || e?.cause?.code === PG_UNIQUE_VIOLATION
}

export const domainOf = (address: string) =>
  address.slice(address.lastIndexOf('@') + 1).toLowerCase()

/** True when the app may use `<local>@<MAIL_BASE_DOMAIN>` without owning it. */
export const mayUseBaseDomain = (app: App, domain: string) =>
  app.baseDomainAccess && domain === baseDomain()

/** The app's domains that may receive and send: the primary one first, then verified ones. */
export async function sendingDomains(db: Db, app: App): Promise<string[]> {
  const rows = await db
    .select({ domain: appDomains.domain })
    .from(appDomains)
    .where(and(eq(appDomains.appId, app.id), isNotNull(appDomains.verifiedAt)))
    .orderBy(asc(appDomains.domain))
  const base = baseDomain()
  const extra = app.baseDomainAccess && base ? [base] : []
  return [...new Set([app.mailDomain, ...extra, ...rows.map((r) => r.domain)])]
}

/** True when the app holds `<local>@<base>`: as a base address or as one of its accounts. */
export async function holdsBaseAddress(db: Db, app: App, address: string): Promise<boolean> {
  const at = address.lastIndexOf('@')
  // A held address covers its sub-addresses (`noreply+123@` with `noreply@` held).
  const local = splitPlus(address.slice(0, at).toLowerCase()).base
  address = `${local}${address.slice(at)}`
  const [held] = await db
    .select({ id: baseAddresses.id })
    .from(baseAddresses)
    .where(and(eq(baseAddresses.appId, app.id), eq(baseAddresses.localPart, local)))
  if (held) return true
  const [account] = await db
    .select({ id: mailAccounts.id })
    .from(mailAccounts)
    .where(and(eq(mailAccounts.appId, app.id), eq(mailAccounts.address, address.toLowerCase())))
  return Boolean(account)
}

/**
 * Throws 422 unless `address` is on one of the app's usable domains. On the shared base domain
 * an app other than its owner may only use the addresses it holds (`base_addresses` or its
 * accounts); `domainOnly` skips that check when only the domain matters (opening an account).
 */
export async function assertOwnAddress(
  db: Db,
  app: App,
  address: string,
  path = 'from',
  opts: { domainOnly?: boolean } = {},
): Promise<void> {
  const domain = domainOf(address)
  if (domain === app.mailDomain) return
  if (mayUseBaseDomain(app, domain)) {
    if (opts.domainOnly || (await holdsBaseAddress(db, app, address))) return
    throw new ApiError(
      422,
      'invalid_sender',
      `${address} is not an address of this app; claim it first (POST /v1/addresses)`,
      [{ path, message: `${address} is not an address of this app` }],
    )
  }
  const [row] = await db
    .select({ id: appDomains.id })
    .from(appDomains)
    .where(
      and(
        eq(appDomains.appId, app.id),
        eq(appDomains.domain, domain),
        isNotNull(appDomains.verifiedAt),
      ),
    )
  if (!row) {
    throw new ApiError(422, 'invalid_sender', `${domain} is not a verified domain of this app`, [
      { path, message: `${domain} is not a verified domain of this app` },
    ])
  }
}

/** The app a mail domain belongs to: by primary domain or by a verified custom domain. */
export async function appForDomain(db: Db, domain: string): Promise<App | null> {
  const [primary] = await db.select().from(apps).where(eq(apps.mailDomain, domain))
  if (primary) return primary
  const [row] = await db
    .select({ app: apps })
    .from(appDomains)
    .innerJoin(apps, eq(appDomains.appId, apps.id))
    .where(and(eq(appDomains.domain, domain), isNotNull(appDomains.verifiedAt)))
  return row?.app ?? null
}

export interface DomainCheck {
  verification: boolean
  mx: boolean
  spf: boolean
  dkim: boolean
  dmarc: boolean
}

/**
 * Optional records: SRV records let mail clients find the servers (RFC 6186, RFC 8314) and
 * Outlook find autodiscover; TLS-RPT asks other MTAs to report TLS problems with our MX.
 */
export function clientRecords(
  domain: string,
  o: { clientHost: string; apiHost?: string; tlsRptRua?: string; pop3?: boolean },
) {
  const srv = (service: string, port: number, target = o.clientHost) => ({
    type: 'SRV',
    name: `${service}._tcp.${domain}`,
    value: `0 1 ${port} ${target}`,
    optional: true,
  })
  return [
    srv('_submissions', 465),
    srv('_submission', 587),
    srv('_imaps', 993),
    srv('_imap', 143),
    ...(o.pop3 ? [srv('_pop3s', 995)] : []),
    ...(o.apiHost ? [srv('_autodiscover', 443, o.apiHost)] : []),
    ...(o.tlsRptRua
      ? [
          {
            type: 'TXT',
            name: `_smtp._tls.${domain}`,
            value: `v=TLSRPTv1; rua=${o.tlsRptRua}`,
            optional: true,
          },
        ]
      : []),
  ]
}

const flat = (records: string[][]) => records.map((r) => r.join(''))

/** Custom domains of an app; every method is scoped to the calling app. */
export class DomainService {
  constructor(
    private readonly db: Db,
    private readonly opts: {
      mailBaseDomain: string
      mxHost: string
      resolver?: DomainResolver
      /** Host mail clients use (SRV records). Default: mxHost. */
      clientHost?: string
      /** Public API host, which answers Outlook autodiscover (SRV record). */
      apiHost?: string
      /** `rua` of the TLS-RPT record. */
      tlsRptRua?: string
      /** POP3 is on: list its SRV record. */
      pop3?: boolean
    },
  ) {}

  private get resolver() {
    return this.opts.resolver ?? systemResolver
  }

  async add(app: App, rawDomain: string): Promise<AppDomain> {
    const domain = rawDomain.trim().toLowerCase().replace(/\.$/, '')
    if (!DOMAIN.test(domain)) throw new ApiError(400, 'validation_error', 'Invalid domain name')
    const base = this.opts.mailBaseDomain
    if (domain === base || domain.endsWith(`.${base}`)) {
      throw new ApiError(
        422,
        'reserved_domain',
        `Domains under ${base} are assigned by the service`,
      )
    }
    const [n] = await this.db
      .select({ n: count() })
      .from(appDomains)
      .where(eq(appDomains.appId, app.id))
    if (Number(n?.n ?? 0) >= MAX_DOMAINS_PER_APP) {
      throw new ApiError(422, 'too_many_domains', `At most ${MAX_DOMAINS_PER_APP} domains per app`)
    }
    try {
      const [row] = await this.db
        .insert(appDomains)
        .values({ appId: app.id, domain, verificationToken: randomBase62(32) })
        .returning()
      if (!row) throw new Error('insert returned no row')
      return row
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict('This domain is already added')
      throw err
    }
  }

  list(app: App): Promise<AppDomain[]> {
    return this.db
      .select()
      .from(appDomains)
      .where(eq(appDomains.appId, app.id))
      .orderBy(asc(appDomains.domain))
  }

  async get(app: App, id: string): Promise<AppDomain> {
    const [row] = await this.db
      .select()
      .from(appDomains)
      .where(and(eq(appDomains.id, id), eq(appDomains.appId, app.id)))
    if (!row) throw notFound('Domain')
    return row
  }

  /** The records to publish. Creates the domain's DKIM key on first use. */
  async records(app: App, d: AppDomain) {
    const key = await ensureDkimKey(this.db, app, d.domain)
    return [
      {
        type: 'TXT',
        name: `_biramail.${d.domain}`,
        value: `${VERIFY_PREFIX}${d.verificationToken}`,
      },
      { type: 'MX', name: d.domain, value: this.opts.mxHost, priority: 10 },
      { type: 'TXT', name: d.domain, value: `v=spf1 a:${this.opts.mxHost} ~all` },
      { type: 'TXT', name: `${key.selector}._domainkey.${d.domain}`, value: dkimTxt(key) },
      { type: 'TXT', name: `_dmarc.${d.domain}`, value: 'v=DMARC1; p=none; adkim=s; aspf=r' },
      ...clientRecords(d.domain, {
        clientHost: this.opts.clientHost ?? this.opts.mxHost,
        apiHost: this.opts.apiHost,
        tlsRptRua: this.opts.tlsRptRua,
        pop3: this.opts.pop3,
      }),
    ]
  }

  /**
   * Looks the domain up in DNS. The verification TXT record proves ownership and switches the
   * domain on; the other checks are reported so the app can see what is still missing.
   */
  async verify(app: App, id: string): Promise<{ domain: AppDomain; checks: DomainCheck }> {
    const d = await this.get(app, id)
    const key = await ensureDkimKey(this.db, app, d.domain)
    const txt = (name: string) => this.resolver.resolveTxt(name).then(flat, () => [] as string[])
    const [verifyTxt, rootTxt, dkimTxtRecords, dmarcTxt, mx] = await Promise.all([
      txt(`_biramail.${d.domain}`),
      txt(d.domain),
      txt(`${key.selector}._domainkey.${d.domain}`),
      txt(`_dmarc.${d.domain}`),
      this.resolver.resolveMx(d.domain).catch(() => []),
    ])
    const mxHost = this.opts.mxHost.toLowerCase()
    const checks: DomainCheck = {
      verification: verifyTxt.includes(`${VERIFY_PREFIX}${d.verificationToken}`),
      mx: mx.some((r) => r.exchange.toLowerCase().replace(/\.$/, '') === mxHost),
      spf: rootTxt.some((v) => v.toLowerCase().startsWith('v=spf1')),
      dkim: dkimTxtRecords.some((v) => v.replace(/\s/g, '').includes(`p=${key.publicKey}`)),
      dmarc: dmarcTxt.some((v) => v.toUpperCase().startsWith('V=DMARC1')),
    }
    let domain = d
    if (checks.verification && !d.verifiedAt) {
      try {
        const [row] = await this.db
          .update(appDomains)
          .set({ verifiedAt: new Date() })
          .where(eq(appDomains.id, d.id))
          .returning()
        if (row) domain = row
      } catch (err) {
        if (isUniqueViolation(err)) throw conflict('Another app already uses this domain')
        throw err
      }
    }
    return { domain, checks }
  }

  /** Removes a domain that has no accounts left. */
  async remove(app: App, id: string): Promise<void> {
    const d = await this.get(app, id)
    const [n] = await this.db
      .select({ n: count() })
      .from(mailAccounts)
      .where(and(eq(mailAccounts.appId, app.id), like(mailAccounts.address, `%@${d.domain}`)))
    if (Number(n?.n ?? 0) > 0) throw conflict('Delete the accounts of this domain first')
    await this.db.delete(appDomains).where(eq(appDomains.id, d.id))
  }
}

export function serializeDomain(d: AppDomain) {
  return {
    id: d.id,
    domain: d.domain,
    status: d.verifiedAt ? 'verified' : 'pending',
    verified_at: d.verifiedAt?.toISOString() ?? null,
    created_at: d.createdAt.toISOString(),
  }
}
