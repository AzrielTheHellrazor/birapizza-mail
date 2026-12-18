import { sql } from 'drizzle-orm'
import {
  bigint,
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
import type { MailRule } from '../services/rule-types.js'

export const appStatus = pgEnum('app_status', ['active', 'suspended'])

export const passStatus = pgEnum('pass_status', ['active', 'suspended', 'revoked'])

/**
 * A developer invite ("Geliştirici daveti"): lets a guest open apps of their own in the console,
 * within the ceilings set here. The code is bound to the guest's email on first login; later
 * logins go by magic link to that email.
 */
export const passes = pgTable('passes', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** SHA-256 of the code; the code is shown once. */
  codeHash: text('code_hash').notNull().unique(),
  /** First characters of the code, to tell passes apart in lists. */
  codeHint: text('code_hint').notNull(),
  note: text('note'),
  /** Set on the first login; lowercase. */
  email: text('email').unique(),
  boundAt: timestamp('bound_at', { withTimezone: true }),
  /** 1 = single-app pass. */
  maxApps: integer('max_apps').notNull().default(1),
  /** Features the guest may turn on in their apps (missing = not allowed). */
  features: jsonb('features').$type<Record<string, boolean>>().notNull().default({}),
  maxDailySendLimit: integer('max_daily_send_limit').notNull().default(200),
  /** Per app; null = no ceiling. */
  maxAccounts: integer('max_accounts'),
  /** May hold `<local>@<MAIL_BASE_DOMAIN>` send addresses. */
  baseDomainAccess: boolean('base_domain_access').notNull().default(false),
  status: passStatus('status').notNull().default('active'),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => sql`now()`),
})

export type Pass = typeof passes.$inferSelect

