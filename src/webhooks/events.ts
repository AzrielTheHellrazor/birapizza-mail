import { and, eq, inArray } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import {
  emailEvents,
  mailAccounts,
  messages,
  outboundMessages,
  webhookDeliveries,
  webhooks,
} from '../db/schema.js'

/** A database handle or an open transaction. */
export type Executor = Db | Parameters<Parameters<Db['transaction']>[0]>[0]

export const WEBHOOK_EVENTS = [
  'email.sent',
  'email.scheduled',
  'email.delivered',
  'email.delivery_delayed',
  'email.bounced',
  'email.suppressed',
  'email.canceled',
  'email.expired',
  'email.complained',
  'email.opened',
  'email.clicked',
  'email.received',
  'account.quota_warning',
] as const
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number]

/** email_events.type → webhook event type. */
const EVENT_FOR: Record<string, WebhookEvent> = {
  queued: 'email.sent',
  scheduled: 'email.scheduled',
  delivered: 'email.delivered',
  deferred: 'email.delivery_delayed',
  bounced: 'email.bounced',
  suppressed: 'email.suppressed',
  canceled: 'email.canceled',
  expired: 'email.expired',
  complained: 'email.complained',
  opened: 'email.opened',
  clicked: 'email.clicked',
}

export interface EmailEventInput {
  appId: string
  messageId: string
  recipient: string
  type: string
  detail?: string | null
  /** Extra webhook payload fields, not stored (e.g. `machine` for opens and clicks). */
  data?: Record<string, unknown>
}

/** Enqueues a delivery of `payload` to every enabled endpoint of the app subscribed to `type`. */
async function fanOut(db: Executor, appId: string, type: WebhookEvent, payloads: object[]) {
  if (payloads.length === 0) return
  const targets = (
    await db
      .select({ id: webhooks.id, events: webhooks.events })
      .from(webhooks)
      .where(and(eq(webhooks.appId, appId), eq(webhooks.enabled, true)))
  ).filter((w) => w.events.includes(type))
  if (targets.length === 0) return
  const createdAt = new Date().toISOString()
  await db.insert(webhookDeliveries).values(
    targets.flatMap((w) =>
      payloads.map((data) => ({
        webhookId: w.id,
        appId,
        eventType: type,
        payload: { type, created_at: createdAt, data },
      })),
    ),
  )
}

/**
 * Records delivery events of sent mail and queues the matching webhooks. Call it inside the
 * transaction that changes the recipient state, so an event and its webhooks commit together.
 */
export async function recordEmailEvents(db: Executor, events: EmailEventInput[]): Promise<void> {
  if (events.length === 0) return
  await db.insert(emailEvents).values(events.map(({ data: _data, ...e }) => e))

  const ids = [...new Set(events.map((e) => e.messageId))]
  const summaries = new Map(
    (await db.select().from(outboundMessages).where(inArray(outboundMessages.id, ids))).map((m) => [
      m.id,
      m,
    ]),
  )
  const groups = new Map<string, { appId: string; type: WebhookEvent; payloads: object[] }>()
  for (const e of events) {
    const type = EVENT_FOR[e.type]
    const m = summaries.get(e.messageId)
    if (!type || !m) continue
    const key = `${e.appId}|${type}`
    const group = groups.get(key) ?? { appId: e.appId, type, payloads: [] }
    group.payloads.push({
      email_id: m.id,
      from: m.fromHeader ?? m.mailFrom,
      to: m.to.length ? m.to : [e.recipient],
      subject: m.subject,
      tags: m.tags,
      created_at: m.createdAt.toISOString(),
      recipient: e.recipient,
      ...(e.detail ? { detail: e.detail } : {}),
      ...e.data,
      ...(type === 'email.scheduled' ? { scheduled_at: m.scheduledAt?.toISOString() } : {}),
    })
    groups.set(key, group)
  }
  for (const g of groups.values()) await fanOut(db, g.appId, g.type, g.payloads)
}

/** Queues `email.received` for a message the inbound MX stored in an account. */
export async function recordReceived(db: Executor, accountId: string, messageId: string) {
  const [row] = await db
    .select({ account: mailAccounts, message: messages })
    .from(messages)
    .innerJoin(mailAccounts, eq(mailAccounts.id, messages.accountId))
    .where(and(eq(messages.id, messageId), eq(messages.accountId, accountId)))
  if (!row) return
  const { account, message } = row
  await fanOut(db, account.appId, 'email.received', [
    {
      account_id: account.id,
      message_id: message.id,
      to: account.address,
      from: message.from,
      subject: message.subject,
      message_id_header: message.messageIdHeader,
      received_at: message.receivedAt.toISOString(),
      size: message.size,
    },
  ])
}

/** Queues an account-level webhook event such as `account.quota_warning`. */
export async function recordAccountEvent(
  db: Executor,
  appId: string,
  type: Extract<WebhookEvent, `account.${string}`>,
  data: object,
) {
  await fanOut(db, appId, type, [data])
}
