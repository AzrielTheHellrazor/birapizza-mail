import { and, desc, eq, inArray, type SQL, sql } from 'drizzle-orm'
import { type Addr, type Message, messageMailboxes, messages } from '../../db/schema.js'
import { accountOf, bool, getIds, propertyList, uint, utcDate, window } from '../args.js'
import { invalidArguments, MethodError } from '../errors.js'
import { asAddresses, headerProperty, parseHeaderProperty } from '../headers.js'
import {
  bodyParts,
  decodedText,
  headerValue,
  type MimePart,
  numberParts,
  parseMime,
  partSize,
} from '../mime.js'
import { currentState } from '../state.js'
import { type JmapContext, MAIL, type MethodDef } from '../types.js'
import { uuidsOnly } from './mailbox.js'

const DEFAULT_PROPERTIES = [
  'id',
  'blobId',
  'threadId',
  'mailboxIds',
  'keywords',
  'size',
  'receivedAt',
  'messageId',
  'inReplyTo',
  'references',
  'sender',
  'from',
  'to',
  'cc',
  'bcc',
  'replyTo',
  'subject',
  'sentAt',
  'hasAttachment',
  'preview',
  'bodyValues',
  'textBody',
  'htmlBody',
  'attachments',
] as const
const PROPERTIES = [...DEFAULT_PROPERTIES, 'bodyStructure', 'headers'] as const

const DEFAULT_BODY_PROPERTIES = [
  'partId',
  'blobId',
  'size',
  'name',
  'type',
  'charset',
  'disposition',
  'cid',
  'language',
  'location',
] as const
const BODY_PROPERTIES = [...DEFAULT_BODY_PROPERTIES, 'headers', 'subParts'] as const

/** Properties that need the raw message, not just the indexed columns. */
const RAW_PROPERTIES = new Set([
  'sender',
  'headers',
  'bodyStructure',
  'bodyValues',
  'textBody',
  'htmlBody',
  'attachments',
])

/** Blob id of a body part: `<message blob>_<part number>`. */
export function partBlobId(messageBlobId: string, partId: string): string {
  return `${messageBlobId}_${partId}`
}

const isHeaderProp = (p: string) => parseHeaderProperty(p) !== null

function addrs(list: Addr[]) {
  return list.length ? list.map((a) => ({ name: a.name, email: a.email })) : null
}

function truncateUtf8(text: string, maxBytes: number): { value: string; truncated: boolean } {
  if (maxBytes <= 0 || Buffer.byteLength(text) <= maxBytes) return { value: text, truncated: false }
  let value = Buffer.from(text).subarray(0, maxBytes).toString('utf8')
  if (value.endsWith('\uFFFD')) value = value.slice(0, -1)
  return { value, truncated: true }
}

function bodyPartObject(part: MimePart, blobId: string, props: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const p of props) {
    switch (p) {
      case 'partId':
        out.partId = part.partId
        break
      case 'blobId':
        out.blobId = part.partId ? partBlobId(blobId, part.partId) : null
        break
      case 'size':
        out.size = partSize(part)
        break
      case 'headers':
        out.headers = part.headers.map((h) => ({ name: h.name, value: h.value }))
        break
      case 'name':
        out.name = part.name
        break
      case 'type':
        out.type = part.type
        break
      case 'charset':
        out.charset = part.charset
        break
      case 'disposition':
        out.disposition = part.disposition
        break
      case 'cid':
        out.cid = part.cid
        break
      case 'language':
        out.language = part.language
        break
      case 'location':
        out.location = part.location
        break
      case 'subParts':
        out.subParts = part.subParts
          ? part.subParts.map((s) => bodyPartObject(s, blobId, props))
          : null
        break
      default:
        out[p] = headerProperty(part.headers, p)
    }
  }
  return out
}

async function loadRaw(ctx: JmapContext, m: Message): Promise<Buffer> {
  return ctx.store.raw(m)
}