/** A tenant: one of Batu's applications using the mail service. */
export const apps = pgTable('apps', {
  id: uuid('id').primaryKey().defaultRandom(),
  /**
   * DNS-safe, immutable. The app's mail domain is `<slug>.<MAIL_BASE_DOMAIN>` (`<MAIL_BASE_DOMAIN>`
   * itself for the BASE_DOMAIN_APP app).
   */
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  /** Primary mail domain. Follows MAIL_BASE_DOMAIN: realigned on startup (`AppService.reconcileDomains`). */
  mailDomain: text('mail_domain').notNull().unique(),
  status: appStatus('status').notNull().default('active'),
  /** May open and send from `<local>@<MAIL_BASE_DOMAIN>` addresses (granted by an admin). */
  baseDomainAccess: boolean('base_domain_access').notNull().default(false),
  /**
   * Explicit feature switches (`src/lib/features.ts`). A feature missing from the map is on;
   * read it through `appFeatures()`.
   */
  features: jsonb('features').$type<Record<string, boolean>>().notNull().default({}),
  /** Most mailbox accounts the app may hold; null = no limit. */
  maxAccounts: integer('max_accounts'),
  /** Quota of the app's accounts that set none; null: 1 GiB. */
  defaultQuotaBytes: bigint('default_quota_bytes', { mode: 'number' }),
  /** Storage of all the app's accounts together; null: unlimited. */
  maxStorageBytes: bigint('max_storage_bytes', { mode: 'number' }),
  /** Default open / click tracking of the send API (decision Y5: off). */
  trackOpens: boolean('track_opens').notNull().default(false),
  trackClicks: boolean('track_clicks').notNull().default(false),
  /** The guest pass the app was opened with; null = the admin's. */
  ownerPassId: uuid('owner_pass_id').references(() => passes.id, { onDelete: 'restrict' }),
  /** Suspended because its pass was suspended, revoked or expired (undone with the pass). */
  suspendedByPass: boolean('suspended_by_pass').notNull().default(false),
  /** Outbound messages per rolling 24 hours (IP warm-up and abuse guard). */
  dailySendLimit: integer('daily_send_limit').notNull().default(200),
  /**
   * Set when outbound sending is stopped (automatically on high bounce/complaint rates, or by
   * an admin). Queued mail waits and new mail is refused until an admin resumes sending.
   */
  sendingPausedAt: timestamp('sending_paused_at', { withTimezone: true }),
  sendingPausedReason: text('sending_paused_reason'),
  /** Last resume: rate checks only count events after it, so old bounces do not re-pause. */
  sendingResumedAt: timestamp('sending_resumed_at', { withTimezone: true }),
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
    /** External addresses that get a copy of every accepted, non-junk message (forwarding). */
    forwardTo: text('forward_to').array().notNull().default(sql`'{}'::text[]`),
    /** With forwarding on: also keep the message in this account (false: forward only). */
    forwardKeepCopy: boolean('forward_keep_copy').notNull().default(true),
    /** `ali+tag@` reaches `ali@` and the account may send as it (on unless turned off). */
    plusAddressing: boolean('plus_addressing').notNull().default(true),
    /** Seconds JMAP submissions wait before release, so the client can undo them. */
    sendDelaySeconds: integer('send_delay_seconds').notNull().default(0),
    /** Inbound filter rules (conditions -> actions), see services/rules.ts. */
    rules: jsonb('rules').$type<MailRule[]>().notNull().default([]),
    /** Storage quota in bytes; null uses the app default (else 1 GiB). */
    quotaBytes: bigint('quota_bytes', { mode: 'number' }),
    /** Sum of the account's message sizes, kept by a trigger on `messages`. */
    usedBytes: bigint('used_bytes', { mode: 'number' }).notNull().default(0),
    messageCount: integer('message_count').notNull().default(0),
    /** Set when the 90% warning went out; cleared once usage falls below 80%. */
    quotaWarnedAt: timestamp('quota_warned_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => sql`now()`),
  },
  // The address is unique; the same local part may exist on each of the app's domains.
  (t) => [index('mail_accounts_app_id_idx').on(t.appId)],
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
    /** IMAP UIDVALIDITY; changes only if UIDs of the mailbox are ever reassigned. */
    uidValidity: integer('uid_validity')
      .notNull()
      .default(sql`(extract(epoch from now()))::integer`),
    /** IMAP UIDNEXT: the UID the next message added to this mailbox gets (database trigger). */
    uidNext: integer('uid_next').notNull().default(1),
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
    /** IMAP UID within the mailbox. Always set by a database trigger from `uid_next`. */
    uid: integer('uid').notNull().default(0),
    /**
     * IMAP CONDSTORE mod-sequence (RFC 7162). Set by triggers from `imap_modseq_seq` when the
     * message enters the mailbox and whenever its keywords change.
     */
    modseq: bigint('modseq', { mode: 'number' }).notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.messageId, t.mailboxId] }),
    index().on(t.mailboxId),
    uniqueIndex('message_mailboxes_mailbox_uid_unique').on(t.mailboxId, t.uid),
  ],
)

