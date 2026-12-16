import { and, eq, inArray } from 'drizzle-orm'
import { messages } from '../../db/schema.js'
import { accountOf, idList } from '../args.js'
import { MethodError } from '../errors.js'
import { MAIL, type MethodDef } from '../types.js'
import { uuidsOnly } from './mailbox.js'

const MAX_TERMS = 20
const MAX_DEPTH = 10

/** Search words of the filter's `text`, `subject` and `body` conditions (any operator). */
export function searchTerms(filter: unknown, depth = 0): string[] {
  if (!filter || typeof filter !== 'object' || Array.isArray(filter) || depth > MAX_DEPTH) return []
  const f = filter as Record<string, unknown>
  // Words under NOT must not be highlighted.
  if (f.operator === 'NOT') return []
  if (Array.isArray(f.conditions)) return f.conditions.flatMap((c) => searchTerms(c, depth + 1))
  const words: string[] = []
  for (const key of ['text', 'subject', 'body']) {
    const v = f[key]
    if (typeof v === 'string') words.push(...v.split(/\s+/).filter((w) => w.length > 0))
  }
  return [...new Set(words.map((w) => w.toLocaleLowerCase('tr')))].slice(0, MAX_TERMS)
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * `text` HTML-escaped with each search word wrapped in `<mark>`, or null when no word occurs
 * (RFC 8621 section 5.1).
 */
export function highlight(text: string, terms: string[]): string | null {
  if (!text || terms.length === 0) return null
  const re = new RegExp(`(${terms.map(escapeRegex).join('|')})`, 'giu')
  const parts = text.split(re)
  if (parts.length === 1) return null
  return parts
    .map((p, i) => (i % 2 === 1 ? `<mark>${escapeHtml(p)}</mark>` : escapeHtml(p)))
    .join('')
}

/** SearchSnippet/get: highlighted subject and preview of found emails (web clients' search). */
export const searchSnippetGet: MethodDef = {
  capability: MAIL,
  async handler(args, ctx) {
    const accountId = accountOf(args, ctx)
    const ids = [...new Set(idList(args.emailIds, 'emailIds'))]
    if (ids.length > ctx.limits.maxObjectsInGet) throw new MethodError('requestTooLarge')
    const terms = searchTerms(args.filter)
    const valid = uuidsOnly(ids)
    const rows = valid.length
      ? await ctx.db
          .select({ id: messages.id, subject: messages.subject, preview: messages.preview })
          .from(messages)
          .where(and(eq(messages.accountId, accountId), inArray(messages.id, valid)))
      : []
    const byId = new Map(rows.map((r) => [r.id, r]))
    return {
      accountId,
      list: ids
        .filter((id) => byId.has(id))
        .map((id) => {
          const r = byId.get(id)
          return {
            emailId: id,
            subject: highlight(r?.subject ?? '', terms),
            preview: highlight(r?.preview ?? '', terms),
          }
        }),
      notFound: ids.filter((id) => !byId.has(id)),
    }
  },
}
