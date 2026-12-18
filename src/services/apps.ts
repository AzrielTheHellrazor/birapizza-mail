import { and, desc, eq, isNull, like } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { type ApiKey, type App, apiKeys, apps, mailAccounts } from '../db/schema.js'
import { generateApiKey } from '../lib/api-key.js'
import { baseDomain } from '../lib/base-domain.js'
import { conflict, notFound } from '../lib/errors.js'
import { type AppFeatures, appFeatures } from '../lib/features.js'
import type { Logger } from '../lib/logger.js'

const PG_UNIQUE_VIOLATION = '23505'

function isUniqueViolation(err: unknown): boolean {
  // drizzle wraps driver errors; the postgres error is on `cause`.
  const e = err as { code?: string; cause?: { code?: string } }
  return e?.code === PG_UNIQUE_VIOLATION || e?.cause?.code === PG_UNIQUE_VIOLATION
}

export class AppService {
  constructor(
    private readonly db: Db,
    private readonly mailBaseDomain: string,
    /** Slug of the app that uses the base domain itself (BASE_DOMAIN_APP). */
    private readonly baseDomainApp?: string,
  ) {}

  /** `<base>` for the BASE_DOMAIN_APP app, `<slug>.<base>` for every other app. */
  primaryDomainFor(slug: string): string {
    return slug === this.baseDomainApp ? this.mailBaseDomain : `${slug}.${this.mailBaseDomain}`
  }

  /**
   * Moves every app whose primary domain no longer matches MAIL_BASE_DOMAIN/BASE_DOMAIN_APP to
   * its new domain, together with the accounts on the old primary domain (no alias is kept).
   * An account whose new address is already taken stays where it is and is logged.
   */
  async reconcileDomains(logger: Logger): Promise<void> {
    for (const app of await this.list()) {
      const from = app.mailDomain
      const to = this.primaryDomainFor(app.slug)
      if (from === to) continue
      const [holder] = await this.db
        .select({ id: apps.id })
        .from(apps)
        .where(eq(apps.mailDomain, to))
      if (holder) {
        logger.error('app domain move skipped: domain is taken', { app: app.slug, from, to })
        continue
      }
      const result = await this.db.transaction(async (tx) => {
        await tx.update(apps).set({ mailDomain: to }).where(eq(apps.id, app.id))
        const accounts = await tx
          .select({ id: mailAccounts.id, localPart: mailAccounts.localPart })
          .from(mailAccounts)
          .where(and(eq(mailAccounts.appId, app.id), like(mailAccounts.address, `%@${from}`)))
        const skipped: string[] = []
        for (const a of accounts) {
          const address = `${a.localPart}@${to}`
          const [taken] = await tx
            .select({ id: mailAccounts.id })
            .from(mailAccounts)
            .where(eq(mailAccounts.address, address))
          if (taken) skipped.push(address)
          else await tx.update(mailAccounts).set({ address }).where(eq(mailAccounts.id, a.id))
        }
        return { moved: accounts.length - skipped.length, skipped }
      })
      logger.info('app domain moved', { app: app.slug, from, to, accounts: result.moved })
      if (result.skipped.length > 0) {
        logger.warn('accounts left on the old domain: the new address is taken', {
          app: app.slug,
          addresses: result.skipped,
        })
      }
    }
  }

  async create(input: {
    slug: string
    name: string
    features?: Partial<AppFeatures>
    maxAccounts?: number | null
    dailySendLimit?: number
    baseDomainAccess?: boolean
    ownerPassId?: string | null
    defaultQuotaBytes?: number | null
    maxStorageBytes?: number | null
    trackOpens?: boolean
    trackClicks?: boolean
  }): Promise<App> {
    try {
      const [app] = await this.db
        .insert(apps)
        .values({
          slug: input.slug,
          name: input.name,
          mailDomain: this.primaryDomainFor(input.slug),
          features: input.features ? stripUndefined(input.features) : {},
          maxAccounts: input.maxAccounts ?? null,
          baseDomainAccess: input.baseDomainAccess ?? false,
          ownerPassId: input.ownerPassId ?? null,
          defaultQuotaBytes: input.defaultQuotaBytes ?? null,
          maxStorageBytes: input.maxStorageBytes ?? null,
          trackOpens: input.trackOpens ?? false,
          trackClicks: input.trackClicks ?? false,
          ...(input.dailySendLimit !== undefined ? { dailySendLimit: input.dailySendLimit } : {}),
        })
        .returning()
      if (!app) throw new Error('insert returned no row')
      return app
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict(`An app with slug "${input.slug}" already exists`)
      throw err
    }
  }

  list(): Promise<App[]> {
    return this.db.select().from(apps).orderBy(desc(apps.createdAt))
  }

  async get(id: string): Promise<App> {
    const [app] = await this.db.select().from(apps).where(eq(apps.id, id))
    if (!app) throw notFound('App')
    return app
  }

