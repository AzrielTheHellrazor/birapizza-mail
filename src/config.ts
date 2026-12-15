import { z } from 'zod'

const ConfigSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().url(),
  ADMIN_TOKEN: z.string().min(32, 'ADMIN_TOKEN must be at least 32 characters'),
  MAIL_BASE_DOMAIN: z
    .string()
    .regex(/^[a-z0-9.-]+\.[a-z]{2,}$/, 'MAIL_BASE_DOMAIN must be a lowercase domain')
    .default('mail.bira.pizza'),
  /** Directory for raw messages and other blobs. */
  BLOB_DIR: z.string().min(1).default('./data/blobs'),
  /** Largest message accepted, in bytes (default 25 MiB). */
  MAX_MESSAGE_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .default(25 * 1024 * 1024),
  /** Inbound MX listener port (25 in production). 0 disables it. */
  SMTP_INBOUND_PORT: z.coerce.number().int().min(0).max(65535).default(2525),
  /** Host name in the SMTP banner and Received headers. Defaults to MAIL_BASE_DOMAIN. */
  SMTP_HOSTNAME: z.string().min(1).optional(),
  /** PEM files for STARTTLS on the inbound listener (both or neither). */
  SMTP_TLS_KEY_FILE: z.string().min(1).optional(),
  SMTP_TLS_CERT_FILE: z.string().min(1).optional(),
  /** Verify SPF, DKIM and DMARC on inbound mail; DMARC p=reject is refused, quarantine goes to Junk. */
  SMTP_INBOUND_AUTH: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  /** Open inbound connections per client IPv4 address or IPv6 /64. */
  SMTP_INBOUND_MAX_CONN_PER_IP: z.coerce.number().int().min(1).max(1000).default(10),
  /** New inbound connections per client per minute. */
  SMTP_INBOUND_CONN_PER_MINUTE: z.coerce.number().int().min(1).max(10000).default(60),
  /** Rspamd scanner worker, e.g. http://rspamd:11333. Unset: no spam scanning. */
  RSPAMD_URL: z.preprocess((v) => (v === '' ? undefined : v), z.url().optional()),
  RSPAMD_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(15_000),
  /** Run the outbound delivery worker in this process. */
  OUTBOUND_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  /** Remote SMTP port for outbound delivery (25; other values only for testing). */
  OUTBOUND_PORT: z.coerce.number().int().min(1).max(65535).default(25),
  OUTBOUND_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(4),
  /** Warm-up day 1 (YYYY-MM-DD). Unset: no daily cap and no hourly provider caps. */
  WARMUP_START: z.iso.date().optional(),
  /** Warm-up steps `day:cap,...`; defaults to the approved plan (50 → 25k over 35 days). */
  WARMUP_SCHEDULE: z.string().optional(),
  OUTBOUND_PROVIDER_HOURLY_FRACTION: z.coerce.number().gt(0).max(1).default(0.1),
  OUTBOUND_PROVIDER_CONNECTIONS: z.coerce.number().int().min(1).max(50).default(2),
  OUTBOUND_IPV4_ONLY: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  /** Key for SRS bounce addresses of forwarded mail. Unset: derived from ADMIN_TOKEN. */
  SRS_SECRET: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(16).optional()),
  /** Most forwarding addresses per account. */
  FORWARD_MAX_TARGETS: z.coerce.number().int().min(0).max(50).default(5),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
})

export type Config = z.infer<typeof ConfigSchema>

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = ConfigSchema.safeParse(env)
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')
    throw new Error(`Invalid configuration:\n${issues}`)
  }
  const cfg = parsed.data
  if (Boolean(cfg.SMTP_TLS_KEY_FILE) !== Boolean(cfg.SMTP_TLS_CERT_FILE)) {
    throw new Error(
      'Invalid configuration:\n  SMTP_TLS_KEY_FILE and SMTP_TLS_CERT_FILE go together',
    )
  }
  return cfg
}
