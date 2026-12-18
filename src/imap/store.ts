import { randomUUID } from 'node:crypto'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import {
  imapExpunged,
  type Mailbox,
  type Message,
  mailboxes,
  messageMailboxes,
  messages,
} from '../db/schema.js'
import { type MessageStore, normalizeKeywords } from '../services/messages.js'
import { QuotaService } from '../services/quota.js'

export const DELIMITER = '/'

/** IMAP system flags and their JMAP keywords. Other keywords are used as they are. */
const SYSTEM_FLAGS: Record<string, string> = {
  '\\seen': '$seen',
  '\\answered': '$answered',
  '\\flagged': '$flagged',
  '\\draft': '$draft',
  '\\deleted': '$deleted',
}
const FLAG_OF: Record<string, string> = {
  $seen: '\\Seen',
  $answered: '\\Answered',
  $flagged: '\\Flagged',
  $draft: '\\Draft',
  $deleted: '\\Deleted',
}
export const PERMANENT_FLAGS = ['\\Seen', '\\Answered', '\\Flagged', '\\Draft', '\\Deleted', '\\*']

/** `\Seen` → `$seen`; null for flags a client may not set (\Recent, other \ flags). */
export function keywordOf(flag: string): string | null {
  const f = flag.toLowerCase()
  if (f.startsWith('\\')) return SYSTEM_FLAGS[f] ?? null
  // Keyword atoms: no specials (RFC 3501 atom-specials and `]`).
  if (f.length === 0 || f.length > 100) return null
  for (const ch of f) {
    const c = ch.charCodeAt(0)
    if (c <= 0x20 || c === 0x7f || '(){%*"\\]'.includes(ch)) return null
  }
  return f
}

export const flagOf = (keyword: string) => FLAG_OF[keyword] ?? keyword

const SPECIAL_USE: Record<string, string> = {
  sent: '\\Sent',
  drafts: '\\Drafts',
  junk: '\\Junk',
  trash: '\\Trash',
  archive: '\\Archive',
}

export interface ImapMailbox {
  id: string
  /** Full path with `/`, `INBOX` for the inbox. */
  path: string
  role: string | null
  specialUse: string | null
  hasChildren: boolean
  uidValidity: number
  uidNext: number
}

/** A message as a selected mailbox sees it. */
export interface MailboxEntry {
  uid: number
  messageId: string
  keywords: string[]
  /** CONDSTORE mod-sequence (RFC 7162). */
  modseq: number
}

export class ImapError extends Error {
  constructor(
    message: string,
    /** Response code, e.g. NONEXISTENT, ALREADYEXISTS, CANNOT. */
    readonly code?: string,
  ) {
    super(message)
  }
}

/**
 * IMAP view of an account's mail: mailbox paths, UIDs, flags. Everything is scoped to the
 * account given to each call; the session passes only the logged-in account.
 */
export class ImapStore {
  constructor(
    private readonly db: Db,
    readonly messages: MessageStore,
  ) {}

  async listMailboxes(accountId: string): Promise<ImapMailbox[]> {
    const rows = await this.db
      .select()
      .from(mailboxes)
      .where(eq(mailboxes.accountId, accountId))
      .orderBy(asc(mailboxes.sortOrder), asc(mailboxes.name))
    const byId = new Map(rows.map((r) => [r.id, r]))
    const pathOf = (m: Mailbox, depth = 0): string => {
      if (m.role === 'inbox' && !m.parentId) return 'INBOX'
      const parent = m.parentId ? byId.get(m.parentId) : undefined
      const name = m.name.replaceAll(DELIMITER, '_')
      return parent && depth < 20 ? `${pathOf(parent, depth + 1)}${DELIMITER}${name}` : name
    }
    const parents = new Set(rows.map((r) => r.parentId).filter(Boolean))
    return rows.map((m) => ({
      id: m.id,
      path: pathOf(m),
      role: m.role,
      specialUse: m.role ? (SPECIAL_USE[m.role] ?? null) : null,
      hasChildren: parents.has(m.id),
      uidValidity: m.uidValidity,
      uidNext: m.uidNext,
    }))
  }

  async findMailbox(accountId: string, path: string): Promise<ImapMailbox | null> {
    const want = normalizePath(path)
    const all = await this.listMailboxes(accountId)
    return all.find((m) => normalizePath(m.path) === want) ?? null
  }

