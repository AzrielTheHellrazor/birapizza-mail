import { Hono } from 'hono'
import type { Db } from '../db/client.js'
import type { Logger } from '../lib/logger.js'
import {
  appleMobileconfig,
  autodiscoverEmail,
  type ClientServers,
  outlookAutodiscover,
  thunderbirdConfig,
} from '../protocols/client-config.js'
import { logTlsReport, parseTlsReport, policyText, type StsPolicy } from '../protocols/mta-sts.js'
import { appForDomain } from '../services/domains.js'
import type { AppEnv } from '../types.js'

export interface ClientConfigRouteOptions {
  db: Db
  logger: Logger
  servers: ClientServers
  /** MTA-STS policy of every domain we serve. */
  sts: StsPolicy
}

const MAX_TLS_REPORT_BYTES = 1024 * 1024

const domainOfEmail = (email: string | undefined | null) => {
  const e = (email ?? '').trim().toLowerCase()
  const at = e.lastIndexOf('@')
  if (at < 1 || at === e.length - 1) return null
  return { email: e, domain: e.slice(at + 1) }
}

/** Host header without port, lowercase. */
const hostOf = (header: string | undefined) => (header ?? '').toLowerCase().replace(/:\d+$/, '')

/**
 * Public, unauthenticated discovery endpoints for mail clients and other MTAs. They are served
 * on every host name that reaches the app (api.mail…, autoconfig.<domain>, mta-sts.<domain>);
 * the domain in question comes from the request, and unknown domains get 404.
 */
export function clientConfigRoutes(o: ClientConfigRouteOptions) {
  const r = new Hono<AppEnv>()
  const served = async (domain: string) => (await appForDomain(o.db, domain)) !== null

  // Thunderbird (and K-9/Thunderbird Android, Evolution, ...): autoconfig.<domain>/mail/... or
  // <domain>/.well-known/autoconfig/mail/... with ?emailaddress=. After an MX lookup Thunderbird
  // also asks autoconfig.<MX base domain>, so one host answers for every domain we serve.
  const thunderbird = async (c: import('hono').Context<AppEnv>) => {
    const fromQuery = domainOfEmail(c.req.query('emailaddress'))
    const host = hostOf(c.req.header('host'))
    const domain =
      fromQuery?.domain ??
      (host.startsWith('autoconfig.') ? host.slice('autoconfig.'.length) : null)
    if (!domain || !(await served(domain))) return c.text('Unknown domain', 404)
    return c.body(thunderbirdConfig(domain, o.servers), 200, {
      'content-type': 'application/xml; charset=utf-8',
      'cache-control': 'public, max-age=3600',
    })
  }
  r.get('/mail/config-v1.1.xml', thunderbird)
  r.get('/.well-known/autoconfig/mail/config-v1.1.xml', thunderbird)

  // Outlook (POX autodiscover). Outlook posts; some clients probe with GET first.
  const outlook = async (c: import('hono').Context<AppEnv>) => {
    const body = c.req.method === 'POST' ? (await c.req.text()).slice(0, 64 * 1024) : ''
    const target = domainOfEmail(autodiscoverEmail(body) ?? c.req.query('email'))
    if (!target || !(await served(target.domain))) return c.text('Unknown address', 404)
    return c.body(outlookAutodiscover(target.email, o.servers), 200, {
      'content-type': 'application/xml; charset=utf-8',
    })
  }
  for (const path of ['/autodiscover/autodiscover.xml', '/Autodiscover/Autodiscover.xml']) {
    r.on(['GET', 'POST'], path, outlook)
  }

  // Apple devices: a configuration profile the user opens on the iPhone/iPad/Mac.
  r.get('/mobileconfig', async (c) => {
    const target = domainOfEmail(c.req.query('email'))
    if (!target || !(await served(target.domain))) return c.text('Unknown address', 404)
    const name = c.req.query('name')?.slice(0, 100) || null
    return c.body(appleMobileconfig(target.email, { ...o.servers, displayName: name }), 200, {
      'content-type': 'application/x-apple-aspen-config; charset=utf-8',
      'content-disposition': `attachment; filename="${target.email.replace(/[^a-z0-9@._-]/g, '_')}.mobileconfig"`,
    })
  })

  // MTA-STS policy (RFC 8461 3.3): only on mta-sts.<domain>, for domains we serve.
  r.get('/.well-known/mta-sts.txt', async (c) => {
    const host = hostOf(c.req.header('host'))
    if (!host.startsWith('mta-sts.')) return c.text('Not found', 404)
    const domain = host.slice('mta-sts.'.length)
    if (!(await served(domain))) return c.text('Unknown domain', 404)
    return c.body(policyText(o.sts), 200, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'public, max-age=3600',
    })
  })

  // TLS reports over HTTPS (RFC 8460 3): other MTAs tell us how TLS to our MX went.
  r.post('/tlsrpt', async (c) => {
    const len = Number(c.req.header('content-length') ?? 0)
    if (len > MAX_TLS_REPORT_BYTES) return c.text('Too large', 413)
    const body = Buffer.from(await c.req.arrayBuffer())
    if (body.length > MAX_TLS_REPORT_BYTES) return c.text('Too large', 413)
    try {
      logTlsReport(o.logger, parseTlsReport(body), 'https')
    } catch (err) {
      o.logger.warn('tls report unreadable', { via: 'https', error: String(err) })
      return c.text('Bad report', 400)
    }
    return c.text('OK', 200)
  })

  return r
}
