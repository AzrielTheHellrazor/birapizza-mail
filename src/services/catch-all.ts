import { and, eq, isNotNull } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import {
  type App,
  appDomains,
  type DomainCatchAll,
  domainCatchAll,
  mailAccounts,
} from '../db/schema.js'
import { ApiError, notFound } from '../lib/errors.js'
import { assertFeature } from '../lib/features.js'

/**
 * Catch-all accounts of one app: mail for unknown addresses of a domain goes to one of the app's
 * accounts. Only the app's own domains qualify: its primary domain and its verified custom
 * domains. The shared base domain is the primary domain of its owner app only, so other apps
 * (even with base domain access) cannot catch its mail.
 */
export class CatchAllService {
  constructor(private readonly db: Db) {}

  list(app: App): Promise<DomainCatchAll[]> {
    return this.db.select().from(domainCatchAll).where(eq(domainCatchAll.appId, app.id))
  }

  async set(app: App, rawDomain: string, accountId: string): Promise<DomainCatchAll> {
    assertFeature(app, 'catch_all')
    const domain = rawDomain.trim().toLowerCase().replace(/\.$/, '')
    if (domain !== app.mailDomain) {
      const [own] = await this.db
        .select({ id: appDomains.id })
        .from(appDomains)
        .where(
          and(
            eq(appDomains.appId, app.id),
            eq(appDomains.domain, domain),
            isNotNull(appDomains.verifiedAt),
          ),
        )
      if (!own) {
        throw new ApiError(422, 'invalid_domain', `${domain} is not a domain of this app`, [
          { path: 'domain', message: 'Use the app domain or one of its verified custom domains' },
        ])
      }
    }
    const [account] = await this.db
      .select({ id: mailAccounts.id })
      .from(mailAccounts)
      .where(and(eq(mailAccounts.id, accountId), eq(mailAccounts.appId, app.id)))
    if (!account) throw notFound('Account')
    const [row] = await this.db
      .insert(domainCatchAll)
      .values({ domain, appId: app.id, accountId })
      .onConflictDoUpdate({
        target: domainCatchAll.domain,
        set: { accountId, appId: app.id, createdAt: new Date() },
      })
      .returning()
    if (!row) throw new Error('upsert returned no row')
    return row
  }

  async remove(app: App, rawDomain: string): Promise<void> {
    const domain = rawDomain.trim().toLowerCase().replace(/\.$/, '')
    const gone = await this.db
      .delete(domainCatchAll)
      .where(and(eq(domainCatchAll.domain, domain), eq(domainCatchAll.appId, app.id)))
      .returning({ domain: domainCatchAll.domain })
    if (gone.length === 0) throw notFound('Catch-all')
  }
}

export function serializeCatchAll(r: DomainCatchAll) {
  return { domain: r.domain, account_id: r.accountId, created_at: r.createdAt.toISOString() }
}