  /** Creates a mailbox; `role` is a special use (CREATE-SPECIAL-USE) for the last level. */
  async createMailbox(accountId: string, path: string, role?: string): Promise<void> {
    const parts = splitPath(path)
    if (parts.length === 0) throw new ImapError('Bad mailbox name', 'CANNOT')
    if (normalizePath(path) === 'INBOX') throw new ImapError('INBOX exists', 'ALREADYEXISTS')
    if (await this.findMailbox(accountId, path)) {
      throw new ImapError('Mailbox exists', 'ALREADYEXISTS')
    }
    if (role) {
      const [taken] = await this.db
        .select({ id: mailboxes.id })
        .from(mailboxes)
        .where(and(eq(mailboxes.accountId, accountId), eq(mailboxes.role, role)))
      if (taken) throw new ImapError('Another mailbox has this special use', 'USEATTR')
    }
    // Missing parents are created too (RFC 3501 6.3.3).
    let parentId: string | null = null
    for (let i = 0; i < parts.length; i++) {
      const sub = parts.slice(0, i + 1).join(DELIMITER)
      const found = await this.findMailbox(accountId, sub)
      if (found) {
        parentId = found.id
        continue
      }
      const [row]: Mailbox[] = await this.db
        .insert(mailboxes)
        .values({
          accountId,
          name: parts[i] as string,
          parentId,
          sortOrder: 100,
          role: i === parts.length - 1 ? (role ?? null) : null,
        })
        .returning()
      parentId = row?.id ?? null
    }
  }

  async deleteMailbox(accountId: string, path: string): Promise<void> {
    const box = await this.findMailbox(accountId, path)
    if (!box) throw new ImapError('No such mailbox', 'NONEXISTENT')
    if (box.role) throw new ImapError('Special mailboxes cannot be deleted', 'CANNOT')
    if (box.hasChildren) throw new ImapError('Mailbox has children', 'HASCHILDREN')
    await this.db.transaction(async (tx) => {
      // Messages only in this mailbox go with it; others just leave it.
      await tx.execute(sql`
        delete from ${messages} m where m.account_id = ${accountId} and m.id in (
          select message_id from ${messageMailboxes} where mailbox_id = ${box.id}
        ) and not exists (
          select 1 from ${messageMailboxes} o where o.message_id = m.id and o.mailbox_id <> ${box.id}
        )`)
      await tx
        .delete(mailboxes)
        .where(and(eq(mailboxes.accountId, accountId), eq(mailboxes.id, box.id)))
    })
  }

  async renameMailbox(accountId: string, from: string, to: string): Promise<void> {
    const box = await this.findMailbox(accountId, from)
    if (!box) throw new ImapError('No such mailbox', 'NONEXISTENT')
    if (box.role === 'inbox') {
      // Renaming INBOX moves its messages (RFC 3501 6.3.5); not supported.
      throw new ImapError('Renaming INBOX is not supported', 'CANNOT')
    }
    if (await this.findMailbox(accountId, to)) throw new ImapError('Target exists', 'ALREADYEXISTS')
    const parts = splitPath(to)
    const name = parts.pop()
    if (!name) throw new ImapError('Bad mailbox name', 'CANNOT')
    let parentId: string | null = null
    if (parts.length) {
      const parentPath = parts.join(DELIMITER)
      if (!(await this.findMailbox(accountId, parentPath))) {
        await this.createMailbox(accountId, parentPath)
      }
      const parent = await this.findMailbox(accountId, parentPath)
      if (!parent) throw new ImapError('Bad parent', 'CANNOT')
      // A mailbox cannot move under itself.
      if (
        normalizePath(parent.path).startsWith(normalizePath(box.path) + DELIMITER) ||
        parent.id === box.id
      ) {
        throw new ImapError('Cannot move a mailbox under itself', 'CANNOT')
      }
      parentId = parent.id
    }
    await this.db
      .update(mailboxes)
      .set({ name, parentId })
      .where(and(eq(mailboxes.accountId, accountId), eq(mailboxes.id, box.id)))
  }

  /** UIDs and flags of a mailbox, ascending. */
  async entries(mailboxId: string): Promise<MailboxEntry[]> {
    const rows = await this.db
      .select({
        uid: messageMailboxes.uid,
        messageId: messageMailboxes.messageId,
        keywords: messages.keywords,
        modseq: messageMailboxes.modseq,
      })
      .from(messageMailboxes)
      .innerJoin(messages, eq(messages.id, messageMailboxes.messageId))
      .where(eq(messageMailboxes.mailboxId, mailboxId))
      .orderBy(asc(messageMailboxes.uid))
    return rows
  }

