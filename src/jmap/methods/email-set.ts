import { randomUUID } from 'node:crypto'
import MailComposer from 'nodemailer/lib/mail-composer/index.js'
import { ApiError } from '../../lib/errors.js'
import { QuotaExceededError } from '../../services/quota.js'
import { accountOf } from '../args.js'
import { readBlob } from '../blobs.js'
import { invalidArguments, MethodError } from '../errors.js'
import { parseHeaderProperty } from '../headers.js'
import { invalidProps, patchMap, resolveId, runSet, SetError } from '../set.js'
import { currentState } from '../state.js'
import { type JmapContext, MAIL, type MethodDef } from '../types.js'
import { uuidsOnly } from './mailbox.js'

const KEYWORD = /^[!-~]{1,255}$/
const FORBIDDEN_KEYWORD_CHARS = /[()\]{%*"\\]/

function keywords(v: unknown, prop = 'keywords'): string[] {
  if (v === undefined || v === null) return []
  if (typeof v !== 'object' || Array.isArray(v)) throw invalidProps([prop])
  const out: string[] = []
  for (const [k, val] of Object.entries(v)) {
    if (val !== true || !KEYWORD.test(k) || FORBIDDEN_KEYWORD_CHARS.test(k))
      throw invalidProps([prop])
    out.push(k.toLowerCase())
  }
  return out
}

function mailboxIds(ctx: JmapContext, v: unknown, prop = 'mailboxIds'): string[] {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw invalidProps([prop])
  const ids: string[] = []
  for (const [k, val] of Object.entries(v)) {
    if (val !== true) throw invalidProps([prop])
    const id = resolveId(ctx, k)
    if (!id || uuidsOnly([id]).length === 0) throw invalidProps([prop], `Unknown mailbox ${k}`)
    ids.push(id)
  }
  if (ids.length === 0) throw invalidProps([prop], 'An email must be in at least one mailbox')
  return ids
}

function date(v: unknown, prop: string): Date | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string' || Number.isNaN(Date.parse(v))) throw invalidProps([prop])
  return new Date(v)
}

/** Maps store errors (unknown mailbox, missing message) to set errors. */
async function storeCall<T>(fn: () => Promise<T>, missing: string, prop?: string): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    if (err instanceof QuotaExceededError) throw new SetError('overQuota', err.message)
    if (err instanceof ApiError && err.status === 404) {
      if (err.message.startsWith('Mailbox')) throw invalidProps([prop ?? 'mailboxIds'], err.message)
      throw new SetError('notFound', missing)
    }
    throw err
  }
}

type Address = { name?: string | null; email: string }

function addressList(v: unknown, prop: string): { name: string; address: string }[] | undefined {
  if (v === undefined || v === null) return undefined
  if (!Array.isArray(v)) throw invalidProps([prop])
  return v.map((a: Address) => {
    if (!a || typeof a.email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(a.email)) {
      throw invalidProps([prop])
    }
    return { name: typeof a.name === 'string' ? a.name : '', address: a.email }
  })
}

function messageIdList(v: unknown, prop: string): string[] | undefined {
  if (v === undefined || v === null) return undefined
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string' && /^[^<>\s]+$/.test(x))) {
    throw invalidProps([prop])
  }
  return v as string[]
}

const CREATE_PROPS = new Set([
  'mailboxIds',
  'keywords',
  'receivedAt',
  'from',
  'sender',
  'to',
  'cc',
  'bcc',
  'replyTo',
  'subject',
  'sentAt',
  'messageId',
  'inReplyTo',
  'references',
  'textBody',
  'htmlBody',
  'attachments',
  'bodyValues',
])

type BodyRef = { partId?: unknown; type?: unknown; blobId?: unknown; charset?: unknown }