export const emailGet: MethodDef = {
  capability: MAIL,
  async handler(args, ctx) {
    const accountId = accountOf(args, ctx)
    const ids = getIds(args, ctx)
    if (ids === null) throw new MethodError('requestTooLarge', 'Email/get needs ids')
    const props = propertyList(args.properties, PROPERTIES, DEFAULT_PROPERTIES, isHeaderProp)
    const bodyProps = propertyList(
      args.bodyProperties,
      BODY_PROPERTIES,
      DEFAULT_BODY_PROPERTIES,
      isHeaderProp,
    )
    const fetchText = bool(args.fetchTextBodyValues, 'fetchTextBodyValues', false)
    const fetchHtml = bool(args.fetchHTMLBodyValues, 'fetchHTMLBodyValues', false)
    const fetchAll = bool(args.fetchAllBodyValues, 'fetchAllBodyValues', false)
    const maxBytes = uint(args.maxBodyValueBytes, 'maxBodyValueBytes', 0)

    const valid = uuidsOnly(ids)
    const rows = valid.length
      ? await ctx.db
          .select()
          .from(messages)
          .where(and(eq(messages.accountId, accountId), inArray(messages.id, valid)))
      : []
    const byId = new Map(rows.map((r) => [r.id, r]))
    const boxes = props.includes('mailboxIds')
      ? await ctx.store.mailboxIdsOf(rows.map((r) => r.id))
      : new Map<string, string[]>()
    const needRaw = props.some((p) => RAW_PROPERTIES.has(p) || isHeaderProp(p))

    const list: Record<string, unknown>[] = []
    for (const id of ids) {
      const m = byId.get(id)
      if (!m) continue
      const out: Record<string, unknown> = { id: m.id }
      let root: MimePart | null = null
      let parts: ReturnType<typeof bodyParts> | null = null
      if (needRaw) {
        root = parseMime(await loadRaw(ctx, m))
        numberParts(root)
        parts = bodyParts(root)
      }
      for (const p of props) {
        switch (p) {
          case 'id':
            break
          case 'blobId':
            out.blobId = m.blobId
            break
          case 'threadId':
            out.threadId = m.threadId
            break
          case 'mailboxIds':
            out.mailboxIds = Object.fromEntries((boxes.get(m.id) ?? []).map((b) => [b, true]))
            break
          case 'keywords':
            out.keywords = Object.fromEntries(m.keywords.map((k) => [k, true]))
            break
          case 'size':
            out.size = m.size
            break
          case 'receivedAt':
            out.receivedAt = utcDate(m.receivedAt)
            break
          case 'messageId':
            out.messageId = m.messageIdHeader ? [m.messageIdHeader] : null
            break
          case 'inReplyTo':
            out.inReplyTo = m.inReplyTo.length ? m.inReplyTo : null
            break
          case 'references':
            out.references = m.references.length ? m.references : null
            break
          case 'sender': {
            const v = root ? headerValue(root.headers, 'sender') : null
            out.sender = v ? asAddresses(v) : null
            break
          }
          case 'from':
          case 'to':
          case 'cc':
          case 'bcc':
          case 'replyTo':
            out[p] = addrs(m[p])
            break
          case 'subject':
            out.subject = m.subject
            break
          case 'sentAt':
            out.sentAt = m.sentAt ? utcDate(m.sentAt) : null
            break
          case 'hasAttachment':
            out.hasAttachment = m.hasAttachment
            break
          case 'preview':
            out.preview = m.preview
            break
          case 'headers':
            out.headers = root?.headers.map((h) => ({ name: h.name, value: h.value })) ?? []
            break
          case 'bodyStructure':
            out.bodyStructure = root
              ? bodyPartObject(root, m.blobId, [...new Set([...bodyProps, 'subParts'])])
              : null
            break
          case 'textBody':
          case 'htmlBody':
          case 'attachments':
            out[p] = (parts?.[p] ?? []).map((part) => bodyPartObject(part, m.blobId, bodyProps))
            break
          case 'bodyValues': {
            const values: Record<string, unknown> = {}
            const wanted: MimePart[] = []
            if (parts) {
              if (fetchAll || fetchText) wanted.push(...parts.textBody)
              if (fetchAll || fetchHtml) wanted.push(...parts.htmlBody)
              if (fetchAll) wanted.push(...parts.attachments)
            }
            for (const part of wanted) {
              if (!part.partId || !part.type.startsWith('text/') || values[part.partId]) continue
              const { text, problem } = decodedText(part)
              const { value, truncated } = truncateUtf8(text, maxBytes)
              values[part.partId] = { value, isEncodingProblem: problem, isTruncated: truncated }
            }
            out.bodyValues = values
            break
          }
          default:
            out[p] = root ? headerProperty(root.headers, p) : null
        }
      }
      list.push(out)
    }
    return {
      accountId,
      state: await currentState(ctx, 'Email'),
      list,
      notFound: ids.filter((id) => !byId.has(id)),
    }
  },
}

