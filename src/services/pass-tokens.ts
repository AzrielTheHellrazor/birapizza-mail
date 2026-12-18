import { and, desc, eq, isNull } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { type Pass, type PassToken, passes, passTokens } from '../db/schema.js'
import { randomBase62, safeEqual, sha256Hex } from '../lib/crypto.js'
import { ApiError, notFound } from '../lib/errors.js'
import { passUsable } from './passes.js'

const TOKEN_PATTERN = /^(bmg_[A-Za-z0-9]{8})_[A-Za-z0-9]{40}$/
export const MAX_TOKENS_PER_PASS = 10

export const isPassToken = (token: string) => TOKEN_PATTERN.test(token)

/** A guest's bearer tokens for MCP clients. */
export class PassTokenService {
  constructor(private readonly db: Db) {}

  async create(pass: Pass, name: string): Promise<{ token: string; record: PassToken }> {
    const active = await this.list(pass)
    if (active.filter((t) => !t.revokedAt).length >= MAX_TOKENS_PER_PASS) {
      throw new ApiError(422, 'too_many_tokens', `At most ${MAX_TOKENS_PER_PASS} active tokens`)
    }
    const prefix = `bmg_${randomBase62(8)}`
    const token = `${prefix}_${randomBase62(40)}`
    const [record] = await this.db
      .insert(passTokens)
      .values({ passId: pass.id, name, prefix, keyHash: sha256Hex(token) })
      .returning()
    if (!record) throw new Error('insert returned no row')
    return { token, record }
  }

  list(pass: Pass): Promise<PassToken[]> {
    return this.db
      .select()
      .from(passTokens)
      .where(eq(passTokens.passId, pass.id))
      .orderBy(desc(passTokens.createdAt))
  }

  async revoke(pass: Pass, id: string): Promise<PassToken> {
    const [row] = await this.db
      .update(passTokens)
      .set({ revokedAt: new Date() })
      .where(
        and(eq(passTokens.id, id), eq(passTokens.passId, pass.id), isNull(passTokens.revokedAt)),
      )
      .returning()
    if (row) return row
    const [existing] = await this.db
      .select()
      .from(passTokens)
      .where(and(eq(passTokens.id, id), eq(passTokens.passId, pass.id)))
    if (!existing) throw notFound('Token')
    return existing
  }

  /** The usable pass behind a token, or null. */
  async verify(token: string): Promise<Pass | null> {
    const m = TOKEN_PATTERN.exec(token)
    if (!m?.[1]) return null
    const [row] = await this.db
      .select({ token: passTokens, pass: passes })
      .from(passTokens)
      .innerJoin(passes, eq(passTokens.passId, passes.id))
      .where(eq(passTokens.prefix, m[1]))
    if (!row || row.token.revokedAt || !safeEqual(sha256Hex(token), row.token.keyHash)) return null
    if (!passUsable(row.pass)) return null
    const last = row.token.lastUsedAt?.getTime() ?? 0
    if (Date.now() - last > 60_000) {
      await this.db
        .update(passTokens)
        .set({ lastUsedAt: new Date() })
        .where(eq(passTokens.id, row.token.id))
    }
    return row.pass
  }
}

export function serializePassToken(t: PassToken) {
  return {
    id: t.id,
    name: t.name,
    prefix: t.prefix,
    last_used_at: t.lastUsedAt?.toISOString() ?? null,
    revoked_at: t.revokedAt?.toISOString() ?? null,
    created_at: t.createdAt.toISOString(),
  }
}