/** Catch-all: mail for unknown addresses of a domain goes to one account of the domain's app. */
export const domainCatchAll = pgTable('domain_catch_all', {
  domain: text('domain').primaryKey(),
  appId: uuid('app_id')
    .notNull()
    .references(() => apps.id, { onDelete: 'cascade' }),
  accountId: uuid('account_id')
    .notNull()
    .references(() => mailAccounts.id, { onDelete: 'cascade' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export type DomainCatchAll = typeof domainCatchAll.$inferSelect

/** Out-of-office reply of an account (JMAP VacationResponse, RFC 8621 8). */
export const vacationResponses = pgTable('vacation_responses', {
  accountId: uuid('account_id')
    .primaryKey()
    .references(() => mailAccounts.id, { onDelete: 'cascade' }),
  isEnabled: boolean('is_enabled').notNull().default(false),
  fromDate: timestamp('from_date', { withTimezone: true }),
  toDate: timestamp('to_date', { withTimezone: true }),
  subject: text('subject'),
  textBody: text('text_body'),
  htmlBody: text('html_body'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

export type VacationResponse = typeof vacationResponses.$inferSelect

/** Who got an out-of-office reply when: one reply per sender per period (RFC 3834 2). */
export const vacationReplies = pgTable(
  'vacation_replies',
  {
    accountId: uuid('account_id')
      .notNull()
      .references(() => mailAccounts.id, { onDelete: 'cascade' }),
    sender: text('sender').notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.accountId, t.sender] })],
)

/** UIDs removed from a mailbox, with the mod-sequence of the removal (QRESYNC VANISHED). */
export const imapExpunged = pgTable(
  'imap_expunged',
  {
    mailboxId: uuid('mailbox_id')
      .notNull()
      .references(() => mailboxes.id, { onDelete: 'cascade' }),
    uid: integer('uid').notNull(),
    modseq: bigint('modseq', { mode: 'number' }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.mailboxId, t.uid] }),
    index('imap_expunged_mailbox_modseq').on(t.mailboxId, t.modseq),
  ],
)

export type Mailbox = typeof mailboxes.$inferSelect
export type Message = typeof messages.$inferSelect

/** DKIM signing key of an app's mail domain. The newest active key signs. */
export const dkimKeys = pgTable(
  'dkim_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appId: uuid('app_id')
      .notNull()
      .references(() => apps.id, { onDelete: 'cascade' }),
    domain: text('domain').notNull(),
    selector: text('selector').notNull(),
    /** PKCS#8 PEM. */
    privateKey: text('private_key').notNull(),
    /** Base64 SubjectPublicKeyInfo, as published in the `p=` tag. */
    publicKey: text('public_key').notNull(),
    active: boolean('active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  // Per app: a second app may claim a custom domain (it cannot verify it while another app holds it).
  (t) => [unique('dkim_keys_app_domain_selector_unique').on(t.appId, t.domain, t.selector)],
)

/** A message accepted for outbound delivery. The signed raw bytes are in the blob store. */
export const outboundMessages = pgTable(
  'outbound_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appId: uuid('app_id')
      .notNull()
      .references(() => apps.id, { onDelete: 'cascade' }),
    /** Sending account, when the message comes from a mailbox of the app. */
    accountId: uuid('account_id').references(() => mailAccounts.id, { onDelete: 'set null' }),
    /** SMTP MAIL FROM (return path). */
    mailFrom: text('mail_from').notNull(),
    blobId: text('blob_id').notNull(),
    size: integer('size').notNull(),
    messageIdHeader: text('message_id_header'),
    /** Summary of the message as the send API received it (for status queries). */
    fromHeader: text('from_header'),
    subject: text('subject'),
    to: jsonb('to').$type<string[]>().notNull().default([]),
    cc: jsonb('cc').$type<string[]>().notNull().default([]),
    bcc: jsonb('bcc').$type<string[]>().notNull().default([]),
    replyTo: jsonb('reply_to').$type<string[]>().notNull().default([]),
    tags: jsonb('tags').$type<{ name: string; value: string }[]>().notNull().default([]),
    /** Delivery does not start before this time (scheduled send). */
    scheduledAt: timestamp('scheduled_at', { withTimezone: true }),
    canceledAt: timestamp('canceled_at', { withTimezone: true }),
    /** Delivery TTL: recipients not delivered by then are dropped (`email.expired`). */
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('outbound_messages_app_created_idx').on(t.appId, t.createdAt)],
)

export const recipientStatus = pgEnum('outbound_recipient_status', [
  'queued',
  'delivered',
  'bounced',
  'suppressed',
  'canceled',
  'expired',
])

/** Delivery state per recipient (one SMTP transaction per message and destination domain). */
export const outboundRecipients = pgTable(
  'outbound_recipients',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    messageId: uuid('message_id')
      .notNull()
      .references(() => outboundMessages.id, { onDelete: 'cascade' }),
    address: text('address').notNull(),
    domain: text('domain').notNull(),
    status: recipientStatus('status').notNull().default('queued'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    /** Worker lease: rows are skipped while this is in the future. */
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    lastResponse: text('last_response'),
    mxHost: text('mx_host'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('outbound_recipients_due_idx').on(t.nextAttemptAt).where(sql`${t.status} = 'queued'`),
    index('outbound_recipients_message_idx').on(t.messageId),
  ],
)

/** Addresses an app must not send to (hard bounces, complaints, manual). */
export const suppressions = pgTable(
  'suppressions',
  {
    appId: uuid('app_id')
      .notNull()
      .references(() => apps.id, { onDelete: 'cascade' }),
    address: text('address').notNull(),
    reason: text('reason').notNull(),
    detail: text('detail'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.appId, t.address] })],
)

/** Delivery events per recipient; the source for webhooks and status queries. */
export const emailEvents = pgTable(
  'email_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appId: uuid('app_id')
      .notNull()
      .references(() => apps.id, { onDelete: 'cascade' }),
    messageId: uuid('message_id')
      .notNull()
      .references(() => outboundMessages.id, { onDelete: 'cascade' }),
    recipient: text('recipient').notNull(),
    /**
     * queued | scheduled | delivered | deferred | bounced | suppressed | canceled | expired |
     * complained
     */
    type: text('type').notNull(),
    detail: text('detail'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('email_events_message_idx').on(t.messageId),
    index('email_events_app_created_idx').on(t.appId, t.createdAt),
  ],
)

/**
 * Idempotency keys for the send API: a retried request with the same key returns the first
 * response instead of sending twice. Keys are kept for 24 hours.
 */
export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    appId: uuid('app_id')
      .notNull()
      .references(() => apps.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    /** SHA-256 of method, path and body: the same key with another request is an error. */
    requestHash: text('request_hash').notNull(),
    /** Null while the first request is still running. */
    statusCode: integer('status_code'),
    response: jsonb('response'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.appId, t.key] })],
)