/** The value of the single text part `prop` points to, from `bodyValues`. */
function bodyText(obj: Record<string, unknown>, prop: 'textBody' | 'htmlBody', type: string) {
  const list = obj[prop]
  if (list === undefined || list === null) return undefined
  if (!Array.isArray(list) || list.length !== 1) throw invalidProps([prop], 'Give exactly one part')
  const part = list[0] as BodyRef
  if (part.type !== undefined && part.type !== type)
    throw invalidProps([prop], `Type must be ${type}`)
  if (part.blobId !== undefined || typeof part.partId !== 'string') {
    throw invalidProps([prop], 'Use partId with bodyValues')
  }
  const values = (obj.bodyValues ?? {}) as Record<string, { value?: unknown }>
  const value = values[part.partId]?.value
  if (typeof value !== 'string') throw invalidProps(['bodyValues'], `No value for ${part.partId}`)
  return value
}

/** Builds the RFC 5322 message for a new Email (drafts and messages to send). */
async function compose(ctx: JmapContext, obj: Record<string, unknown>): Promise<Buffer> {
  const bad = Object.keys(obj).filter((k) => !CREATE_PROPS.has(k) && !parseHeaderProperty(k))
  if (bad.length) throw invalidProps(bad, 'Not settable')
  if (obj.bodyStructure !== undefined) throw invalidProps(['bodyStructure'], 'Not supported')

  const headers: { key: string; value: string }[] = []
  for (const [k, v] of Object.entries(obj)) {
    const spec = parseHeaderProperty(k)
    if (!spec) continue
    if (spec.all || !['Raw', 'Text'].includes(spec.form) || typeof v !== 'string') {
      throw invalidProps([k], 'Only single Raw or Text headers can be set')
    }
    if (/^(content-|mime-version$)/i.test(spec.name)) throw invalidProps([k])
    headers.push({ key: spec.name, value: v.replace(/[\r\n]+/g, ' ').trim() })
  }

  const attachments = []
  const list = obj.attachments
  if (list !== undefined && list !== null) {
    if (!Array.isArray(list)) throw invalidProps(['attachments'])
    for (const a of list as Record<string, unknown>[]) {
      if (typeof a?.blobId !== 'string') throw invalidProps(['attachments'])
      const content = await readBlob(ctx.db, ctx.blobs, ctx.account.id, a.blobId)
      if (!content) throw new SetError('blobNotFound', `Blob ${a.blobId} not found`)
      attachments.push({
        content,
        contentType: typeof a.type === 'string' ? a.type : 'application/octet-stream',
        filename: typeof a.name === 'string' ? a.name : undefined,
        cid: typeof a.cid === 'string' ? a.cid : undefined,
        contentDisposition: (a.disposition === 'inline' ? 'inline' : 'attachment') as
          | 'inline'
          | 'attachment',
      })
    }
  }

  const messageId = messageIdList(obj.messageId, 'messageId')
  const sentAt = date(obj.sentAt, 'sentAt')
  const from = addressList(obj.from, 'from')
  const sender = addressList(obj.sender, 'sender')
  if (obj.subject !== undefined && obj.subject !== null && typeof obj.subject !== 'string') {
    throw invalidProps(['subject'])
  }
  const inReplyTo = messageIdList(obj.inReplyTo, 'inReplyTo')
  const references = messageIdList(obj.references, 'references')
  const node = new MailComposer({
    from: from?.[0],
    sender: sender?.[0],
    to: addressList(obj.to, 'to'),
    cc: addressList(obj.cc, 'cc'),
    bcc: addressList(obj.bcc, 'bcc'),
    replyTo: addressList(obj.replyTo, 'replyTo'),
    subject: (obj.subject as string | undefined) ?? undefined,
    date: sentAt ?? new Date(),
    messageId: `<${messageId?.[0] ?? `${randomUUID()}@${ctx.app.mailDomain}`}>`,
    inReplyTo: inReplyTo?.map((i) => `<${i}>`).join(' '),
    references: references?.map((i) => `<${i}>`),
    text: bodyText(obj, 'textBody', 'text/plain'),
    html: bodyText(obj, 'htmlBody', 'text/html'),
    attachments,
    headers,
  }).compile()
  // Keep Bcc in drafts so the client sees it again; submission strips it.
  node.keepBcc = true
  return node.build()
}

