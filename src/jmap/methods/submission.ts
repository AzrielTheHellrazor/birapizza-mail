import { and, asc, desc, eq, getTableColumns, inArray, type SQL, sql } from 'drizzle-orm'
import {
  jmapSubmissions,
  mailAccounts,
  outboundMessages,
  outboundRecipients,
} from '../../db/schema.js'
import { ApiError } from '../../lib/errors.js'
import { isOwnSender } from '../../lib/plus.js'
import { HoldError, holdUntil } from '../../lib/release.js'
import { EmailService } from '../../services/emails.js'
import { dropHeaderFields } from '../../smtp/auth-check.js'
import { accountOf, getIds, propertyList, utcDate, window } from '../args.js'
import { invalidArguments, MethodError } from '../errors.js'
import { resolveId, runSet, SetError } from '../set.js'
import { changesSince, currentState } from '../state.js'
import { type JmapContext, type MethodDef, SUBMISSION } from '../types.js'
import { emailSet } from './email-set.js'
import { uuidsOnly } from './mailbox.js'

const MAX_RECIPIENTS = 50

// ------------------------------------------------------------------------------------ Identity

function identityOf(ctx: JmapContext) {
  return {
    id: ctx.account.id,
    name: ctx.account.displayName ?? '',
    email: ctx.account.address,
    replyTo: null,
    bcc: null,
    textSignature: '',
    htmlSignature: '',
    mayDelete: false,
  }
}

const IDENTITY_PROPS = [
  'id',
  'name',
  'email',
  'replyTo',
  'bcc',
  'textSignature',
  'htmlSignature',
  'mayDelete',
] as const

export const identityGet: MethodDef = {
  capability: SUBMISSION,
  async handler(args, ctx) {
    const accountId = accountOf(args, ctx)
    const ids = getIds(args, ctx)
    const props = propertyList(args.properties, IDENTITY_PROPS, IDENTITY_PROPS)
    const identity: Record<string, unknown> = identityOf(ctx)
    const show = !ids || ids.includes(ctx.account.id)
    return {
      accountId,
      state: await currentState(ctx, 'Identity'),
      list: show ? [Object.fromEntries(['id', ...props].map((p) => [p, identity[p]]))] : [],
      notFound: ids ? ids.filter((id) => id !== ctx.account.id) : [],
    }
  },
}

export const identityChanges: MethodDef = {
  capability: SUBMISSION,
  async handler(args, ctx) {
    const c = await changesSince(ctx, 'Identity', args)
    return {
      accountId: ctx.account.id,
      oldState: c.oldState,
      newState: c.newState,
      hasMoreChanges: c.hasMoreChanges,
      created: c.created,
      updated: c.updated,
      destroyed: c.destroyed,
    }
  },
}

/** One identity per account, its address fixed; only the display name can change. */
export const identitySet: MethodDef = {
  capability: SUBMISSION,
  async handler(args, ctx) {
    return runSet(args, ctx, 'Identity', {
      async create() {
        throw new SetError('forbidden', 'Each account has exactly one identity')
      },
      async update(id, patch) {
        if (id !== ctx.account.id) throw new SetError('notFound')
        const bad = Object.keys(patch).filter((k) => k !== 'name')
        if (bad.length) throw new SetError('invalidProperties', 'Only name can change', bad)
        if (typeof patch.name !== 'string' || patch.name.length > 100) {
          throw new SetError('invalidProperties', undefined, ['name'])
        }
        await ctx.db
          .update(mailAccounts)
          .set({ displayName: patch.name.trim() || null, updatedAt: new Date() })
          .where(eq(mailAccounts.id, id))
        return null
      },
      async destroy() {
        throw new SetError('forbidden', 'The identity cannot be deleted')
      },
    })
  },
}

// ------------------------------------------------------------------------------ EmailSubmission

const SUBMISSION_PROPS = [
  'id',
  'identityId',
  'emailId',
  'threadId',
  'envelope',
  'sendAt',
  'undoStatus',
  'deliveryStatus',
  'dsnBlobIds',
  'mdnBlobIds',
] as const

