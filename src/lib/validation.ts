import type { Context } from 'hono'
import type { z } from 'zod'
import { ApiError } from './errors.js'

/** Parses the JSON body against a schema, throwing a 400 `validation_error` on failure. */
export async function parseBody<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  let raw: unknown
  try {
    raw = await c.req.json()
  } catch {
    throw new ApiError(400, 'invalid_json', 'Request body must be valid JSON')
  }
  return parseWith(schema, raw)
}

export function parseWith<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value)
  if (!result.success) {
    throw new ApiError(
      400,
      'validation_error',
      'Request is invalid',
      result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    )
  }
  return result.data
}
