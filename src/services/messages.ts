import { randomUUID } from 'node:crypto'
import { and, asc, count, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import {
  DEFAULT_MAILBOXES,
  type Mailbox,
  type Message,
  mailboxes,
  messageMailboxes,
  messages,
} from '../db/schema.js'
import { ApiError, notFound } from '../lib/errors.js'
import type { BlobStore } from '../store/blobs.js'
import { type ParsedMessage, parseMessage } from '../store/parse.js'
import { QuotaService } from './quota.js'

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]

export interface DeliverOptions {
  /** Mailbox ids to file the message in. Defaults to the inbox. */
  mailboxIds?: string[]
  keywords?: string[]
  receivedAt?: Date
  /**
   * Refuse with QuotaExceededError when the message does not fit the account's quota (or its
   * app's total). Inbound mail is checked earlier (RCPT) and system notices are never refused.
   */
  enforceQuota?: boolean
}

export interface MessageCursor {
  receivedAt: Date
  id: string
}

export function encodeCursor(m: Pick<Message, 'receivedAt' | 'id'>): string {
  return Buffer.from(`${m.receivedAt.toISOString()}|${m.id}`).toString('base64url')
}

export function decodeCursor(cursor: string): MessageCursor {
  const [at, id] = Buffer.from(cursor, 'base64url').toString().split('|')
  const receivedAt = new Date(at ?? '')
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  if (!id || !uuid.test(id) || Number.isNaN(receivedAt.getTime())) {
    throw new ApiError(400, 'validation_error', 'Invalid cursor')
  }
  return { receivedAt, id }
}

/**
 * Mail storage for accounts: mailboxes, messages and their raw bytes. Callers pass an account id
 * they have already authorized (see AccountService.get); every query is scoped to it.
 */
export class MessageStore {
  constructor(
    private readonly db: Db,
    private readonly blobs: BlobStore,
  ) {}

  /** Creates the standard mailboxes (Inbox, Sent, ...) for a new account. */
  async createDefaultMailboxes(accountId: string, tx: Tx | Db = this.db): Promise<void> {
    await tx
      .insert(mailboxes)
      .values(
        DEFAULT_MAILBOXES.map((m, i) => ({ accountId, name: m.name, role: m.role, sortOrder: i })),
      )
  }

  /** Mailboxes with total and unread message counts. */
  async listMailboxes(accountId: string) {
    const rows = await this.db
      .select({
        mailbox: mailboxes,
        total: count(messageMailboxes.messageId),
        unread: sql<number>`count(*) filter (where ${messageMailboxes.messageId} is not null and not ('$seen' = any(${messages.keywords})))`,
      })
      .from(mailboxes)
      .leftJoin(messageMailboxes, eq(messageMailboxes.mailboxId, mailboxes.id))
      .leftJoin(messages, eq(messages.id, messageMailboxes.messageId))
      .where(eq(mailboxes.accountId, accountId))
      .groupBy(mailboxes.id)
      .orderBy(asc(mailboxes.sortOrder), asc(mailboxes.name))
    return rows.map((r) => ({ ...r.mailbox, total: Number(r.total), unread: Number(r.unread) }))
  }

  /** Resolves a mailbox id or role (`inbox`, `sent`, ...) of the account. */
  /** A top-level user mailbox by name, case-insensitive (plus-address tag folders). */
  async findMailboxByName(accountId: string, name: string): Promise<Mailbox | null> {
    const [row] = await this.db
      .select()
      .from(mailboxes)
      .where(
        and(
          eq(mailboxes.accountId, accountId),
          isNull(mailboxes.parentId),
          sql`lower(${mailboxes.name}) = ${name.toLowerCase()}`,
        ),
      )
      .limit(1)
    return row ?? null
  }

  /**
   * A mailbox by JMAP id or by path of names ("Projeler/2026", case-insensitive), as filter
   * rules name them; null when there is none.
   */
  async findMailboxByPath(accountId: string, ref: string): Promise<Mailbox | null> {
    const rows = await this.db.select().from(mailboxes).where(eq(mailboxes.accountId, accountId))
    if (/^[0-9a-f-]{36}$/i.test(ref)) return rows.find((m) => m.id === ref.toLowerCase()) ?? null
    let parent: string | null = null
    let found: Mailbox | null = null
    for (const part of ref.split('/').filter(Boolean)) {
      found =
        rows.find(
          (m) => m.parentId === parent && m.name.toLowerCase() === part.trim().toLowerCase(),
        ) ?? null
      if (!found) return null
      parent = found.id
    }
    return found
  }

  async resolveMailbox(accountId: string, idOrRole: string): Promise<Mailbox> {
    const isUuid = /^[0-9a-f-]{36}$/i.test(idOrRole)
    const [row] = await this.db
      .select()
      .from(mailboxes)
      .where(
        and(
          eq(mailboxes.accountId, accountId),
          isUuid ? eq(mailboxes.id, idOrRole) : eq(mailboxes.role, idOrRole),
        ),
      )
    if (!row) throw notFound('Mailbox')
    return row
  }

