import { randomBytes } from 'node:crypto'
import { type EnvMap, type EnvSection, renderEnv } from './env-file.js'

export type ProxyMode = 'caddy' | 'traefik' | 'none'
export const PROXY_MODES: ProxyMode[] = ['caddy', 'traefik', 'none']

/** Everything the setup wizard asks. Unset optional values get defaults from the domain. */
export interface SetupAnswers {
  /** The base mail domain: apps get `<slug>.<domain>`, one app may use `<domain>` itself. */
  domain: string
  /** Host of the MX, IMAP/POP3 and submission (default `mail.<domain>`). */
  mailHost?: string
  /** Host of the HTTP API, panel, JMAP and MCP (default `api.<domain>`). */
  apiHost?: string
  /** Contact for Let's Encrypt expiry notices (default `postmaster@<domain>`). */
  acmeEmail?: string
  proxy?: ProxyMode
  /** Traefik's external network, entrypoint and certificate resolver (proxy=traefik). */
  traefikNetwork?: string
  traefikEntrypoint?: string
  traefikCertResolver?: string
  /** Folder that holds Traefik's acme.json, so the mail ports can use its certificates. */
  traefikAcmeDir?: string
  /** Language of the panel and email templates (DEFAULT_LANGUAGE). */
  language?: 'en' | 'tr'
  /** Display name (BRAND_NAME). */
  brand?: string
  /** Slug of the app that uses `<domain>` itself (BASE_DOMAIN_APP). */
  mainApp?: string
  /** Spamhaus DQS key (free). Without it Spamhaus is not checked. */
  spamhausDqsKey?: string
  /** This server's public IP addresses (outbound blocklist monitoring, DNS records). */
  publicIps?: string[]
  /** Container image and tag. */
  image?: string
  tag?: string
}

export const DEFAULT_IMAGE = 'ghcr.io/batuyilmazer/birapizza-mail'
export const DEFAULT_TAG = 'main'

/** Where the app reads the mail TLS certificate (filled by the certs service of either proxy). */
export const certPaths = (mailHost: string) => ({
  key: `/var/lib/biramail-certs/${mailHost}/key.pem`,
  cert: `/var/lib/biramail-certs/${mailHost}/cert.pem`,
})

const DOMAIN_RE = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
const SLUG_RE = /^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$/

export function isDomain(v: string): boolean {
  return DOMAIN_RE.test(v)
}

/** Fills in defaults and checks the answers; throws with every problem at once. */
export function resolveAnswers(
  a: SetupAnswers,
): Required<Omit<SetupAnswers, 'traefikAcmeDir' | 'spamhausDqsKey' | 'brand' | 'mainApp'>> &
  Pick<SetupAnswers, 'traefikAcmeDir' | 'spamhausDqsKey' | 'brand' | 'mainApp'> {
  const domain = a.domain?.trim().toLowerCase().replace(/\.$/, '')
  const r = {
    domain,
    mailHost: (a.mailHost || `mail.${domain}`).toLowerCase(),
    apiHost: (a.apiHost || `api.${domain}`).toLowerCase(),
    acmeEmail: a.acmeEmail || `postmaster@${domain}`,
    proxy: a.proxy ?? 'caddy',
    traefikNetwork: a.traefikNetwork || 'proxy',
    traefikEntrypoint: a.traefikEntrypoint || 'websecure',
    traefikCertResolver: a.traefikCertResolver || 'letsencrypt',
    traefikAcmeDir: a.traefikAcmeDir || undefined,
    language: a.language ?? 'en',
    brand: a.brand?.trim() || undefined,
    mainApp: a.mainApp?.trim().toLowerCase() || undefined,
    spamhausDqsKey: a.spamhausDqsKey?.trim() || undefined,
    publicIps: a.publicIps ?? [],
    image: a.image || DEFAULT_IMAGE,
    tag: a.tag || DEFAULT_TAG,
  }
  const problems: string[] = []
  if (!domain || !isDomain(domain)) problems.push(`domain: "${a.domain ?? ''}" is not a domain`)
  if (!isDomain(r.mailHost)) problems.push(`mail host: "${r.mailHost}" is not a host name`)
  if (!isDomain(r.apiHost)) problems.push(`API host: "${r.apiHost}" is not a host name`)
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(r.acmeEmail))
    problems.push(`ACME email: "${r.acmeEmail}" is not an email address`)
  if (!PROXY_MODES.includes(r.proxy)) problems.push(`proxy: use one of ${PROXY_MODES.join(', ')}`)
  if (!['en', 'tr'].includes(r.language)) problems.push('language: use en or tr')
  if (r.mainApp && !SLUG_RE.test(r.mainApp)) problems.push(`main app: "${r.mainApp}" is not a slug`)
  if (problems.length) throw new SetupError(problems)
  return r
}

