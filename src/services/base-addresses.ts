import { and, asc, eq, ne } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { type App, type BaseAddress, baseAddresses, mailAccounts } from '../db/schema.js'
import { baseDomain } from '../lib/base-domain.js'
import { ApiError, conflict, forbidden, notFound } from '../lib/errors.js'

const PG_UNIQUE_VIOLATION = '23505'
const isUniqueViolation = (err: unknown) => {
  const e = err as { code?: string; cause?: { code?: string } }
  return e?.code === PG_UNIQUE_VIOLATION || e?.cause?.code === PG_UNIQUE_VIOLATION
}

/** Max base domain send addresses one app may hold. */
export const MAX_BASE_ADDRESSES_PER_APP = 20

/**
 * Send addresses on the shared base domain (`noreply@bira.pizza`). An app needs
 * `base_domain_access`; an address belongs to at most one app (held here or as an account).
 */
export class BaseAddressService {
  constructor(private readonly db: Db) {}

  private base(): string {
    const base = baseDomain()
    if (!base) throw new ApiError(422, 'no_base_domain', 'The service has no base domain')
    return base
  }

  private assertAccess(app: App): string {
    const base = this.base()
    if (app.mailDomain === base) {
      throw new ApiError(
        422,
        'owner_app',
        `This app owns ${base} and may send from any address on it`,
      )
    }
    if (!app.baseDomainAccess) throw forbidden(`This app may not use @${base} addresses`)
    return base
  }

  /** Whether `<local>@<base>` is free for `app` (or already the app's own); null = a new app. */
  async availability(
    app: App | null,
    localPart: string,
  ): Promise<{ address: string; available: boolean; held_by_you: boolean }> {
    const base = this.base()
    const address = `${localPart}@${base}`
    const [held] = await this.db
      .select({ appId: baseAddresses.appId })
      .from(baseAddresses)
      .where(eq(baseAddresses.localPart, localPart))
    const [account] = await this.db
      .select({ appId: mailAccounts.appId })
      .from(mailAccounts)
      .where(eq(mailAccounts.address, address))
    const owner = held?.appId ?? account?.appId
    const mine = owner !== undefined && owner === app?.id
    return { address, available: !owner || mine, held_by_you: mine }
  }

  async claim(app: App, localPart: string): Promise<BaseAddress> {
    const base = this.assertAccess(app)
    const [taken] = await this.db
      .select({ id: mailAccounts.id })
      .from(mailAccounts)
      .where(and(eq(mailAccounts.address, `${localPart}@${base}`), ne(mailAccounts.appId, app.id)))
    if (taken) throw conflict('This address is taken')
    const existing = await this.list(app)
    const mine = existing.find((a) => a.localPart === localPart)
    if (mine) return mine
    if (existing.length >= MAX_BASE_ADDRESSES_PER_APP) {
      throw new ApiError(
        422,
        'too_many_addresses',
        `At most ${MAX_BASE_ADDRESSES_PER_APP} base domain addresses per app`,
      )
    }
    try {
      const [row] = await this.db
        .insert(baseAddresses)
        .values({ appId: app.id, localPart })
        .returning()
      if (!row) throw new Error('insert returned no row')
      return row
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict('This address is taken')
      throw err
    }
  }

  list(app: App): Promise<BaseAddress[]> {
    return this.db
      .select()
      .from(baseAddresses)
      .where(eq(baseAddresses.appId, app.id))
      .orderBy(asc(baseAddresses.localPart))
  }

  async release(app: App, id: string): Promise<void> {
    const deleted = await this.db
      .delete(baseAddresses)
      .where(and(eq(baseAddresses.id, id), eq(baseAddresses.appId, app.id)))
      .returning({ id: baseAddresses.id })
    if (deleted.length === 0) throw notFound('Address')
  }
}

export function serializeBaseAddress(a: BaseAddress) {
  return {
    id: a.id,
    local_part: a.localPart,
    address: `${a.localPart}@${baseDomain() ?? ''}`,
    created_at: a.createdAt.toISOString(),
  }
}