  /** HIGHESTMODSEQ: the last change (message added, flags changed or removed) in the mailbox. */
  async highestModseq(mailboxId: string): Promise<number> {
    const [row] = await this.db.execute<{ m: string }>(sql`
      select greatest(
        (select max(modseq) from ${messageMailboxes} where mailbox_id = ${mailboxId}),
        (select max(modseq) from ${imapExpunged} where mailbox_id = ${mailboxId}),
        1)::text as m`)
    return Number(row?.m ?? 1)
  }

  /** UIDs removed from the mailbox after `modseq` (QRESYNC), ascending. */
  async vanishedSince(mailboxId: string, modseq: number): Promise<number[]> {
    const rows = await this.db
      .select({ uid: imapExpunged.uid })
      .from(imapExpunged)
      .where(and(eq(imapExpunged.mailboxId, mailboxId), sql`${imapExpunged.modseq} > ${modseq}`))
      .orderBy(asc(imapExpunged.uid))
    return rows.map((r) => r.uid)
  }

  /** Current mod-sequences of some messages in a mailbox. */
  async modseqs(mailboxId: string, ids: string[]): Promise<Map<string, number>> {
    if (ids.length === 0) return new Map()
    const rows = await this.db
      .select({ id: messageMailboxes.messageId, modseq: messageMailboxes.modseq })
      .from(messageMailboxes)
      .where(
        and(eq(messageMailboxes.mailboxId, mailboxId), inArray(messageMailboxes.messageId, ids)),
      )
    return new Map(rows.map((r) => [r.id, r.modseq]))
  }

  async uidNext(mailboxId: string): Promise<number> {
    const [row] = await this.db
      .select({ uidNext: mailboxes.uidNext })
      .from(mailboxes)
      .where(eq(mailboxes.id, mailboxId))
    return row?.uidNext ?? 1
  }

  /** Counts for STATUS. */
  async status(mailboxId: string) {
    const [row] = await this.db
      .select({
        messages: sql<number>`count(*)::int`,
        unseen: sql<number>`(count(*) filter (where not ('$seen' = any(${messages.keywords}))))::int`,
        size: sql<string>`coalesce(sum(${messages.size}), 0)::text`,
        deleted: sql<number>`(count(*) filter (where '$deleted' = any(${messages.keywords})))::int`,
        deletedSize: sql<string>`coalesce(sum(${messages.size}) filter (where '$deleted' = any(${messages.keywords})), 0)::text`,
      })
      .from(messageMailboxes)
      .innerJoin(messages, eq(messages.id, messageMailboxes.messageId))
      .where(eq(messageMailboxes.mailboxId, mailboxId))
    return {
      messages: row?.messages ?? 0,
      unseen: row?.unseen ?? 0,
      size: Number(row?.size ?? 0),
      deleted: row?.deleted ?? 0,
      deletedSize: Number(row?.deletedSize ?? 0),
    }
  }

  /** Storage used by the account and its effective limit (RFC 9208 QUOTA). */
  async quota(accountId: string): Promise<{ usedBytes: number; limitBytes: number }> {
    const u = await new QuotaService(this.db).usage(accountId)
    return { usedBytes: u.usedBytes, limitBytes: u.limitBytes }
  }

  async loadMessages(accountId: string, ids: string[]): Promise<Map<string, Message>> {
    if (ids.length === 0) return new Map()
    const rows = await this.db
      .select()
      .from(messages)
      .where(and(eq(messages.accountId, accountId), inArray(messages.id, ids)))
    return new Map(rows.map((r) => [r.id, r]))
  }