export class SetupError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid setup answers:\n  ${problems.join('\n  ')}`)
  }
}

export type ResolvedAnswers = ReturnType<typeof resolveAnswers>

const secret = (bytes: number) => randomBytes(bytes).toString('base64url')

/** The three env files of an install. Secrets already in `existing` are kept. */
export interface InstallFiles {
  /** Docker Compose variables (`.env`). */
  compose: string
  /** Service configuration (`app.env`). */
  app: string
  /** PostgreSQL (`db.env`). */
  db: string
}

export function buildInstallFiles(
  r: ResolvedAnswers,
  existing: { compose: EnvMap; app: EnvMap; db: EnvMap; hasOverride?: boolean },
  today = new Date(),
): InstallFiles {
  const dbPassword = existing.db.get('POSTGRES_PASSWORD') || secret(24)
  const adminToken = existing.app.get('ADMIN_TOKEN') || secret(36)
  const srsSecret = existing.app.get('SRS_SECRET') || secret(24)
  const warmupStart = existing.app.get('WARMUP_START') || today.toISOString().slice(0, 10)
  const tls = certPaths(r.mailHost)
  const composeFiles = ['docker-compose.yml']
  if (r.proxy === 'caddy') composeFiles.push('compose.caddy.yml')
  if (r.proxy === 'traefik') composeFiles.push('compose.traefik.yml')
  if (r.proxy === 'none') composeFiles.push('compose.none.yml')
  if (existing.hasOverride) composeFiles.push('compose.override.yml')

  const compose: EnvSection[] = [
    {
      comment: 'Which compose files make up this install (proxy mode).',
      keys: [
        ['COMPOSE_FILE', composeFiles.join(':')],
        ['BIRAMAIL_PROXY', r.proxy],
      ],
    },
    {
      comment: 'Image and version. `biramail update` pulls this tag again.',
      keys: [
        ['BIRAMAIL_IMAGE', r.image],
        ['BIRAMAIL_TAG', r.tag],
      ],
    },
    {
      comment: 'Host names. DNS for them must point to this server.',
      keys: [
        ['MAIL_DOMAIN', r.domain],
        ['MAIL_HOST', r.mailHost],
        ['API_HOST', r.apiHost],
        ['ACME_EMAIL', r.acmeEmail],
      ],
    },
    {
      comment:
        'Traefik (proxy=traefik): external network, entrypoint, resolver and acme.json folder.',
      keys:
        r.proxy === 'traefik'
          ? [
              ['TRAEFIK_NETWORK', r.traefikNetwork],
              ['TRAEFIK_ENTRYPOINT', r.traefikEntrypoint],
              ['TRAEFIK_CERTRESOLVER', r.traefikCertResolver],
              ['TRAEFIK_ACME_DIR', r.traefikAcmeDir ?? '/path/to/traefik'],
            ]
          : [],
    },
    {
      comment:
        'IPv6 network for the mail ports (real client IPv6 addresses); off without public IPv6.',
      keys: [['ENABLE_IPV6', r.publicIps.some((ip) => ip.includes(':')) ? 'true' : 'false']],
    },
    {
      comment:
        'Spamhaus DQS key for Rspamd (free account at spamhaus.com). Empty: public mirrors only.',
      keys: [['SPAMHAUS_DQS_KEY', r.spamhausDqsKey ?? '']],
    },
  ]

  const app: EnvSection[] = [
    {
      comment: 'Domain and names',
      keys: [
        ['MAIL_BASE_DOMAIN', r.domain],
        ['BASE_DOMAIN_APP', r.mainApp],
        ['BRAND_NAME', r.brand],
        ['DEFAULT_LANGUAGE', r.language],
        ['SMTP_HOSTNAME', r.mailHost],
        ['MAIL_CLIENT_HOST', r.mailHost],
        ['PUBLIC_API_URL', `https://${r.apiHost}`],
      ],
    },
    {
      comment: 'Secrets (generated; keep them). ADMIN_TOKEN signs you in to the panel at /console.',
      keys: [
        ['ADMIN_TOKEN', adminToken],
        ['SRS_SECRET', srsSecret],
        ['DATABASE_URL', `postgres://biramail:${dbPassword}@db:5432/biramail`],
      ],
    },
    {
      comment:
        'Mail listeners inside the container (the host maps 25, 587, 465, 143, 993, 995 onto them)',
      keys: [
        ['SMTP_INBOUND_PORT', '2525'],
        ['SUBMISSION_PORT', '2587'],
        ['SUBMISSIONS_PORT', '2465'],
        ['IMAP_PORT', '2143'],
        ['IMAPS_PORT', '2993'],
        ['POP3S_PORT', '2995'],
        ['SMTP_TLS_KEY_FILE', tls.key],
        ['SMTP_TLS_CERT_FILE', tls.cert],
      ],
    },
    {
      comment:
        'Outbound delivery. A new IP starts with a warm-up (small daily caps that grow over 5 weeks).',
      keys: [
        ['OUTBOUND_ENABLED', 'true'],
        ['WARMUP_START', warmupStart],
        ['OUTBOUND_IPS', r.publicIps.join(',')],
        ['MTA_STS_MODE', existing.app.get('MTA_STS_MODE') || 'testing'],
      ],
    },
    {
      comment: 'Spam filtering',
      keys: [['SPAMHAUS_DQS_KEY', r.spamhausDqsKey]],
    },
  ]

  const db: EnvSection[] = [
    {
      comment: 'PostgreSQL (generated)',
      keys: [
        ['POSTGRES_USER', 'biramail'],
        ['POSTGRES_DB', 'biramail'],
        ['POSTGRES_PASSWORD', dbPassword],
      ],
    },
  ]

  // Settings the operator added by hand survive a re-run of setup.
  const keep = (map: EnvMap, sections: EnvSection[]) => {
    const known = new Set(sections.flatMap((s) => s.keys.map(([k]) => k)))
    const extra = [...map].filter(([k]) => !known.has(k))
    if (extra.length) sections.push({ comment: 'Your own settings (kept by setup)', keys: extra })
  }
  keep(existing.compose, compose)
  keep(existing.app, app)
  keep(existing.db, db)

  const header =
    'Written by `biramail setup`. Re-running setup keeps secrets and your own settings.'
  return {
    compose: renderEnv(header, compose),
    app: renderEnv(`${header}\nAll options: .env.example in the repository.`, app),
    db: renderEnv(header, db),
  }
}