  async update(
    id: string,
    patch: {
      name?: string
      status?: App['status']
      dailySendLimit?: number
      baseDomainAccess?: boolean
      /** Merged into the stored switches; missing keys keep their value. */
      features?: Partial<AppFeatures>
      /** null removes the limit. */
      maxAccounts?: number | null
      /** Quota of accounts without their own; null means 1 GiB. */
      defaultQuotaBytes?: number | null
      /** Storage of all accounts together; null means no limit. */
      maxStorageBytes?: number | null
      /** Default open / click tracking of the send API. */
      trackOpens?: boolean
      trackClicks?: boolean
    },
  ): Promise<App> {
    const { features, ...rest } = patch
    const set: Partial<typeof apps.$inferInsert> = rest
    if (features) {
      const current = await this.get(id)
      set.features = { ...appFeatures(current), ...stripUndefined(features) }
    }
    const [app] = await this.db.update(apps).set(set).where(eq(apps.id, id)).returning()
    if (!app) throw notFound('App')
    return app
  }

  /** Whether a new app could take this slug (format is checked by the caller). */
  async slugAvailable(slug: string): Promise<boolean> {
    const [row] = await this.db.select({ id: apps.id }).from(apps).where(eq(apps.slug, slug))
    return !row
  }

  /** Deletes an app that has no accounts (used to undo a failed setup). */
  async deleteEmpty(id: string): Promise<void> {
    await this.db.delete(apps).where(eq(apps.id, id))
  }

  /** Stops outbound sending: queued mail waits, new mail is refused with 403. */
  async pauseSending(id: string, reason: string): Promise<App> {
    const [app] = await this.db
      .update(apps)
      .set({ sendingPausedAt: new Date(), sendingPausedReason: reason })
      .where(eq(apps.id, id))
      .returning()
    if (!app) throw notFound('App')
    return app
  }

  /** Lets queued mail go out again; rate checks start afresh from now. */
  async resumeSending(id: string): Promise<App> {
    const [app] = await this.db
      .update(apps)
      .set({ sendingPausedAt: null, sendingPausedReason: null, sendingResumedAt: new Date() })
      .where(eq(apps.id, id))
      .returning()
    if (!app) throw notFound('App')
    return app
  }

  /** Creates a key and returns the plain key once; only its hash is stored. */
  async createKey(appId: string, name: string): Promise<{ key: string; record: ApiKey }> {
    await this.get(appId)
    const generated = generateApiKey()
    const [record] = await this.db
      .insert(apiKeys)
      .values({ appId, name, prefix: generated.prefix, keyHash: generated.hash })
      .returning()
    if (!record) throw new Error('insert returned no row')
    return { key: generated.key, record }
  }

  async listKeys(appId: string): Promise<ApiKey[]> {
    await this.get(appId)
    return this.db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.appId, appId))
      .orderBy(desc(apiKeys.createdAt))
  }

  async revokeKey(appId: string, keyId: string): Promise<ApiKey> {
    const [record] = await this.db
      .update(apiKeys)
      .set({ revokedAt: new Date() })
      .where(and(eq(apiKeys.id, keyId), eq(apiKeys.appId, appId), isNull(apiKeys.revokedAt)))
      .returning()
    if (record) return record
    const [existing] = await this.db
      .select()
      .from(apiKeys)
      .where(and(eq(apiKeys.id, keyId), eq(apiKeys.appId, appId)))
    if (!existing) throw notFound('API key')
    return existing // already revoked: idempotent
  }

  /** Resolves a key prefix to its key row and app. Returns null when unknown. */
  async findKeyByPrefix(prefix: string): Promise<{ key: ApiKey; app: App } | null> {
    const [row] = await this.db
      .select({ key: apiKeys, app: apps })
      .from(apiKeys)
      .innerJoin(apps, eq(apiKeys.appId, apps.id))
      .where(eq(apiKeys.prefix, prefix))
    return row ?? null
  }

  async touchKey(keyId: string): Promise<void> {
    await this.db.update(apiKeys).set({ lastUsedAt: new Date() }).where(eq(apiKeys.id, keyId))
  }
}

function stripUndefined<T extends object>(o: T): Record<string, boolean> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined))
}

export function serializeApp(app: App) {
  return {
    id: app.id,
    slug: app.slug,
    name: app.name,
    mail_domain: app.mailDomain,
    status: app.status,
    daily_send_limit: app.dailySendLimit,
    max_accounts: app.maxAccounts,
    default_quota_bytes: app.defaultQuotaBytes,
    max_storage_bytes: app.maxStorageBytes,
    tracking: { opens: app.trackOpens, clicks: app.trackClicks },
    owner_pass_id: app.ownerPassId,
    suspended_by_pass: app.suspendedByPass,
    features: appFeatures(app),
    base_domain_access: app.baseDomainAccess,
    base_domain: baseDomain() ?? null,
    sending_paused: app.sendingPausedAt !== null,
    sending_paused_at: app.sendingPausedAt?.toISOString() ?? null,
    sending_paused_reason: app.sendingPausedReason,
    created_at: app.createdAt.toISOString(),
    updated_at: app.updatedAt.toISOString(),
  }
}

export function serializeKey(key: ApiKey) {
  return {
    id: key.id,
    name: key.name,
    prefix: key.prefix,
    last_used_at: key.lastUsedAt?.toISOString() ?? null,
    revoked_at: key.revokedAt?.toISOString() ?? null,
    created_at: key.createdAt.toISOString(),
  }
}
