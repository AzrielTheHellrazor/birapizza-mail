import { randomUUID } from 'node:crypto'
import type { MailRule, RuleCondition } from './rule-types.js'

/** What the matching rules decided for one message. */
export interface RuleOutcome {
  /** Mailbox name, path or id of the last matching move action. */
  mailbox: string | null
  keywords: string[]
  junk: boolean
  discard: boolean
  forwardTo: string[]
  /** Ids of the rules that matched, in order. */
  matched: string[]
}

/** The parts of a message rules look at. */
export interface RuleMessage {
  from: string[]
  to: string[]
  cc: string[]
  subject: string
  size: number
  /** Lowercased header name -> unfolded values. */
  headers: Map<string, string[]>
}

/** Gives every rule an id, keeping the ones it has. */
export function withIds(rules: (Omit<MailRule, 'id'> & { id?: string })[]): MailRule[] {
  return rules.map((r) => ({ ...r, id: r.id ?? randomUUID().slice(0, 8) }))
}

/** Header block of a raw message as name -> values (unfolded, first 256 KiB). */
export function headerMap(raw: Buffer): Map<string, string[]> {
  const text = raw.subarray(0, Math.min(raw.length, 256 * 1024)).toString('utf8')
  const end = text.search(/\r?\n\r?\n/)
  const block = (end < 0 ? text : text.slice(0, end)).replace(/\r?\n[ \t]+/g, ' ')
  const out = new Map<string, string[]>()
  for (const line of block.split(/\r?\n/)) {
    const i = line.indexOf(':')
    if (i <= 0) continue
    const name = line.slice(0, i).trim().toLowerCase()
    out.set(name, [...(out.get(name) ?? []), line.slice(i + 1).trim()])
  }
  return out
}

function values(c: RuleCondition, m: RuleMessage): string[] {
  switch (c.field) {
    case 'from':
      return m.from
    case 'to':
      return m.to
    case 'cc':
      return m.cc
    case 'subject':
      return [m.subject]
    case 'list_id':
      return m.headers.get('list-id') ?? []
    case 'header':
      return m.headers.get((c.header ?? '').toLowerCase()) ?? []
    default:
      return []
  }
}

export function conditionMatches(c: RuleCondition, m: RuleMessage): boolean {
  if (c.field === 'size') {
    const n = Number(c.value)
    return c.op === 'gt' ? m.size > n : c.op === 'lt' ? m.size < n : false
  }
  const vs = values(c, m).map((v) => v.toLowerCase())
  if (c.op === 'exists') return vs.length > 0
  const want = String(c.value ?? '').toLowerCase()
  const test = (v: string) => {
    switch (c.op) {
      case 'contains':
        return v.includes(want)
      case 'equals':
        return v === want
      case 'starts_with':
        return v.startsWith(want)
      case 'ends_with':
        return v.endsWith(want)
      default:
        return false
    }
  }
  // Negations hold when no value matches (also when the field is absent).
  if (c.op === 'not_contains') return !vs.some((v) => v.includes(want))
  if (c.op === 'not_equals') return !vs.some((v) => v === want)
  return vs.some(test)
}

/** Runs the rules in order; later moves win, keywords and forward targets add up. */
export function evaluateRules(rules: MailRule[], m: RuleMessage): RuleOutcome {
  const out: RuleOutcome = {
    mailbox: null,
    keywords: [],
    junk: false,
    discard: false,
    forwardTo: [],
    matched: [],
  }
  for (const rule of rules) {
    if (!rule.enabled) continue
    const hits = rule.conditions.map((c) => conditionMatches(c, m))
    const ok =
      rule.conditions.length === 0 ||
      (rule.match === 'any' ? hits.some(Boolean) : hits.every(Boolean))
    if (!ok) continue
    out.matched.push(rule.id)
    for (const a of rule.actions) {
      if (a.type === 'move') out.mailbox = a.mailbox
      else if (a.type === 'mark_read') out.keywords.push('$seen')
      else if (a.type === 'flag') out.keywords.push('$flagged')
      else if (a.type === 'add_keyword') out.keywords.push(a.keyword.toLowerCase())
      else if (a.type === 'junk') out.junk = true
      else if (a.type === 'discard') out.discard = true
      else if (a.type === 'forward') out.forwardTo.push(...a.to.map((x) => x.toLowerCase()))
    }
    if (rule.stop) break
  }
  out.keywords = [...new Set(out.keywords)]
  out.forwardTo = [...new Set(out.forwardTo)]
  return out
}
