import { sql } from 'drizzle-orm'
import { index, pgEnum, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'

export const appStatus = pgEnum('app_status', ['active', 'suspended'])

/** A tenant: one of Batu's applications using the mail service. */
export const apps = pgTable('apps', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** DNS-safe, immutable. The app's mail domain is `<slug>.<MAIL_BASE_DOMAIN>`. */
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  /** Primary mail domain, fixed at creation. */
  mailDomain: text('mail_domain').notNull().unique(),
  status: appStatus('status').notNull().default('active'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => sql`now()`),
})

/** API keys belong to exactly one app; a key only ever sees its own app's resources. */
export const apiKeys = pgTable(
  'api_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appId: uuid('app_id')
      .notNull()
      .references(() => apps.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** Public, non-secret part of the key used for lookup (e.g. `bm_ab12cd34`). */
    prefix: text('prefix').notNull().unique(),
    /** SHA-256 of the full key, hex. The plain key is shown once and never stored. */
    keyHash: text('key_hash').notNull(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('api_keys_app_id_idx').on(t.appId)],
)

export type App = typeof apps.$inferSelect
export type ApiKey = typeof apiKeys.$inferSelect