function deliveryStatus(rows: { address: string; status: string; lastResponse: string | null }[]) {
  return Object.fromEntries(
    rows.map((r) => [
      r.address,
      {
        smtpReply:
          r.lastResponse ??
          (r.status === 'suppressed' ? '550 5.7.1 Suppressed' : '250 2.0.0 Queued'),
        delivered: r.status === 'delivered' ? 'yes' : r.status === 'queued' ? 'queued' : 'no',
        displayed: 'unknown',
      },
    ]),
  )
}

export const submissionGet: MethodDef = {
  capability: SUBMISSION,
  async handler(args, ctx) {
    const accountId = accountOf(args, ctx)
    const ids = getIds(args, ctx)
    const props = propertyList(args.properties, SUBMISSION_PROPS, SUBMISSION_PROPS)
    const valid = ids ? uuidsOnly(ids) : null
    const rows =
      valid && valid.length === 0
        ? []
        : await ctx.db
            .select({
              ...getTableColumns(jmapSubmissions),
              scheduledAt: outboundMessages.scheduledAt,
              canceledAt: outboundMessages.canceledAt,
            })
            .from(jmapSubmissions)
            .innerJoin(outboundMessages, eq(outboundMessages.id, jmapSubmissions.id))
            .where(
              and(
                eq(jmapSubmissions.accountId, accountId),
                valid ? inArray(jmapSubmissions.id, valid) : undefined,
              ),
            )
            .orderBy(desc(jmapSubmissions.sendAt))
            .limit(ctx.limits.maxObjectsInGet)
    const recipients = rows.length
      ? await ctx.db
          .select({
            messageId: outboundRecipients.messageId,
            address: outboundRecipients.address,
            status: outboundRecipients.status,
            lastResponse: outboundRecipients.lastResponse,
          })
          .from(outboundRecipients)
          .where(
            inArray(
              outboundRecipients.messageId,
              rows.map((r) => r.id),
            ),
          )
      : []
    const now = new Date()
    const list = rows.map((r) => {
      const full: Record<string, unknown> = {
        id: r.id,
        identityId: r.identityId,
        emailId: r.emailId,
        threadId: r.threadId,
        envelope: r.envelope,
        sendAt: utcDate(r.sendAt),
        undoStatus: undoStatus(r, now),
        deliveryStatus: deliveryStatus(recipients.filter((x) => x.messageId === r.id)),
        dsnBlobIds: [],
        mdnBlobIds: [],
      }
      return Object.fromEntries(['id', ...props].map((p) => [p, full[p]]))
    })
    const found = new Set(rows.map((r) => r.id))
    return {
      accountId,
      state: await currentState(ctx, 'EmailSubmission'),
      list,
      notFound: ids ? ids.filter((id) => !found.has(id)) : [],
    }
  },
}

export const submissionChanges: MethodDef = {
  capability: SUBMISSION,
  async handler(args, ctx) {
    const c = await changesSince(ctx, 'EmailSubmission', args)
    return {
      accountId: ctx.account.id,
      oldState: c.oldState,
      newState: c.newState,
      hasMoreChanges: c.hasMoreChanges,
      created: c.created,
      updated: c.updated,
      destroyed: c.destroyed,
    }
  },
}

const MAX_FILTER_DEPTH = 10