/** An app's webhook endpoint. Events are signed with `secret` (Standard Webhooks scheme). */
export const webhooks = pgTable(
  'webhooks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appId: uuid('app_id')
      .notNull()
      .references(() => apps.id, { onDelete: 'cascade' }),
    url: text('url').notNull(),
    /** Event types this endpoint receives, e.g. `email.delivered`. */
    events: jsonb('events').$type<string[]>().notNull(),
    /** `whsec_<base64>`; needed in clear text to sign, shown to the app once. */
    secret: text('secret').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('webhooks_app_idx').on(t.appId)],
)

export const webhookDeliveryStatus = pgEnum('webhook_delivery_status', [
  'pending',
  'succeeded',
  'failed',
])

/** One event for one endpoint, retried until it succeeds or runs out of attempts. */
export const webhookDeliveries = pgTable(
  'webhook_deliveries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    webhookId: uuid('webhook_id')
      .notNull()
      .references(() => webhooks.id, { onDelete: 'cascade' }),
    appId: uuid('app_id')
      .notNull()
      .references(() => apps.id, { onDelete: 'cascade' }),
    eventType: text('event_type').notNull(),
    payload: jsonb('payload').notNull(),
    status: webhookDeliveryStatus('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    lastStatusCode: integer('last_status_code'),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('webhook_deliveries_due_idx').on(t.nextAttemptAt).where(sql`${t.status} = 'pending'`),
    index('webhook_deliveries_webhook_idx').on(t.webhookId, t.createdAt),
  ],
)

export type Webhook = typeof webhooks.$inferSelect
export type WebhookDelivery = typeof webhookDeliveries.$inferSelect

export type DkimKey = typeof dkimKeys.$inferSelect
export type OutboundMessage = typeof outboundMessages.$inferSelect
export type OutboundRecipient = typeof outboundRecipients.$inferSelect

/**
 * JMAP change log (RFC 8620 section 5.2). Rows are written by database triggers on mailboxes,
 * messages and message_mailboxes, so every writer (MX, API, JMAP, Sent copies) is covered. The
 * state of a type is the highest `modseq` of its rows for the account.
 */
export const jmapChanges = pgTable(
  'jmap_changes',
  {
    modseq: bigint('modseq', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    accountId: uuid('account_id').notNull(),
    /** `Mailbox`, `Email` or `Thread`. */
    type: text('type').notNull(),
    objectId: uuid('object_id').notNull(),
    /** `created`, `updated` or `destroyed`. */
    change: text('change').notNull(),
    /** A mailbox change that only touched its message counts. */
    countsOnly: boolean('counts_only').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('jmap_changes_account_type_modseq').on(t.accountId, t.type, t.modseq)],
)

/** Blobs a JMAP client uploaded (RFC 8620 section 6.1); an account may only use its own. */
export const jmapUploads = pgTable(
  'jmap_uploads',
  {
    accountId: uuid('account_id')
      .notNull()
      .references(() => mailAccounts.id, { onDelete: 'cascade' }),
    blobId: text('blob_id').notNull(),
    type: text('type').notNull(),
    size: integer('size').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.accountId, t.blobId] })],
)

