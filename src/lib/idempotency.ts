import { and, eq, lt, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { idempotencyKeys } from '../db/schema.js'
import { sha256Hex } from './crypto.js'
import { ApiError } from './errors.js'

export const IDEMPOTENCY_TTL_HOURS = 24
const KEY = /^[\x21-\x7e]{1,256}$/

export interface StoredResponse {
  status: number
  body: unknown
}

/**
 * Runs `fn` once per (app, key). A retry with the same key and the same request gets the stored
 * response; the same key with a different request is a 422; a retry while the first request is
 * still running is a 409. Failed requests (4xx/5xx thrown as errors) release the key, so the
 * client can fix the request and retry with it.
 */
export async function withIdempotency(
  db: Db,
  appId: string,
  key: string | undefined,
  request: string,
  fn: () => Promise<StoredResponse>,
): Promise<StoredResponse & { replayed: boolean }> {
  if (key === undefined) return { ...(await fn()), replayed: false }
  if (!KEY.test(key)) {
    throw new ApiError(
      400,
      'validation_error',
      'Idempotency-Key must be 1-256 printable ASCII characters',
    )
  }
  const requestHash = sha256Hex(request)

  // Expired keys of this app are dropped first so they can be reused.
  await db
    .delete(idempotencyKeys)
    .where(
      and(
        eq(idempotencyKeys.appId, appId),
        lt(
          idempotencyKeys.createdAt,
          sql`now() - make_interval(hours => ${IDEMPOTENCY_TTL_HOURS})`,
        ),
      ),
    )
  const inserted = await db
    .insert(idempotencyKeys)
    .values({ appId, key, requestHash })
    .onConflictDoNothing()
    .returning({ key: idempotencyKeys.key })

  if (inserted.length === 0) {
    const [existing] = await db
      .select()
      .from(idempotencyKeys)
      .where(and(eq(idempotencyKeys.appId, appId), eq(idempotencyKeys.key, key)))
    if (!existing) throw new ApiError(409, 'concurrent_idempotent_request', 'Retry the request')
    if (existing.requestHash !== requestHash) {
      throw new ApiError(
        422,
        'invalid_idempotent_request',
        'This Idempotency-Key was already used with a different request',
      )
    }
    if (existing.statusCode === null) {
      throw new ApiError(
        409,
        'concurrent_idempotent_request',
        'A request with this Idempotency-Key is still being processed',
      )
    }
    return { status: existing.statusCode, body: existing.response, replayed: true }
  }

  try {
    const result = await fn()
    await db
      .update(idempotencyKeys)
      .set({ statusCode: result.status, response: result.body })
      .where(and(eq(idempotencyKeys.appId, appId), eq(idempotencyKeys.key, key)))
    return { ...result, replayed: false }
  } catch (err) {
    await db
      .delete(idempotencyKeys)
      .where(and(eq(idempotencyKeys.appId, appId), eq(idempotencyKeys.key, key)))
    throw err
  }
}