/** SQL for an EmailSubmission/query FilterCondition or FilterOperator (RFC 8620 5.5). */
function submissionFilter(filter: unknown, depth: number): SQL {
  if (typeof filter !== 'object' || filter === null || Array.isArray(filter)) {
    throw invalidArguments('filter must be an object')
  }
  if (depth > MAX_FILTER_DEPTH) throw new MethodError('unsupportedFilter', 'Filter is too deep')
  const f = filter as Record<string, unknown>
  if ('operator' in f) {
    const parts = f.conditions
    if (!Array.isArray(parts) || parts.length === 0) {
      throw invalidArguments('conditions must be a non-empty list')
    }
    const sqls = parts.map((p) => submissionFilter(p, depth + 1))
    if (f.operator === 'AND') return sql`(${sql.join(sqls, sql` and `)})`
    if (f.operator === 'OR') return sql`(${sql.join(sqls, sql` or `)})`
    if (f.operator === 'NOT') return sql`not (${sql.join(sqls, sql` or `)})`
    throw new MethodError('unsupportedFilter', `Unknown operator ${String(f.operator)}`)
  }
  const conds: SQL[] = []
  const idsOf = (v: unknown, name: string) => {
    if (!Array.isArray(v)) throw invalidArguments(`${name} must be a list`)
    return v.map(String)
  }
  for (const [k, v] of Object.entries(f)) {
    if (k === 'identityIds') conds.push(inArray(jmapSubmissions.identityId, idsOf(v, k)))
    else if (k === 'emailIds' || k === 'threadIds') {
      const ids = uuidsOnly(idsOf(v, k))
      const col = k === 'emailIds' ? jmapSubmissions.emailId : jmapSubmissions.threadId
      conds.push(ids.length ? inArray(col, ids) : sql`false`)
    } else if (k === 'undoStatus') {
      const pending = sql`(${outboundMessages.canceledAt} is null and ${outboundMessages.scheduledAt} > now())`
      if (v === 'pending') conds.push(pending)
      else if (v === 'canceled') conds.push(sql`${outboundMessages.canceledAt} is not null`)
      else if (v === 'final') {
        conds.push(
          sql`(${outboundMessages.canceledAt} is null and not coalesce(${outboundMessages.scheduledAt} > now(), false))`,
        )
      } else throw invalidArguments('undoStatus must be pending, final or canceled')
    } else if (k === 'before' || k === 'after') {
      if (typeof v !== 'string' || Number.isNaN(Date.parse(v)))
        throw invalidArguments(`${k} must be a UTCDate`)
      const d = new Date(v).toISOString()
      conds.push(
        k === 'before'
          ? sql`${jmapSubmissions.sendAt} < ${d}::timestamptz`
          : sql`${jmapSubmissions.sendAt} >= ${d}::timestamptz`,
      )
    } else throw new MethodError('unsupportedFilter', `Unsupported filter property ${k}`)
  }
  return conds.length ? sql`(${sql.join(conds, sql` and `)})` : sql`true`
}

export const submissionQuery: MethodDef = {
  capability: SUBMISSION,
  async handler(args, ctx) {
    const accountId = accountOf(args, ctx)
    const conds: SQL[] = [eq(jmapSubmissions.accountId, accountId)]
    if (args.filter !== undefined && args.filter !== null) {
      conds.push(submissionFilter(args.filter, 0))
    }
    const sort = (args.sort ?? [{ property: 'sentAt', isAscending: false }]) as {
      property?: string
      isAscending?: boolean
    }[]
    const order = sort.map((s) => {
      const col =
        s.property === 'sentAt'
          ? jmapSubmissions.sendAt
          : s.property === 'emailId'
            ? jmapSubmissions.emailId
            : s.property === 'threadId'
              ? jmapSubmissions.threadId
              : null
      if (!col) throw new MethodError('unsupportedSort', `Cannot sort by ${String(s.property)}`)
      return s.isAscending === false ? desc(col) : asc(col)
    })
    const rows = await ctx.db
      .select({ id: jmapSubmissions.id })
      .from(jmapSubmissions)
      .innerJoin(outboundMessages, eq(outboundMessages.id, jmapSubmissions.id))
      .where(and(...conds))
      .orderBy(...order, desc(jmapSubmissions.id))
    const ids = rows.map((r) => r.id)
    const page = window(ids, args, 1000)
    return {
      accountId,
      queryState: await currentState(ctx, 'EmailSubmission'),
      canCalculateChanges: false,
      position: page.position,
      ids: page.ids,
      ...(args.calculateTotal === true ? { total: ids.length } : {}),
      ...(page.limit !== undefined ? { limit: page.limit } : {}),
    }
  },
}