/** JMAP EmailSubmission (RFC 8621 section 7): links an outbound message to the Email it sent. */
export const jmapSubmissions = pgTable(
  'jmap_submissions',
  {
    /** Same id as the outbound message. */
    id: uuid('id')
      .primaryKey()
      .references(() => outboundMessages.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id')
      .notNull()
      .references(() => mailAccounts.id, { onDelete: 'cascade' }),
    identityId: text('identity_id').notNull(),
    /** The Email may be deleted later; the submission stays. */
    emailId: uuid('email_id').notNull(),
    threadId: uuid('thread_id').notNull(),
    envelope: jsonb('envelope')
      .$type<{
        mailFrom: { email: string; parameters?: Record<string, string | null> | null }
        rcptTo: { email: string }[]
      }>()
      .notNull(),
    sendAt: timestamp('send_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('jmap_submissions_account_idx').on(t.accountId, t.sendAt)],
)

/** Invite code: lets someone without an API key open one account in the app (`POST /v1/signup`). */
export const inviteCodes = pgTable(
  'invite_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appId: uuid('app_id')
      .notNull()
      .references(() => apps.id, { onDelete: 'cascade' }),
    /** SHA-256 of the normalized code. The code itself is shown once at creation. */
    codeHash: text('code_hash').notNull().unique(),
    /** First characters of the code, to recognise it in lists. */
    hint: text('hint').notNull(),
    note: text('note'),
    /** When set, the invite can only open this address. */
    localPart: text('local_part'),
    maxUses: integer('max_uses').notNull().default(1),
    uses: integer('uses').notNull().default(0),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('invite_codes_app_id_idx').on(t.appId)],
)

/** Which account each use of an invite created. */
export const inviteRedemptions = pgTable(
  'invite_redemptions',
  {
    inviteId: uuid('invite_id')
      .notNull()
      .references(() => inviteCodes.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id')
      .notNull()
      .references(() => mailAccounts.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.inviteId, t.accountId] })],
)

export type InviteCode = typeof inviteCodes.$inferSelect

/** Passwordless sign-in links that apps send to their own users (`/v1/magic-links`). */
export const magicLinks = pgTable(
  'magic_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appId: uuid('app_id')
      .notNull()
      .references(() => apps.id, { onDelete: 'cascade' }),
    /** The user's address (lowercase); it does not have to be one of our accounts. */
    email: text('email').notNull(),
    /** SHA-256 of the token. The token itself only travels in the email. */
    tokenHash: text('token_hash').notNull().unique(),
    redirectUrl: text('redirect_url').notNull(),
    /** Opaque data the app gets back on verification (e.g. its user id or a return path). */
    metadata: jsonb('metadata'),
    /** Outbound message that carried the link, for delivery status. */
    emailId: uuid('email_id').references(() => outboundMessages.id, { onDelete: 'set null' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('magic_links_app_email_idx').on(t.appId, t.email, t.createdAt)],
)

export type MagicLink = typeof magicLinks.$inferSelect

/**
 * Extra mail domains of an app (its own domains, e.g. `bira.pizza`). The primary domain
 * `<slug>.<MAIL_BASE_DOMAIN>` is not listed here. A domain only receives and sends mail once it is
 * verified, and only one app can hold a verified domain.
 */
export const appDomains = pgTable(
  'app_domains',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appId: uuid('app_id')
      .notNull()
      .references(() => apps.id, { onDelete: 'cascade' }),
    /** Lowercase, no trailing dot. */
    domain: text('domain').notNull(),
    /** Published as TXT `_biramail.<domain>` = `biramail-verify=<token>`. */
    verificationToken: text('verification_token').notNull(),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('app_domains_app_domain_unique').on(t.appId, t.domain),
    uniqueIndex('app_domains_verified_domain_unique')
      .on(t.domain)
      .where(sql`${t.verifiedAt} is not null`),
  ],
)

export type AppDomain = typeof appDomains.$inferSelect

/**
 * Operational log (F10): every info+ event of the service, for the admin log screen.
 * Not tenant-facing. Pruned after LOG_RETENTION_DAYS. No foreign keys: a log line must
 * outlive the app or account it mentions.
 */
export const logEvents = pgTable(
  'log_events',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    time: timestamp('time', { withTimezone: true }).notNull().defaultNow(),
    /** info | warn | error */
    level: text('level').notNull(),
    /** http | smtp_in | outbound | webhook | jmap | system */
    category: text('category').notNull(),
    message: text('message').notNull(),
    appId: uuid('app_id'),
    accountId: uuid('account_id'),
    fields: jsonb('fields').$type<Record<string, unknown>>().notNull().default({}),
  },
  (t) => [
    index('log_events_time_idx').on(t.time),
    index('log_events_app_time_idx').on(t.appId, t.time),
    index('log_events_category_time_idx').on(t.category, t.time),
  ],
)

