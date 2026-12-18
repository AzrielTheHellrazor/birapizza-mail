/**
 * Future release (RFC 4865): `MAIL FROM:<a@b> HOLDFOR=<seconds>` or `HOLDUNTIL=<RFC 3339>` holds a
 * submission in the queue until then. JMAP passes the same parameters in the envelope.
 */

/** Longest hold, the same as the send API's `scheduled_at` limit (30 days). */
export const MAX_HOLD_SECONDS = 30 * 86_400

export class HoldError extends Error {}

/** `FUTURERELEASE <max-interval> <max-date-time>` arguments for EHLO / JMAP. */
export function futureReleaseArgs(now = new Date()): [string, string] {
  const max = new Date(now.getTime() + MAX_HOLD_SECONDS * 1000)
  return [String(MAX_HOLD_SECONDS), `${max.toISOString().slice(0, 19)}Z`]
}

/**
 * The release time requested by HOLDFOR / HOLDUNTIL, or null for none (or a time already past).
 * Throws HoldError on a bad value, on both at once, or past the 30-day limit.
 */
export function holdUntil(
  params: Record<string, unknown> | null | undefined,
  now = new Date(),
): Date | null {
  if (!params) return null
  const get = (name: string) => {
    const key = Object.keys(params).find((k) => k.toUpperCase() === name)
    return key === undefined ? undefined : params[key]
  }
  const holdFor = get('HOLDFOR')
  const until = get('HOLDUNTIL')
  if (holdFor === undefined && until === undefined) return null
  if (holdFor !== undefined && until !== undefined) {
    throw new HoldError('HOLDFOR and HOLDUNTIL cannot be used together')
  }
  let at: Date
  if (holdFor !== undefined) {
    if (typeof holdFor !== 'string' || !/^\d{1,9}$/.test(holdFor)) {
      throw new HoldError('HOLDFOR must be a number of seconds')
    }
    at = new Date(now.getTime() + Number(holdFor) * 1000)
  } else {
    if (
      typeof until !== 'string' ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/i.test(until)
    ) {
      throw new HoldError('HOLDUNTIL must be an RFC 3339 date-time')
    }
    at = new Date(until)
    if (Number.isNaN(at.getTime())) throw new HoldError('HOLDUNTIL must be an RFC 3339 date-time')
  }
  if (at.getTime() > now.getTime() + MAX_HOLD_SECONDS * 1000) {
    throw new HoldError(`Holds are limited to ${MAX_HOLD_SECONDS} seconds`)
  }
  return at.getTime() > now.getTime() ? at : null
}
