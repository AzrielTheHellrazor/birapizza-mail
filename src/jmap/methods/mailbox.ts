import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { type Mailbox, mailboxes, messageMailboxes, messages } from '../../db/schema.js'
import { accountOf, getIds, propertyList, window } from '../args.js'
import { invalidArguments, MethodError } from '../errors.js'
import { currentState } from '../state.js'
import { type JmapContext, MAIL, type MethodDef } from '../types.js'

const PROPERTIES = [
  'id',
  'name',
  'parentId',
  'role',
  'sortOrder',
  'totalEmails',
  'unreadEmails',
  'totalThreads',
  'unreadThreads',
  'myRights',
  'isSubscribed',
] as const

export const RIGHTS = {
  mayReadItems: true,
  mayAddItems: true,
  mayRemoveItems: true,
  maySetSeen: true,
  maySetKeywords: true,
  mayCreateChild: true,
  mayRename: true,
  mayDelete: true,
  maySubmit: true,
}

async function counts(ctx: JmapContext, ids: string[]) {
  if (ids.length === 0) return new Map<string, Record<string, number>>()
  const unseen = sql`not ('$seen' = any(${messages.keywords}))`
  const rows = await ctx.db
    .select({
      mailboxId: messageMailboxes.mailboxId,
      totalEmails: sql<number>`count(*)`,
      unreadEmails: sql<number>`count(*) filter (where ${unseen})`,
      totalThreads: sql<number>`count(distinct ${messages.threadId})`,
      unreadThreads: sql<number>`count(distinct ${messages.threadId}) filter (where ${unseen})`,
    })
    .from(messageMailboxes)
    .innerJoin(messages, eq(messages.id, messageMailboxes.messageId))
    .where(inArray(messageMailboxes.mailboxId, ids))
    .groupBy(messageMailboxes.mailboxId)
  return new Map(
    rows.map((r) => [
      r.mailboxId,
      {
        totalEmails: Number(r.totalEmails),
        unreadEmails: Number(r.unreadEmails),
        totalThreads: Number(r.totalThreads),
        unreadThreads: Number(r.unreadThreads),
      },
    ]),
  )
}

async function allMailboxes(ctx: JmapContext): Promise<Mailbox[]> {
  return ctx.db
    .select()
    .from(mailboxes)
    .where(eq(mailboxes.accountId, ctx.account.id))
    .orderBy(asc(mailboxes.sortOrder), asc(mailboxes.name), asc(mailboxes.id))
}

export const mailboxGet: MethodDef = {
  capability: MAIL,
  async handler(args, ctx) {
    const accountId = accountOf(args, ctx)
    const ids = getIds(args, ctx)
    const props = propertyList(args.properties, PROPERTIES, PROPERTIES)
    const rows = ids
      ? ids.length
        ? await ctx.db
            .select()
            .from(mailboxes)
            .where(and(eq(mailboxes.accountId, accountId), inArray(mailboxes.id, uuidsOnly(ids))))
        : []
      : await allMailboxes(ctx)
    const needCounts = props.some((p) => /Emails$|Threads$/.test(p))
    const stats = needCounts
      ? await counts(
          ctx,
          rows.map((r) => r.id),
        )
      : new Map()
    const list = rows.map((m) => {
      const full: Record<string, unknown> = {
        id: m.id,
        name: m.name,
        parentId: m.parentId,
        role: m.role,
        sortOrder: m.sortOrder,
        ...(stats.get(m.id) ?? {
          totalEmails: 0,
          unreadEmails: 0,
          totalThreads: 0,
          unreadThreads: 0,
        }),
        myRights: RIGHTS,
        isSubscribed: true,
      }
      return Object.fromEntries(['id', ...props].map((p) => [p, full[p]]))
    })
    const found = new Set(rows.map((r) => r.id))
    return {
      accountId,
      state: await currentState(ctx, 'Mailbox'),
      list,
      notFound: ids ? ids.filter((id) => !found.has(id)) : [],
    }
  },
}