export type LogEvent = typeof logEvents.$inferSelect

/**
 * A send address an app holds on the shared base domain (`<local_part>@<MAIL_BASE_DOMAIN>`,
 * e.g. `noreply@bira.pizza`). Apps with `base_domain_access` must hold an address (or have an
 * account there) to send from it, so two apps cannot use the same base domain address.
 */
export const baseAddresses = pgTable(
  'base_addresses',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appId: uuid('app_id')
      .notNull()
      .references(() => apps.id, { onDelete: 'cascade' }),
    localPart: text('local_part').notNull().unique(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('base_addresses_app_id_idx').on(t.appId)],
)

export type BaseAddress = typeof baseAddresses.$inferSelect

/**
 * Bearer tokens a guest makes in the console for MCP clients (`bmg_<id>_<secret>`). They act as
 * the guest, so they stop working when the pass is not usable. Only a hash is stored.
 */
export const passTokens = pgTable(
  'pass_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    passId: uuid('pass_id')
      .notNull()
      .references(() => passes.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    prefix: text('prefix').notNull().unique(),
    keyHash: text('key_hash').notNull(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('pass_tokens_pass_id_idx').on(t.passId)],
)

export type PassToken = typeof passTokens.$inferSelect

/**
 * OAuth clients of the MCP server (claude.ai, Claude Desktop, ...): registered with Dynamic
 * Client Registration (`id` = `bmc_...`) or known by their Client ID Metadata Document
 * (`id` = the document's https URL, metadata cached).
 */
export const oauthClients = pgTable('oauth_clients', {
  id: text('id').primaryKey(),
  /** `dcr` or `cimd`. */
  kind: text('kind').notNull(),
  name: text('name'),
  redirectUris: jsonb('redirect_uris').$type<string[]>().notNull(),
  fetchedAt: timestamp('fetched_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export type OAuthClient = typeof oauthClients.$inferSelect

/**
 * One OAuth authorization of an MCP client: who allowed it (admin or a guest's pass), which scope
 * (everything they manage, or one app), and its current code / access / refresh token hashes.
 * Refresh rotates both tokens; revoking the row ends the connection.
 */
export const oauthGrants = pgTable(
  'oauth_grants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    clientId: text('client_id')
      .notNull()
      .references(() => oauthClients.id, { onDelete: 'cascade' }),
    clientName: text('client_name'),
    redirectUri: text('redirect_uri').notNull(),
    /** `admin` or `guest`: whose rights the token carries. */
    role: text('role').notNull(),
    passId: uuid('pass_id').references(() => passes.id, { onDelete: 'cascade' }),
    /** Set = the token acts as this one app only. */
    appId: uuid('app_id').references(() => apps.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').unique(),
    codeChallenge: text('code_challenge'),
    codeExpiresAt: timestamp('code_expires_at', { withTimezone: true }),
    accessHash: text('access_hash').unique(),
    accessExpiresAt: timestamp('access_expires_at', { withTimezone: true }),
    refreshHash: text('refresh_hash').unique(),
    refreshExpiresAt: timestamp('refresh_expires_at', { withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('oauth_grants_pass_id_idx').on(t.passId)],
)

export type OAuthGrant = typeof oauthGrants.$inferSelect