  /** Changes keywords; returns the new keywords per message. */
  async storeFlags(
    accountId: string,
    ids: string[],
    mode: 'set' | 'add' | 'remove',
    keywords: string[],
  ): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>()
    if (ids.length === 0) return out
    const kw = normalizeKeywords(keywords)
    const expr =
      mode === 'set'
        ? sql`${sql.param(kw)}::text[]`
        : mode === 'add'
          ? sql`array(select distinct unnest(${messages.keywords} || ${sql.param(kw)}::text[]) order by 1)`
          : sql`array(select k from unnest(${messages.keywords}) k where not (k = any(${sql.param(kw)}::text[])) order by 1)`
    const rows = await this.db
      .update(messages)
      .set({ keywords: expr })
      .where(and(eq(messages.accountId, accountId), inArray(messages.id, ids)))
      .returning({ id: messages.id, keywords: messages.keywords })
    for (const r of rows) out.set(r.id, r.keywords)
    return out
  }

  /**
   * COPY: files the messages in the target as well (they share flags, like JMAP mailboxIds).
   * A message already in the target is duplicated so the target gets a new UID for it.
   * Returns the new UIDs in the order of `ids`.
   */
  async copy(accountId: string, ids: string[], target: string): Promise<number[]> {
    return this.db.transaction(async (tx) => {
      const uids: number[] = []
      for (const id of ids) {
        const [existing] = await tx
          .select({ uid: messageMailboxes.uid })
          .from(messageMailboxes)
          .where(and(eq(messageMailboxes.messageId, id), eq(messageMailboxes.mailboxId, target)))
        let messageId = id
        if (existing) {
          const [src] = await tx
            .select()
            .from(messages)
            .where(and(eq(messages.accountId, accountId), eq(messages.id, id)))
          if (!src) continue
          const { id: _old, ...rest } = src
          const [dup] = await tx
            .insert(messages)
            .values({ ...rest, id: randomUUID() })
            .returning({ id: messages.id })
          if (!dup) continue
          messageId = dup.id
        }
        const [row] = await tx
          .insert(messageMailboxes)
          .values({ messageId, mailboxId: target })
          .returning({ uid: messageMailboxes.uid })
        if (row) uids.push(row.uid)
      }
      return uids
    })
  }

  /** MOVE: out of `from` into `target`; returns the new UIDs in the order of `ids`. */
  async move(ids: string[], from: string, target: string): Promise<number[]> {
    return this.db.transaction(async (tx) => {
      const uids: number[] = []
      for (const id of ids) {
        await tx
          .delete(messageMailboxes)
          .where(and(eq(messageMailboxes.messageId, id), eq(messageMailboxes.mailboxId, from)))
        const [already] = await tx
          .select({ uid: messageMailboxes.uid })
          .from(messageMailboxes)
          .where(and(eq(messageMailboxes.messageId, id), eq(messageMailboxes.mailboxId, target)))
        if (already) {
          uids.push(already.uid)
          continue
        }
        const [row] = await tx
          .insert(messageMailboxes)
          .values({ messageId: id, mailboxId: target })
          .returning({ uid: messageMailboxes.uid })
        if (row) uids.push(row.uid)
      }
      return uids
    })
  }

  /**
   * Removes \Deleted messages (optionally only these message ids) from the mailbox. A message
   * left in no mailbox is deleted. Returns the removed UIDs.
   */
  async expunge(accountId: string, mailboxId: string, onlyIds?: string[]): Promise<number[]> {
    return this.db.transaction(async (tx) => {
      const conds = [
        eq(messageMailboxes.mailboxId, mailboxId),
        sql`'$deleted' = any(${messages.keywords})`,
        eq(messages.accountId, accountId),
      ]
      if (onlyIds) {
        if (onlyIds.length === 0) return []
        conds.push(inArray(messageMailboxes.messageId, onlyIds))
      }
      const doomed = await tx
        .select({ uid: messageMailboxes.uid, messageId: messageMailboxes.messageId })
        .from(messageMailboxes)
        .innerJoin(messages, eq(messages.id, messageMailboxes.messageId))
        .where(and(...conds))
      if (doomed.length === 0) return []
      const ids = doomed.map((d) => d.messageId)
      await tx
        .delete(messageMailboxes)
        .where(
          and(eq(messageMailboxes.mailboxId, mailboxId), inArray(messageMailboxes.messageId, ids)),
        )
      await tx.execute(sql`
        delete from ${messages} m where m.account_id = ${accountId}
          and m.id in (${sql.join(
            ids.map((i) => sql`${i}::uuid`),
            sql`, `,
          )})
          and not exists (select 1 from ${messageMailboxes} o where o.message_id = m.id)`)
      return doomed.map((d) => d.uid).sort((a, b) => a - b)
    })
  }

  /** APPEND: stores the message in the mailbox; returns its UID. */
  async append(
    accountId: string,
    mailboxId: string,
    raw: Buffer,
    keywords: string[],
    receivedAt: Date | undefined,
  ): Promise<number> {
    const message = await this.messages.deliver(accountId, raw, {
      mailboxIds: [mailboxId],
      keywords,
      receivedAt,
      enforceQuota: true,
    })
    const [row] = await this.db
      .select({ uid: messageMailboxes.uid })
      .from(messageMailboxes)
      .where(
        and(eq(messageMailboxes.messageId, message.id), eq(messageMailboxes.mailboxId, mailboxId)),
      )
    return row?.uid ?? 0
  }
}

/** INBOX is case-insensitive; other names are compared as they are. */
export function normalizePath(path: string): string {
  const parts = splitPath(path)
  if (parts[0]?.toUpperCase() === 'INBOX') parts[0] = 'INBOX'
  return parts.join(DELIMITER)
}

export function splitPath(path: string): string[] {
  return path.split(DELIMITER).filter((p) => p.length > 0)
}