  /**
   * Stores a raw RFC 5322 message for the account: writes the blob, parses the headers, assigns a
   * thread and files it in the given mailboxes.
   */
  async deliver(accountId: string, raw: Buffer, opts: DeliverOptions = {}): Promise<Message> {
    if (opts.enforceQuota) await new QuotaService(this.db).assertRoom(accountId, raw.length)
    const parsed = await parseMessage(raw)
    const mailboxIds = opts.mailboxIds?.length
      ? await this.checkMailboxes(accountId, opts.mailboxIds)
      : [(await this.resolveMailbox(accountId, 'inbox')).id]
    const blobId = await this.blobs.put(raw)

    return this.db.transaction(async (tx) => {
      const threadId = await this.findThread(tx, accountId, parsed)
      const [message] = await tx
        .insert(messages)
        .values({
          accountId,
          threadId,
          blobId,
          size: raw.length,
          receivedAt: opts.receivedAt ?? new Date(),
          sentAt: parsed.sentAt,
          messageIdHeader: parsed.messageIdHeader,
          inReplyTo: parsed.inReplyTo,
          references: parsed.references,
          subject: parsed.subject,
          from: parsed.from,
          to: parsed.to,
          cc: parsed.cc,
          bcc: parsed.bcc,
          replyTo: parsed.replyTo,
          preview: parsed.preview,
          hasAttachment: parsed.hasAttachment,
          keywords: normalizeKeywords(opts.keywords ?? []),
        })
        .returning()
      if (!message) throw new Error('insert returned no row')
      await tx
        .insert(messageMailboxes)
        .values(mailboxIds.map((mailboxId) => ({ messageId: message.id, mailboxId })))
      return message
    })
  }

  /** Newest first, keyset-paginated; optionally only one mailbox. */
  async list(
    accountId: string,
    opts: { mailboxId?: string; limit: number; cursor?: MessageCursor },
  ): Promise<Message[]> {
    const conds = [eq(messages.accountId, accountId)]
    if (opts.cursor) {
      conds.push(
        sql`(${messages.receivedAt}, ${messages.id}) < (${opts.cursor.receivedAt.toISOString()}::timestamptz, ${opts.cursor.id}::uuid)`,
      )
    }
    if (opts.mailboxId) {
      conds.push(
        sql`exists (select 1 from ${messageMailboxes} where ${messageMailboxes.messageId} = ${messages.id} and ${messageMailboxes.mailboxId} = ${opts.mailboxId})`,
      )
    }
    return this.db
      .select()
      .from(messages)
      .where(and(...conds))
      .orderBy(desc(messages.receivedAt), desc(messages.id))
      .limit(opts.limit)
  }

  async get(accountId: string, id: string): Promise<Message> {
    const [row] = await this.db
      .select()
      .from(messages)
      .where(and(eq(messages.accountId, accountId), eq(messages.id, id)))
    if (!row) throw notFound('Message')
    return row
  }

  async mailboxIdsOf(messageIds: string[]): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>()
    if (messageIds.length === 0) return out
    const rows = await this.db
      .select()
      .from(messageMailboxes)
      .where(inArray(messageMailboxes.messageId, messageIds))
    for (const r of rows) out.set(r.messageId, [...(out.get(r.messageId) ?? []), r.mailboxId])
    return out
  }

  /** The raw RFC 5322 bytes of a message. */
  async raw(message: Message): Promise<Buffer> {
    const data = await this.blobs.get(message.blobId)
    if (!data) throw new Error(`blob ${message.blobId} missing for message ${message.id}`)
    return data
  }

  /** Full parsed content (bodies and attachment list), read from the stored raw message. */
  async content(message: Message): Promise<ParsedMessage> {
    return parseMessage(await this.raw(message))
  }

  async update(
    accountId: string,
    id: string,
    patch: { keywords?: string[]; mailboxIds?: string[] },
  ): Promise<Message> {
    const message = await this.get(accountId, id)
    const mailboxIds = patch.mailboxIds && (await this.checkMailboxes(accountId, patch.mailboxIds))
    return this.db.transaction(async (tx) => {
      let row = message
      if (patch.keywords) {
        const [updated] = await tx
          .update(messages)
          .set({ keywords: normalizeKeywords(patch.keywords) })
          .where(eq(messages.id, id))
          .returning()
        row = updated ?? row
      }
      if (mailboxIds) {
        await tx.delete(messageMailboxes).where(eq(messageMailboxes.messageId, id))
        await tx
          .insert(messageMailboxes)
          .values(mailboxIds.map((mailboxId) => ({ messageId: id, mailboxId })))
      }
      return row
    })
  }

  /** Permanently deletes the message. (The blob is shared by content and collected separately.) */
  async delete(accountId: string, id: string): Promise<void> {
    const deleted = await this.db
      .delete(messages)
      .where(and(eq(messages.accountId, accountId), eq(messages.id, id)))
      .returning({ id: messages.id })
    if (deleted.length === 0) throw notFound('Message')
  }

  private async checkMailboxes(accountId: string, ids: string[]): Promise<string[]> {
    const unique = [...new Set(ids)]
    const rows = await this.db
      .select({ id: mailboxes.id })
      .from(mailboxes)
      .where(and(eq(mailboxes.accountId, accountId), inArray(mailboxes.id, unique)))
    if (rows.length !== unique.length) throw notFound('Mailbox')
    return unique
  }

  /** Thread of the first known message this one replies to or references; otherwise a new one. */
  private async findThread(tx: Tx, accountId: string, parsed: ParsedMessage): Promise<string> {
    const related = [...parsed.inReplyTo, ...parsed.references]
    if (related.length > 0) {
      const [row] = await tx
        .select({ threadId: messages.threadId })
        .from(messages)
        .where(and(eq(messages.accountId, accountId), inArray(messages.messageIdHeader, related)))
        .limit(1)
      if (row) return row.threadId
    }
    return randomUUID()
  }
}

/** JMAP keywords are case-insensitive; store them lowercase and unique. */
export function normalizeKeywords(keywords: string[]): string[] {
  return [...new Set(keywords.map((k) => k.toLowerCase()))].sort()
}