export const emailSet: MethodDef = {
  capability: MAIL,
  async handler(args, ctx) {
    return runSet(args, ctx, 'Email', {
      async create(_cid, obj) {
        const boxes = mailboxIds(ctx, obj.mailboxIds)
        const kws = keywords(obj.keywords)
        const receivedAt = date(obj.receivedAt, 'receivedAt')
        const raw = await compose(ctx, obj)
        const m = await storeCall(
          () =>
            ctx.store.deliver(ctx.account.id, raw, {
              mailboxIds: boxes,
              keywords: kws,
              receivedAt,
              enforceQuota: true,
            }),
          'Email',
        )
        return { id: m.id, blobId: m.blobId, threadId: m.threadId, size: m.size }
      },

      async update(id, patch) {
        if (uuidsOnly([id]).length === 0) throw new SetError('notFound')
        const message = await storeCall(() => ctx.store.get(ctx.account.id, id), 'Email')
        const bad = Object.keys(patch).filter((k) => !/^(keywords|mailboxIds)(\/|$)/.test(k))
        if (bad.length) throw invalidProps(bad, 'Only keywords and mailboxIds can change')
        const kwPatch = patchMap(new Set(message.keywords), patch, 'keywords')
        const current = (await ctx.store.mailboxIdsOf([id])).get(id) ?? []
        const mbPatch = patchMap(new Set(current), patch, 'mailboxIds')
        const update: { keywords?: string[]; mailboxIds?: string[] } = {}
        if (kwPatch)
          update.keywords = keywords(Object.fromEntries([...kwPatch].map((k) => [k, true])))
        if (mbPatch) {
          update.mailboxIds = mailboxIds(
            ctx,
            Object.fromEntries([...mbPatch].map((k) => [k, true])),
          )
        }
        await storeCall(() => ctx.store.update(ctx.account.id, id, update), 'Email')
        return null
      },

      async destroy(id) {
        if (uuidsOnly([id]).length === 0) throw new SetError('notFound')
        await storeCall(() => ctx.store.delete(ctx.account.id, id), 'Email')
      },
    })
  },
}

export const emailImport: MethodDef = {
  capability: MAIL,
  async handler(args, ctx) {
    const accountId = accountOf(args, ctx)
    const emails = args.emails
    if (!emails || typeof emails !== 'object' || Array.isArray(emails)) {
      throw invalidArguments('emails must be an object')
    }
    if (Object.keys(emails).length > ctx.limits.maxObjectsInSet)
      throw new MethodError('requestTooLarge')
    const oldState = await currentState(ctx, 'Email')
    if (args.ifInState !== undefined && args.ifInState !== null && args.ifInState !== oldState) {
      throw new MethodError('stateMismatch')
    }
    const created: Record<string, unknown> = {}
    const notCreated: Record<string, unknown> = {}
    for (const [cid, raw] of Object.entries(emails as Record<string, Record<string, unknown>>)) {
      try {
        if (!raw || typeof raw !== 'object') throw invalidProps([])
        const bad = Object.keys(raw).filter(
          (k) => !['blobId', 'mailboxIds', 'keywords', 'receivedAt'].includes(k),
        )
        if (bad.length) throw invalidProps(bad)
        if (typeof raw.blobId !== 'string') throw invalidProps(['blobId'])
        const boxes = mailboxIds(ctx, raw.mailboxIds)
        const kws = keywords(raw.keywords)
        const receivedAt = date(raw.receivedAt, 'receivedAt')
        const data = await readBlob(ctx.db, ctx.blobs, accountId, raw.blobId)
        if (!data) throw new SetError('blobNotFound')
        const m = await storeCall(
          () =>
            ctx.store.deliver(accountId, data, {
              mailboxIds: boxes,
              keywords: kws,
              receivedAt,
              enforceQuota: true,
            }),
          'Email',
        )
        created[cid] = { id: m.id, blobId: m.blobId, threadId: m.threadId, size: m.size }
        ctx.createdIds.set(cid, m.id)
      } catch (err) {
        if (err instanceof SetError) notCreated[cid] = err.toJSON()
        else {
          ctx.logger.error('jmap import failed', { error: String(err) })
          notCreated[cid] = { type: 'serverFail' }
        }
      }
    }
    return {
      accountId,
      oldState,
      newState: await currentState(ctx, 'Email'),
      created: Object.keys(created).length ? created : null,
      notCreated: Object.keys(notCreated).length ? notCreated : null,
    }
  },
}