// ---------------------------------------------------------------------------------- Email/query

const likeEscape = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`

function keyword(v: unknown): string {
  if (typeof v !== 'string' || !/^[!-~]{1,255}$/.test(v) || /[()\]{%*"\\]/.test(v)) {
    throw invalidArguments('Invalid keyword')
  }
  return v.toLowerCase()
}

function date(v: unknown, name: string): string {
  if (typeof v !== 'string' || Number.isNaN(Date.parse(v))) {
    throw invalidArguments(`${name} must be a UTCDate`)
  }
  return new Date(v).toISOString()
}

function inMailbox(id: string): SQL {
  return sql`exists (select 1 from ${messageMailboxes} where ${messageMailboxes.messageId} = ${messages.id} and ${messageMailboxes.mailboxId}::text = ${id})`
}

function threadKeyword(kw: string, mode: 'all' | 'some' | 'none'): SQL {
  const has = sql`${kw} = any(t.keywords)`
  const base = sql`from ${messages} t where t.account_id = ${messages.accountId} and t.thread_id = ${messages.threadId}`
  if (mode === 'all') return sql`not exists (select 1 ${base} and not (${has}))`
  if (mode === 'some') return sql`exists (select 1 ${base} and ${has})`
  return sql`not exists (select 1 ${base} and ${has})`
}

function condition(f: Record<string, unknown>): SQL {
  if ('operator' in f) {
    const conds = f.conditions
    if (!Array.isArray(conds)) throw invalidArguments('conditions must be a list')
    const parts = conds.map((c) => condition(c as Record<string, unknown>))
    if (parts.length === 0) return f.operator === 'OR' ? sql`false` : sql`true`
    if (f.operator === 'AND') return sql`(${sql.join(parts, sql` and `)})`
    if (f.operator === 'OR') return sql`(${sql.join(parts, sql` or `)})`
    if (f.operator === 'NOT') return sql`not (${sql.join(parts, sql` or `)})`
    throw new MethodError('unsupportedFilter', `Unknown operator ${String(f.operator)}`)
  }
  const out: SQL[] = []
  const text = (v: unknown, name: string) => {
    if (typeof v !== 'string') throw invalidArguments(`${name} must be a string`)
    return likeEscape(v)
  }
  for (const [key, v] of Object.entries(f)) {
    switch (key) {
      case 'inMailbox':
        if (typeof v !== 'string') throw invalidArguments('inMailbox must be an id')
        out.push(inMailbox(v))
        break
      case 'inMailboxOtherThan': {
        if (!Array.isArray(v)) throw invalidArguments('inMailboxOtherThan must be a list')
        const ids = v.map(String)
        out.push(
          sql`exists (select 1 from ${messageMailboxes} where ${messageMailboxes.messageId} = ${messages.id}${
            ids.length
              ? sql` and ${messageMailboxes.mailboxId}::text not in (${sql.join(
                  ids.map((i) => sql`${i}`),
                  sql`, `,
                )})`
              : sql``
          })`,
        )
        break
      }
      case 'before':
        out.push(sql`${messages.receivedAt} < ${date(v, key)}::timestamptz`)
        break
      case 'after':
        out.push(sql`${messages.receivedAt} >= ${date(v, key)}::timestamptz`)
        break
      case 'minSize':
        out.push(sql`${messages.size} >= ${uint(v, key, 0)}`)
        break
      case 'maxSize':
        out.push(sql`${messages.size} < ${uint(v, key, 0)}`)
        break
      case 'hasKeyword':
        out.push(sql`${keyword(v)} = any(${messages.keywords})`)
        break
      case 'notKeyword':
        out.push(sql`not (${keyword(v)} = any(${messages.keywords}))`)
        break
      case 'allInThreadHaveKeyword':
        out.push(threadKeyword(keyword(v), 'all'))
        break
      case 'someInThreadHaveKeyword':
        out.push(threadKeyword(keyword(v), 'some'))
        break
      case 'noneInThreadHaveKeyword':
        out.push(threadKeyword(keyword(v), 'none'))
        break
      case 'hasAttachment':
        out.push(sql`${messages.hasAttachment} = ${bool(v, key, false)}`)
        break
      case 'from':
      case 'to':
      case 'cc':
      case 'bcc':
        out.push(sql`${messages[key]}::text ilike ${text(v, key)}`)
        break
      case 'subject':
        out.push(sql`coalesce(${messages.subject}, '') ilike ${text(v, key)}`)
        break
      case 'body':
        // Only the preview is indexed for now; full-text search comes with a search index.
        out.push(sql`${messages.preview} ilike ${text(v, key)}`)
        break
      case 'text': {
        const p = text(v, key)
        out.push(
          sql`(coalesce(${messages.subject}, '') ilike ${p} or ${messages.from}::text ilike ${p} or ${messages.to}::text ilike ${p} or ${messages.cc}::text ilike ${p} or ${messages.bcc}::text ilike ${p} or ${messages.preview} ilike ${p})`,
        )
        break
      }
      default:
        throw new MethodError('unsupportedFilter', `Unsupported filter property ${key}`)
    }
  }
  return out.length ? sql`(${sql.join(out, sql` and `)})` : sql`true`
}

function orderBy(sort: unknown): SQL[] {
  if (sort === undefined || sort === null) return [desc(messages.receivedAt), desc(messages.id)]
  if (!Array.isArray(sort)) throw invalidArguments('sort must be a list')
  const out: SQL[] = []
  for (const s of sort as { property?: unknown; isAscending?: unknown; keyword?: unknown }[]) {
    const asc_ = s.isAscending !== false
    const dir = (e: SQL) => (asc_ ? sql`${e} asc` : sql`${e} desc`)
    switch (s.property) {
      case 'receivedAt':
        out.push(dir(sql`${messages.receivedAt}`))
        break
      case 'sentAt':
        out.push(dir(sql`coalesce(${messages.sentAt}, ${messages.receivedAt})`))
        break
      case 'size':
        out.push(dir(sql`${messages.size}`))
        break
      case 'subject':
        out.push(dir(sql`lower(coalesce(${messages.subject}, ''))`))
        break
      case 'from':
      case 'to': {
        const col = s.property === 'from' ? messages.from : messages.to
        out.push(dir(sql`lower(coalesce(${col}->0->>'name', ${col}->0->>'email', ''))`))
        break
      }
      case 'hasKeyword':
        out.push(dir(sql`(${keyword(s.keyword)} = any(${messages.keywords}))`))
        break
      default:
        throw new MethodError('unsupportedSort', `Cannot sort by ${String(s.property)}`)
    }
  }
  out.push(desc(messages.id))
  return out
}

const MAX_QUERY_LIMIT = 1000

export const emailQuery: MethodDef = {
  capability: MAIL,
  async handler(args, ctx) {
    const accountId = accountOf(args, ctx)
    const filter = args.filter ?? null
    if (filter !== null && (typeof filter !== 'object' || Array.isArray(filter))) {
      throw invalidArguments('filter must be an object')
    }
    const where = and(
      eq(messages.accountId, accountId),
      filter ? condition(filter as Record<string, unknown>) : undefined,
    )
    const rows = await ctx.db
      .select({ id: messages.id, threadId: messages.threadId })
      .from(messages)
      .where(where)
      .orderBy(...orderBy(args.sort))
    let ids = rows.map((r) => r.id)
    if (bool(args.collapseThreads, 'collapseThreads', false)) {
      const seen = new Set<string>()
      ids = rows
        .filter((r) => {
          if (seen.has(r.threadId)) return false
          seen.add(r.threadId)
          return true
        })
        .map((r) => r.id)
    }
    const page = window(ids, args, MAX_QUERY_LIMIT)
    return {
      accountId,
      queryState: await currentState(ctx, 'Email'),
      canCalculateChanges: false,
      position: page.position,
      ids: page.ids,
      ...(args.calculateTotal === true ? { total: ids.length } : {}),
      ...(page.limit !== undefined ? { limit: page.limit } : {}),
    }
  },
}
