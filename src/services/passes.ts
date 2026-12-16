import { randomInt } from 'node:crypto'
import { and, count, desc, eq, isNotNull, lt, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Db } from '../db/client.js'
import { type App, apps, type Pass, passes } from '../db/schema.js'
import { sha256Hex } from '../lib/crypto.js'
import { ApiError, conflict, forbidden, notFound } from '../lib/errors.js'
import { APP_FEATURES, type AppFeatures, appFeatures, featurePatchSchema } from '../lib/features.js'
import type { SetupCeilings } from './setup.js'

const PG_UNIQUE_VIOLATION = '23505'
const isUniqueViolation = (err: unknown) => {
  const e = err as { code?: string; cause?: { code?: string } }
  return e?.code === PG_UNIQUE_VIOLATION || e?.cause?.code === PG_UNIQUE_VIOLATION
}

/** No 0/O/1/I/L: codes are read and typed by people. */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const CODE_GROUPS = 4

export function generatePassCode(): string {
  const group = () =>
    Array.from({ length: 4 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('')
  return `BIRA-${Array.from({ length: CODE_GROUPS }, group).join('-')}`
}

/** Codes are compared without case, spaces or dashes. */
const normalizeCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, '')
const hashCode = (code: string) => sha256Hex(`pass:${normalizeCode(code)}`)

const ceilingFields = {
  note: z.string().trim().max(500).nullable().optional(),
  max_apps: z.number().int().min(1).max(100).optional(),
  features: featurePatchSchema.optional(),
  max_daily_send_limit: z.number().int().min(0).max(1_000_000).optional(),
  max_accounts: z.number().int().min(0).max(1_000_000).nullable().optional(),
  base_domain_access: z.boolean().optional(),
  expires_at: z.iso.datetime({ offset: true }).nullable().optional(),
}
export const createPassSchema = z.object(ceilingFields)
export const updatePassSchema = z
  .object({ ...ceilingFields, status: z.enum(['active', 'suspended', 'revoked']).optional() })
  .refine((b) => Object.values(b).some((v) => v !== undefined), 'nothing to update')
export type CreatePassInput = z.infer<typeof createPassSchema>
export type UpdatePassInput = z.infer<typeof updatePassSchema>

/** Whether the pass lets its guest in and keeps its apps running. */
export function passUsable(pass: Pass, now = new Date()): boolean {
  return pass.status === 'active' && (!pass.expiresAt || pass.expiresAt > now)
}

/** Features a pass allows: only those set to true. */
export function passFeatures(pass: Pick<Pass, 'features'>): AppFeatures {
  const stored = (pass.features ?? {}) as Record<string, unknown>
  return Object.fromEntries(APP_FEATURES.map((f) => [f, stored[f] === true])) as AppFeatures
}

export function passCeilings(pass: Pass): SetupCeilings {
  return {
    features: passFeatures(pass),
    maxDailySendLimit: pass.maxDailySendLimit,
    maxAccounts: pass.maxAccounts,
    baseDomainAccess: pass.baseDomainAccess,
  }
}

/**
 * Developer invites (K2, K3, K6): created by the admin, bound to a guest's email on first
 * login. Suspending, revoking or expiring a pass suspends its apps; making it usable again
 * resumes the apps it suspended. Lowering a ceiling pulls the apps' values down to it.
 */
export class PassService {
  constructor(
    private readonly db: Db,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async create(input: CreatePassInput): Promise<{ pass: Pass; code: string }> {
    const code = generatePassCode()
    const [pass] = await this.db
      .insert(passes)
      .values({
        codeHash: hashCode(code),
        codeHint: code.slice(0, 9),
        note: input.note ?? null,
        maxApps: input.max_apps ?? 1,
        features: Object.fromEntries(
          Object.entries(input.features ?? {}).filter(([, v]) => v !== undefined),
        ) as Record<string, boolean>,
        maxDailySendLimit: input.max_daily_send_limit ?? 200,
        maxAccounts: input.max_accounts ?? null,
        baseDomainAccess: input.base_domain_access ?? false,
        expiresAt: input.expires_at ? new Date(input.expires_at) : null,
      })
      .returning()
    if (!pass) throw new Error('insert returned no row')
    return { pass, code }
  }

  async list(): Promise<{ pass: Pass; apps: number }[]> {
    const rows = await this.db.select().from(passes).orderBy(desc(passes.createdAt))
    const counts = await this.db
      .select({ passId: apps.ownerPassId, n: count() })
      .from(apps)
      .where(isNotNull(apps.ownerPassId))
      .groupBy(apps.ownerPassId)
    const by = new Map(counts.map((c) => [c.passId, Number(c.n)]))
    return rows.map((pass) => ({ pass, apps: by.get(pass.id) ?? 0 }))
  }

  async get(id: string): Promise<Pass> {
    const [pass] = await this.db.select().from(passes).where(eq(passes.id, id))
    if (!pass) throw notFound('Pass')
    return pass
  }

  appsOf(passId: string): Promise<App[]> {
    return this.db
      .select()
      .from(apps)
      .where(eq(apps.ownerPassId, passId))
      .orderBy(desc(apps.createdAt))
  }

  async update(id: string, input: UpdatePassInput): Promise<Pass> {
    const current = await this.get(id)
    const set: Partial<typeof passes.$inferInsert> = {}
    if (input.note !== undefined) set.note = input.note
    if (input.max_apps !== undefined) set.maxApps = input.max_apps
    if (input.features) {
      set.features = {
        ...passFeatures(current),
        ...Object.fromEntries(Object.entries(input.features).filter(([, v]) => v !== undefined)),
      } as Record<string, boolean>
    }
    if (input.max_daily_send_limit !== undefined) set.maxDailySendLimit = input.max_daily_send_limit
    if (input.max_accounts !== undefined) set.maxAccounts = input.max_accounts
    if (input.base_domain_access !== undefined) set.baseDomainAccess = input.base_domain_access
    if (input.expires_at !== undefined) {
      set.expiresAt = input.expires_at ? new Date(input.expires_at) : null
    }
    if (input.status !== undefined) set.status = input.status
    const [pass] = await this.db.update(passes).set(set).where(eq(passes.id, id)).returning()
    if (!pass) throw notFound('Pass')
    await this.applyCeilings(pass)
    await this.applyUsable(pass)
    return pass
  }

  /** Pulls the pass's apps down to its ceilings. */
  private async applyCeilings(pass: Pass): Promise<void> {
    const allowed = passFeatures(pass)
    for (const app of await this.appsOf(pass.id)) {
      const features = appFeatures(app)
      for (const f of APP_FEATURES) if (!allowed[f]) features[f] = false
      const set: Partial<typeof apps.$inferInsert> = { features }
      if (app.dailySendLimit > pass.maxDailySendLimit) set.dailySendLimit = pass.maxDailySendLimit
      if (
        pass.maxAccounts !== null &&
        (app.maxAccounts === null || app.maxAccounts > pass.maxAccounts)
      ) {
        set.maxAccounts = pass.maxAccounts
      }
      if (!pass.baseDomainAccess) set.baseDomainAccess = false
      await this.db.update(apps).set(set).where(eq(apps.id, app.id))
    }
  }

  /** Suspends or resumes the pass's apps to match whether the pass is usable (K3). */
  private async applyUsable(pass: Pass): Promise<void> {
    if (passUsable(pass, this.now())) {
      await this.db
        .update(apps)
        .set({ status: 'active', suspendedByPass: false })
        .where(and(eq(apps.ownerPassId, pass.id), eq(apps.suspendedByPass, true)))
    } else {
      await this.db
        .update(apps)
        .set({ status: 'suspended', suspendedByPass: true })
        .where(and(eq(apps.ownerPassId, pass.id), eq(apps.status, 'active')))
    }
  }

  /** Suspends the apps of passes that expired since the last run. */
  async sweepExpired(): Promise<number> {
    const expired = await this.db
      .select()
      .from(passes)
      .where(and(eq(passes.status, 'active'), lt(passes.expiresAt, this.now())))
    for (const pass of expired) await this.applyUsable(pass)
    return expired.length
  }

  /** First login: binds the code to the email. Later logins go by magic link. */
  async bindCode(code: string, rawEmail: string): Promise<Pass> {
    const email = rawEmail.trim().toLowerCase()
    const [pass] = await this.db
      .select()
      .from(passes)
      .where(eq(passes.codeHash, hashCode(code)))
    if (!pass || !passUsable(pass, this.now())) {
      throw new ApiError(401, 'invalid_pass', 'This code is not valid')
    }
    if (pass.email) {
      throw new ApiError(
        409,
        'pass_bound',
        'This code is already in use; sign in with the link sent to your email',
      )
    }
    try {
      const [bound] = await this.db
        .update(passes)
        .set({ email, boundAt: this.now(), lastLoginAt: this.now() })
        .where(and(eq(passes.id, pass.id), sql`${passes.email} is null`))
        .returning()
      if (!bound) throw conflict('This code is already in use')
      return bound
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict('This email already has a pass')
      throw err
    }
  }

  /** The usable pass bound to this email, if any. */
  async findByEmail(rawEmail: string): Promise<Pass | null> {
    const [pass] = await this.db
      .select()
      .from(passes)
      .where(eq(passes.email, rawEmail.trim().toLowerCase()))
    return pass && passUsable(pass, this.now()) ? pass : null
  }

  async touchLogin(id: string): Promise<void> {
    await this.db.update(passes).set({ lastLoginAt: this.now() }).where(eq(passes.id, id))
  }

  /** Throws unless the pass may open another app. */
  async assertCanOpenApp(pass: Pass): Promise<void> {
    if (!passUsable(pass, this.now())) throw forbidden('This pass is not active')
    const [row] = await this.db
      .select({ n: count() })
      .from(apps)
      .where(eq(apps.ownerPassId, pass.id))
    if (Number(row?.n ?? 0) >= pass.maxApps) {
      throw new ApiError(
        403,
        'app_limit_reached',
        `This pass may open at most ${pass.maxApps} apps`,
        {
          max_apps: pass.maxApps,
        },
      )
    }
  }
}

export function serializePass(pass: Pass, appCount?: number) {
  return {
    id: pass.id,
    code_hint: pass.codeHint,
    note: pass.note,
    email: pass.email,
    bound_at: pass.boundAt?.toISOString() ?? null,
    max_apps: pass.maxApps,
    features: passFeatures(pass),
    max_daily_send_limit: pass.maxDailySendLimit,
    max_accounts: pass.maxAccounts,
    base_domain_access: pass.baseDomainAccess,
    status: pass.status,
    usable: passUsable(pass),
    expires_at: pass.expiresAt?.toISOString() ?? null,
    last_login_at: pass.lastLoginAt?.toISOString() ?? null,
    created_at: pass.createdAt.toISOString(),
    ...(appCount !== undefined ? { apps: appCount } : {}),
  }
}