function envelopeOf(
  v: unknown,
  fallback: string[],
  identityEmail: string,
  account: { address: string; plusAddressing: boolean },
): Envelope {
  if (v === undefined || v === null) {
    return { mailFrom: { email: identityEmail }, rcptTo: fallback.map((email) => ({ email })) }
  }
  const e = v as {
    mailFrom?: { email?: unknown; parameters?: unknown }
    rcptTo?: { email?: unknown }[]
  }
  if (!e.mailFrom || typeof e.mailFrom.email !== 'string' || !Array.isArray(e.rcptTo)) {
    throw new SetError('invalidProperties', 'Bad envelope', ['envelope'])
  }
  if (!isOwnSender(account, e.mailFrom.email)) throw new SetError('forbiddenMailFrom')
  const rcpt = e.rcptTo.map((r) => {
    if (typeof r?.email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(r.email)) {
      throw new SetError('invalidRecipients', 'Bad recipient address')
    }
    return { email: r.email.toLowerCase() }
  })
  const params = e.mailFrom.parameters
  if (params !== undefined && params !== null) {
    if (
      typeof params !== 'object' ||
      Array.isArray(params) ||
      !Object.values(params).every((x) => x === null || typeof x === 'string')
    ) {
      throw new SetError('invalidProperties', 'Bad envelope parameters', ['envelope'])
    }
  }
  return {
    mailFrom: {
      email: e.mailFrom.email.toLowerCase(),
      ...(params ? { parameters: params as Record<string, string | null> } : {}),
    },
    rcptTo: rcpt,
  }
}

type Envelope = {
  mailFrom: { email: string; parameters?: Record<string, string | null> }
  rcptTo: { email: string }[]
}

/**
 * When the submission is released: a FUTURERELEASE hold in the envelope (RFC 8621 7.5), else
 * the account's undo-send delay, else now (null).
 */
function releaseAt(envelope: Envelope, delaySeconds: number, now: Date): Date | null {
  let hold: Date | null
  try {
    hold = holdUntil(envelope.mailFrom.parameters, now)
  } catch (err) {
    if (err instanceof HoldError) throw new SetError('invalidProperties', err.message, ['envelope'])
    throw err
  }
  if (hold) return hold
  return delaySeconds > 0 ? new Date(now.getTime() + delaySeconds * 1000) : null
}

/** pending until released (and cancelable), canceled, or final once delivery may have begun. */
function undoStatus(m: { scheduledAt: Date | null; canceledAt: Date | null }, now: Date) {
  if (m.canceledAt) return 'canceled'
  return m.scheduledAt && m.scheduledAt > now ? 'pending' : 'final'
}

