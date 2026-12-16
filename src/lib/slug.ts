import { z } from 'zod'

/** Subdomains we never hand out to apps, to keep them free for infrastructure. */
const RESERVED = new Set([
  'admin',
  'api',
  'app',
  'autoconfig',
  'autodiscover',
  'bounce',
  'bounces',
  'cdn',
  'dmarc',
  'ftp',
  'git',
  'ns1',
  'ns2',
  'ntfy',
  'postmaster',
  'static',
  'status',
  'traefik',
  'vpn',
  'dkim',
  'imap',
  'jmap',
  'mail',
  'mta-sts',
  'mx',
  'pop',
  'pop3',
  'smtp',
  'webmail',
  'www',
])

/** App slug: a single DNS label, 3-32 chars, lowercase letters/digits/hyphens, starts with a letter. */
export const appSlugSchema = z
  .string()
  .regex(
    /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/,
    'slug must be 3-32 chars of a-z, 0-9 and "-", start with a letter and not end with "-"',
  )
  .refine((s) => !s.includes('--'), 'slug must not contain "--"')
  .refine((s) => !RESERVED.has(s), 'slug is reserved')
