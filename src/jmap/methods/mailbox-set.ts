import { and, count, eq, sql } from 'drizzle-orm'
import { type Mailbox, mailboxes, messageMailboxes, messages } from '../../db/schema.js'
import { bool } from '../args.js'
import { invalidProps, resolveId, runSet, SetError } from '../set.js'
import { type JmapContext, MAIL, type MethodDef } from '../types.js'
import { RIGHTS, uuidsOnly } from './mailbox.js'

const ROLES = new Set([
  'inbox',
  'drafts',
  'sent',
  'junk',
  'trash',
  'archive',
  'important',
  'flagged',
  'all',
  'scheduled',
  'snoozed',
  'memos',
])
const SETTABLE = new Set(['name', 'parentId', 'role', 'sortOrder', 'isSubscribed'])
const MAX_DEPTH = 10

async function findMailbox(ctx: JmapContext, id: string): Promise<Mailbox | null> {
  if (uuidsOnly([id]).length === 0) return null
  const [row] = await ctx.db
    .select()
    .from(mailboxes)
    .where(and(eq(mailboxes.accountId, ctx.account.id), eq(mailboxes.id, id)))
  return row ?? null
}

function checkProps(obj: Record<string, unknown>) {
  const bad = Object.keys(obj).filter((k) => !SETTABLE.has(k))
  if (bad.length) throw invalidProps(bad, 'Not settable')
}

function validName(v: unknown): string {
  if (typeof v !== 'string') throw invalidProps(['name'])
  const name = v.normalize('NFC').trim()
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what we reject
  if (!name || name.length > 255 || /[\u0000-\u001f\u007f]/.test(name)) throw invalidProps(['name'])
  return name
}

async function validParent(
  ctx: JmapContext,
  raw: unknown,
  self: string | null,
): Promise<string | null> {
  if (raw === null) return null
  if (typeof raw !== 'string') throw invalidProps(['parentId'])
  const id = resolveId(ctx, raw)
  const parent = id ? await findMailbox(ctx, id) : null
  if (!parent) throw invalidProps(['parentId'], 'Parent not found')
  // Walk up: no cycles, bounded depth.
  let depth = 1
  for (
    let p: Mailbox | null = parent;
    p;
    p = p.parentId ? await findMailbox(ctx, p.parentId) : null
  ) {
    if (p.id === self) throw invalidProps(['parentId'], 'A mailbox cannot be its own ancestor')
    if (++depth > MAX_DEPTH) throw invalidProps(['parentId'], 'Too deep')
  }
  return parent.id
}

async function validRole(
  ctx: JmapContext,
  v: unknown,
  self: string | null,
): Promise<string | null> {
  if (v === null) return null
  if (typeof v !== 'string' || !ROLES.has(v)) throw invalidProps(['role'])
  const [taken] = await ctx.db
    .select({ id: mailboxes.id })
    .from(mailboxes)
    .where(and(eq(mailboxes.accountId, ctx.account.id), eq(mailboxes.role, v)))
  if (taken && taken.id !== self) throw invalidProps(['role'], 'Another mailbox has this role')
  return v
}

function sortOrder(v: unknown): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 2 ** 31 - 1) {
    throw invalidProps(['sortOrder'])
  }
  return v
}

/** Unique (parent, name) violations become invalidProperties. */
async function guardUnique<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    const code =
      (err as { code?: string; cause?: { code?: string } }).cause?.code ??
      (err as { code?: string }).code
    if (code === '23505') throw invalidProps(['name'], 'A sibling mailbox has this name')
    throw err
  }
}

export const mailboxSet: MethodDef = {
  capability: MAIL,
  async handler(args, ctx) {
    const removeEmails = bool(args.onDestroyRemoveEmails, 'onDestroyRemoveEmails', false)
    return runSet(args, ctx, 'Mailbox', {
      async create(_cid, obj) {
        checkProps(obj)
        if (obj.isSubscribed !== undefined) bool(obj.isSubscribed, 'isSubscribed', true)
        const name = validName(obj.name)
        const parentId = await validParent(ctx, obj.parentId ?? null, null)
        const role = await validRole(ctx, obj.role ?? null, null)
        const order = obj.sortOrder === undefined ? 0 : sortOrder(obj.sortOrder)
        const row = await guardUnique(async () => {
          const [r] = await ctx.db
            .insert(mailboxes)
            .values({ accountId: ctx.account.id, name, parentId, role, sortOrder: order })
            .returning()
          return r as Mailbox
        })
        return {
          id: row.id,
          sortOrder: row.sortOrder,
          totalEmails: 0,
          unreadEmails: 0,
          totalThreads: 0,
          unreadThreads: 0,
          myRights: RIGHTS,
          isSubscribed: true,
        }
      },

      async update(id, patch) {
        const box = await findMailbox(ctx, id)
        if (!box) throw new SetError('notFound')
        checkProps(patch)
        const set: Partial<Mailbox> = {}
        if (patch.name !== undefined) set.name = validName(patch.name)
        if (patch.parentId !== undefined) set.parentId = await validParent(ctx, patch.parentId, id)
        if (patch.role !== undefined) {
          if (box.role === 'inbox' && patch.role !== 'inbox') {
            throw new SetError('forbidden', 'The inbox keeps its role')
          }
          set.role = await validRole(ctx, patch.role, id)
        }
        if (patch.sortOrder !== undefined) set.sortOrder = sortOrder(patch.sortOrder)
        if (patch.isSubscribed !== undefined) bool(patch.isSubscribed, 'isSubscribed', true)
        if (Object.keys(set).length) {
          await guardUnique(() => ctx.db.update(mailboxes).set(set).where(eq(mailboxes.id, id)))
        }
        return null
      },

      async destroy(id) {
        const box = await findMailbox(ctx, id)
        if (!box) throw new SetError('notFound')
        if (box.role === 'inbox') throw new SetError('forbidden', 'The inbox cannot be destroyed')
        const [child] = await ctx.db
          .select({ id: mailboxes.id })
          .from(mailboxes)
          .where(and(eq(mailboxes.accountId, ctx.account.id), eq(mailboxes.parentId, id)))
          .limit(1)
        if (child) throw new SetError('mailboxHasChild')
        const [n] = await ctx.db
          .select({ n: count() })
          .from(messageMailboxes)
          .where(eq(messageMailboxes.mailboxId, id))
        if ((n?.n ?? 0) > 0 && !removeEmails) throw new SetError('mailboxHasEmail')
        await ctx.db.transaction(async (tx) => {
          // Emails only in this mailbox go with it; others just leave it.
          await tx
            .delete(messages)
            .where(
              and(
                eq(messages.accountId, ctx.account.id),
                sql`${messages.id} in (select ${messageMailboxes.messageId} from ${messageMailboxes} where ${messageMailboxes.mailboxId} = ${id})`,
                sql`not exists (select 1 from ${messageMailboxes} mm where mm.message_id = ${messages.id} and mm.mailbox_id <> ${id})`,
              ),
            )
          await tx.delete(mailboxes).where(eq(mailboxes.id, id))
        })
      },
    })
  },
}