export const submissionSet: MethodDef = {
  capability: SUBMISSION,
  async handler(args, ctx) {
    const sent = new Map<string, { id: string; emailId: string }>()
    const result = await runSet(args, ctx, 'EmailSubmission', {
      async create(cid, obj) {
        const bad = Object.keys(obj).filter(
          (k) => !['identityId', 'emailId', 'envelope'].includes(k),
        )
        if (bad.length) throw new SetError('invalidProperties', 'Not settable', bad)
        if (obj.identityId !== ctx.account.id) {
          throw new SetError('invalidProperties', 'Unknown identity', ['identityId'])
        }
        const emailId = typeof obj.emailId === 'string' ? resolveId(ctx, obj.emailId) : null
        if (!emailId || uuidsOnly([emailId]).length === 0) {
          throw new SetError('invalidProperties', 'Unknown email', ['emailId'])
        }
        let message: Awaited<ReturnType<typeof ctx.store.get>>
        try {
          message = await ctx.store.get(ctx.account.id, emailId)
        } catch {
          throw new SetError('invalidProperties', 'Unknown email', ['emailId'])
        }
        // The From header: the account's address or, with plus addressing, a sub-address of it.
        const address = (message.from[0]?.email ?? '').toLowerCase()
        if (message.from.length !== 1 || !isOwnSender(ctx.account, address)) {
          throw new SetError('forbiddenFrom', `From must be ${ctx.account.address}`)
        }
        const fallback = [
          ...new Set(
            [...message.to, ...message.cc, ...message.bcc].map((a) => a.email.toLowerCase()),
          ),
        ]
        const envelope = envelopeOf(obj.envelope, fallback, address, ctx.account)
        if (envelope.rcptTo.length === 0) throw new SetError('noRecipients')
        if (envelope.rcptTo.length > MAX_RECIPIENTS) throw new SetError('tooManyRecipients')

        const raw = dropHeaderFields(await ctx.store.raw(message), (name) => name === 'bcc')
        const now = new Date()
        const scheduledAt = releaseAt(envelope, ctx.account.sendDelaySeconds, now)
        let queued: Awaited<ReturnType<typeof ctx.queue.enqueue>>
        try {
          queued = await ctx.queue.enqueue({
            scheduledAt,
            app: ctx.app,
            accountId: ctx.account.id,
            mailFrom: envelope.mailFrom.email,
            recipients: envelope.rcptTo.map((r) => r.email),
            raw,
            summary: {
              fromHeader: address,
              subject: message.subject ?? '',
              to: message.to.map((a) => a.email),
              cc: message.cc.map((a) => a.email),
              bcc: message.bcc.map((a) => a.email),
              replyTo: message.replyTo.map((a) => a.email),
              tags: [],
            },
          })
        } catch (err) {
          if (err instanceof ApiError && err.status === 429)
            throw new SetError('forbiddenToSend', err.message)
          if (err instanceof ApiError && err.code === 'invalid_sender')
            throw new SetError('forbiddenMailFrom')
          throw err
        }
        const [row] = await ctx.db
          .insert(jmapSubmissions)
          .values({
            id: queued.message.id,
            accountId: ctx.account.id,
            identityId: ctx.account.id,
            emailId,
            threadId: message.threadId,
            envelope,
            sendAt: scheduledAt ?? now,
          })
          .returning()
        sent.set(cid, { id: queued.message.id, emailId })
        return {
          id: queued.message.id,
          threadId: message.threadId,
          sendAt: utcDate(row?.sendAt ?? now),
          undoStatus: scheduledAt ? 'pending' : 'final',
        }
      },
      async update(id, patch) {
        if (uuidsOnly([id]).length === 0) throw new SetError('notFound')
        const [row] = await ctx.db
          .select({ id: jmapSubmissions.id })
          .from(jmapSubmissions)
          .where(and(eq(jmapSubmissions.accountId, ctx.account.id), eq(jmapSubmissions.id, id)))
        if (!row) throw new SetError('notFound')
        const keys = Object.keys(patch)
        if (keys.length !== 1 || patch.undoStatus !== 'canceled') {
          throw new SetError('invalidProperties', 'Only undoStatus can change to canceled', keys)
        }
        // Undo send: allowed while the submission is pending (RFC 8621 7.5).
        try {
          await new EmailService(ctx.db, ctx.queue, ctx.store, ctx.logger).cancel(ctx.app, id)
        } catch (err) {
          if (err instanceof ApiError && err.status === 409) throw new SetError('cannotUnsend')
          throw err
        }
        return null
      },
      async destroy(id) {
        if (uuidsOnly([id]).length === 0) throw new SetError('notFound')
        const gone = await ctx.db
          .delete(jmapSubmissions)
          .where(and(eq(jmapSubmissions.accountId, ctx.account.id), eq(jmapSubmissions.id, id)))
          .returning({ id: jmapSubmissions.id })
        if (gone.length === 0) throw new SetError('notFound')
      },
    })

    // onSuccessUpdateEmail / onSuccessDestroyEmail (RFC 8621 section 7.5).
    const ref = (key: string) =>
      key.startsWith('#') ? sent.get(key.slice(1)) : [...sent.values()].find((s) => s.id === key)
    const update: Record<string, unknown> = {}
    const destroy: string[] = []
    const onUpdate = args.onSuccessUpdateEmail
    if (onUpdate && typeof onUpdate === 'object' && !Array.isArray(onUpdate)) {
      for (const [key, patch] of Object.entries(onUpdate)) {
        const s = ref(key)
        if (s) update[s.emailId] = patch
      }
    }
    if (Array.isArray(args.onSuccessDestroyEmail)) {
      for (const key of args.onSuccessDestroyEmail) {
        const s = typeof key === 'string' ? ref(key) : undefined
        if (s) destroy.push(s.emailId)
      }
    }
    if (Object.keys(update).length || destroy.length) {
      const emailResult = await emailSet.handler(
        { accountId: ctx.account.id, update, destroy },
        { ...ctx, implicit: [] },
      )
      ctx.implicit.push(['Email/set', emailResult])
    }
    return result
  },
}