/** Ids that are not UUIDs can never match a row, and Postgres would reject them in a uuid filter. */
export function uuidsOnly(ids: string[]): string[] {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  return ids.filter((id) => uuid.test(id))
}

type MailboxFilter = Record<string, unknown>

function matches(m: Mailbox, f: MailboxFilter): boolean {
  if ('operator' in f) {
    const conds = (f.conditions as MailboxFilter[] | undefined) ?? []
    if (f.operator === 'AND') return conds.every((c) => matches(m, c))
    if (f.operator === 'OR') return conds.some((c) => matches(m, c))
    if (f.operator === 'NOT') return !conds.some((c) => matches(m, c))
    throw new MethodError('unsupportedFilter', `Unknown operator ${String(f.operator)}`)
  }
  for (const [key, value] of Object.entries(f)) {
    switch (key) {
      case 'parentId':
        if (m.parentId !== value) return false
        break
      case 'name':
        if (typeof value !== 'string' || !m.name.toLowerCase().includes(value.toLowerCase())) {
          return false
        }
        break
      case 'role':
        if (m.role !== value) return false
        break
      case 'hasAnyRole':
        if ((m.role !== null) !== value) return false
        break
      case 'isSubscribed':
        if (value !== true) return false
        break
      default:
        throw new MethodError('unsupportedFilter', `Unknown filter property ${key}`)
    }
  }
  return true
}

function sortTree(list: Mailbox[], cmp: (a: Mailbox, b: Mailbox) => number): Mailbox[] {
  const ids = new Set(list.map((m) => m.id))
  const children = new Map<string | null, Mailbox[]>()
  for (const m of list) {
    const parent = m.parentId && ids.has(m.parentId) ? m.parentId : null
    children.set(parent, [...(children.get(parent) ?? []), m])
  }
  const out: Mailbox[] = []
  const visit = (parent: string | null) => {
    for (const m of (children.get(parent) ?? []).sort(cmp)) {
      out.push(m)
      visit(m.id)
    }
  }
  visit(null)
  return out
}

export const mailboxQuery: MethodDef = {
  capability: MAIL,
  async handler(args, ctx) {
    const accountId = accountOf(args, ctx)
    const all = await allMailboxes(ctx)
    const filter = (args.filter ?? null) as MailboxFilter | null
    if (filter !== null && typeof filter !== 'object')
      throw invalidArguments('filter must be an object')
    let list = filter ? all.filter((m) => matches(m, filter)) : all
    if (filter && args.filterAsTree === true) {
      const keep = new Set(list.map((m) => m.id))
      const byId = new Map(all.map((m) => [m.id, m]))
      list = list.filter((m) => {
        for (let p = m.parentId; p; p = byId.get(p)?.parentId ?? null)
          if (!keep.has(p)) return false
        return true
      })
    }
    const sort = (args.sort ?? []) as { property?: string; isAscending?: boolean }[]
    if (!Array.isArray(sort)) throw invalidArguments('sort must be a list')
    const cmp = (a: Mailbox, b: Mailbox) => {
      for (const s of sort) {
        const dir = s.isAscending === false ? -1 : 1
        let d = 0
        if (s.property === 'sortOrder') d = a.sortOrder - b.sortOrder
        else if (s.property === 'name') d = a.name.localeCompare(b.name)
        else throw new MethodError('unsupportedSort', `Cannot sort by ${String(s.property)}`)
        if (d !== 0) return d * dir
      }
      return a.sortOrder - b.sortOrder || a.name.localeCompare(b.name)
    }
    list = args.sortAsTree === true ? sortTree(list, cmp) : [...list].sort(cmp)
    const ids = list.map((m) => m.id)
    const page = window(ids, args, ctx.limits.maxObjectsInGet)
    return {
      accountId,
      queryState: await currentState(ctx, 'Mailbox'),
      canCalculateChanges: false,
      position: page.position,
      ids: page.ids,
      ...(args.calculateTotal === true ? { total: ids.length } : {}),
      ...(page.limit !== undefined ? { limit: page.limit } : {}),
    }
  },
}
