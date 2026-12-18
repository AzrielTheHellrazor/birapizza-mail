import { z } from 'zod'

/** Addresses every mail domain must keep for operators (RFC 2142) and bounces. */
export const RESERVED_LOCAL_PARTS: ReadonlySet<string> = new Set([
  'postmaster',
  'abuse',
  'hostmaster',
  'mailer-daemon',
  'tls-reports',
])

/** `tls-reports@<base domain>` receives TLS reports (RFC 8460); they are parsed and logged. */
export const TLS_REPORT_LOCAL_PART = 'tls-reports'

/**
 * Mailbox local part. Deliberately stricter than RFC 5321: lowercase letters, digits and `.`, `_`, `-`;
 * 1-64 chars; starts and ends with a letter or digit; no `..`. `+` is left out because it marks
 * sub-addresses (`ali+news@...` is delivered to `ali@...`, see `lib/plus.ts`).
 */
export const localPartSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/,
    'local_part must be 1-64 chars of a-z, 0-9, ".", "_", "-" and start and end with a letter or digit',
  )
  .refine((s) => !s.includes('..'), 'local_part must not contain ".."')
  .refine((s) => !RESERVED_LOCAL_PARTS.has(s), 'local_part is reserved')

export const passwordSchema = z.string().min(12, 'password must be at least 12 characters').max(128)
