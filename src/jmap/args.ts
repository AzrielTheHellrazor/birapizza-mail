import { invalidArguments, MethodError } from './errors.js'
import type { JmapContext } from './types.js'

const ID = /^[A-Za-z0-9_-]{1,255}$/

/** The account the call targets; only the user's own account exists for them. */
export function accountOf(args: Record<string, unknown>, ctx: JmapContext): string {
  if (args.accountId !== ctx.account.id) {
    throw new MethodError('accountNotFound', 'No such account')
  }
  return ctx.account.id
}

export function idList(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string' && ID.test(v))) {
    throw invalidArguments(`${name} must be a list of ids`)
  }
  return value as string[]
}

/** `ids` of a /get call: null means all; otherwise checked against maxObjectsInGet. */
export function getIds(args: Record<string, unknown>, ctx: JmapContext): string[] | null {
  if (args.ids === undefined || args.ids === null) return null
  const ids = idList(args.ids, 'ids')
  if (ids.length > ctx.limits.maxObjectsInGet) throw new MethodError('requestTooLarge')
  return [...new Set(ids)]
}

/** `properties` of a /get call, checked against what the type supports. */
export function propertyList(
  value: unknown,
  supported: readonly string[],
  defaults: readonly string[],
  extra?: (p: string) => boolean,
): string[] {
  if (value === undefined || value === null) return [...defaults]
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
    throw invalidArguments('properties must be a list of strings')
  }
  const bad = value.filter((p) => !supported.includes(p) && !extra?.(p))
  if (bad.length > 0) throw invalidArguments(`Unknown properties: ${bad.join(', ')}`)
  return [...new Set(value as string[])]
}

export function bool(value: unknown, name: string, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'boolean') throw invalidArguments(`${name} must be a boolean`)
  return value
}

export function uint(value: unknown, name: string, fallback: number): number {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw invalidArguments(`${name} must be a non-negative integer`)
  }
  return value
}

export function int(value: unknown, name: string, fallback: number): number {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw invalidArguments(`${name} must be an integer`)
  }
  return value
}

/** JMAP UTCDate: second precision, `Z`. */
export function utcDate(d: Date): string {
  return `${d.toISOString().slice(0, 19)}Z`
}

/** Applies JMAP's position / anchor / limit rules to an id list (RFC 8620 section 5.5). */
export function window(
  ids: string[],
  args: Record<string, unknown>,
  maxLimit: number,
): { ids: string[]; position: number; limit?: number } {
  let position = int(args.position, 'position', 0)
  const requested =
    args.limit === undefined || args.limit === null ? undefined : uint(args.limit, 'limit', 0)
  const limit = Math.min(requested ?? maxLimit, maxLimit)
  if (args.anchor !== undefined && args.anchor !== null) {
    if (typeof args.anchor !== 'string') throw invalidArguments('anchor must be an id')
    const idx = ids.indexOf(args.anchor)
    if (idx === -1) throw new MethodError('anchorNotFound')
    position = Math.max(0, idx + int(args.anchorOffset, 'anchorOffset', 0))
  } else if (position < 0) {
    position = Math.max(0, ids.length + position)
  }
  return {
    ids: ids.slice(position, position + limit),
    position,
    ...(requested !== undefined && requested > maxLimit ? { limit } : {}),
  }
}
