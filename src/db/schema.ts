import { sql } from 'drizzle-orm'
import {
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'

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

/** A mailbox owned by an app, always under the app's mail domain. */
export const mailAccounts = pgTable(
  'mail_accounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appId: uuid('app_id')
      .notNull()
      .references(() => apps.id, { onDelete: 'restrict' }),
    localPart: text('local_part').notNull(),
    /** Full address, lowercase. Globally unique. */
    address: text('address').notNull().unique(),
    displayName: text('display_name'),
    /** scrypt hash (see `lib/password.ts`). Used for IMAP/JMAP/SMTP login later. */
    passwordHash: text('password_hash').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => sql`now()`),
  },
  (t) => [unique('mail_accounts_app_local_part_unique').on(t.appId, t.localPart)],
)

export type App = typeof apps.$inferSelect
export type ApiKey = typeof apiKeys.$inferSelect
export type MailAccount = typeof mailAccounts.$inferSelect

/** JMAP mailbox roles (RFC 8621 / IANA registry) that we create for every account. */
export const DEFAULT_MAILBOXES = [
  { role: 'inbox', name: 'Inbox' },
  { role: 'drafts', name: 'Drafts' },
  { role: 'sent', name: 'Sent' },
  { role: 'junk', name: 'Junk' },
  { role: 'trash', name: 'Trash' },
  { role: 'archive', name: 'Archive' },
] as const

/** A folder of one account (JMAP Mailbox). */
export const mailboxes = pgTable(
  'mailboxes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => mailAccounts.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** `inbox`, `sent`, ... or null for user folders. At most one mailbox per role. */
    role: text('role'),
    parentId: uuid('parent_id'),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('mailboxes_account_role_unique')
      .on(t.accountId, t.role)
      .where(sql`${t.role} is not null`),
    uniqueIndex('mailboxes_account_parent_name_unique').on(
      t.accountId,
      sql`coalesce(${t.parentId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
      t.name,
    ),
  ],
)

export interface Addr {
  name: string | null
  email: string
}

/**
 * A stored message (JMAP Email). The raw RFC 5322 bytes live in the blob store under `blobId`
 * (SHA-256); the columns here are the parsed fields needed for listing, searching and threading.
 */
export const messages = pgTable(
  'messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => mailAccounts.id, { onDelete: 'cascade' }),
    threadId: uuid('thread_id').notNull(),
    blobId: text('blob_id').notNull(),
    size: integer('size').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    /** Message-ID header without angle brackets. */
    messageIdHeader: text('message_id_header'),
    inReplyTo: text('in_reply_to').array().notNull().default(sql`'{}'::text[]`),
    references: text('references').array().notNull().default(sql`'{}'::text[]`),
    subject: text('subject'),
    from: jsonb('from').$type<Addr[]>().notNull().default([]),
    to: jsonb('to').$type<Addr[]>().notNull().default([]),
    cc: jsonb('cc').$type<Addr[]>().notNull().default([]),
    bcc: jsonb('bcc').$type<Addr[]>().notNull().default([]),
    replyTo: jsonb('reply_to').$type<Addr[]>().notNull().default([]),
    /** First ~256 characters of the text body. */
    preview: text('preview').notNull().default(''),
    hasAttachment: boolean('has_attachment').notNull().default(false),
    /** JMAP keywords, lowercase: `$seen`, `$flagged`, `$draft`, `$answered`, ... */
    keywords: text('keywords').array().notNull().default(sql`'{}'::text[]`),
  },
  (t) => [
    index('messages_account_received_idx').on(t.accountId, t.receivedAt.desc(), t.id.desc()),
    index('messages_account_message_id_idx').on(t.accountId, t.messageIdHeader),
    index('messages_thread_idx').on(t.threadId),
  ],
)

/** A message can be in several mailboxes (JMAP `mailboxIds`). */
export const messageMailboxes = pgTable(
  'message_mailboxes',
  {
    messageId: uuid('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    mailboxId: uuid('mailbox_id')
      .notNull()
      .references(() => mailboxes.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.messageId, t.mailboxId] }), index().on(t.mailboxId)],
)

export type Mailbox = typeof mailboxes.$inferSelect
export type Message = typeof messages.$inferSelect
