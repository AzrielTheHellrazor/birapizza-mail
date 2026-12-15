import libmime from 'libmime'
import addressparser from 'nodemailer/lib/addressparser/index.js'
import { utcDate } from './args.js'
import { type RawHeader, unfold } from './mime.js'

export interface EmailAddress {
  name: string | null
  email: string
}

export interface EmailAddressGroup {
  name: string | null
  addresses: EmailAddress[]
}

const FORMS = [
  'Raw',
  'Text',
  'Addresses',
  'GroupedAddresses',
  'MessageIds',
  'Date',
  'URLs',
] as const
export type HeaderForm = (typeof FORMS)[number]

/** `header:List-Id:asText:all` → name, form, all. Returns null for anything else. */
export function parseHeaderProperty(
  prop: string,
): { name: string; form: HeaderForm; all: boolean } | null {
  const m = /^header:([!-9;-~]+?)(?::as([A-Za-z]+))?(:all)?$/.exec(prop)
  if (!m) return null
  const form = (m[2] ?? 'Raw') as HeaderForm
  if (!FORMS.includes(form)) return null
  return { name: m[1] as string, form, all: Boolean(m[3]) }
}

const decodeText = (raw: string) => libmime.decodeWords(unfold(raw)).replace(/\s+/g, ' ').trim()

type Parsed = { name?: string; address?: string; group?: Parsed[] }

function toAddress(a: Parsed): EmailAddress | null {
  if (!a.address) return null
  return { name: a.name ? libmime.decodeWords(a.name) : null, email: a.address }
}

export function asGroupedAddresses(raw: string): EmailAddressGroup[] {
  const parsed = addressparser(unfold(raw)) as Parsed[]
  const out: EmailAddressGroup[] = []
  for (const item of parsed) {
    if (item.group) {
      out.push({
        name: item.name ? libmime.decodeWords(item.name) : null,
        addresses: item.group.map(toAddress).filter((a): a is EmailAddress => a !== null),
      })
      continue
    }
    const a = toAddress(item)
    if (!a) continue
    const last = out[out.length - 1]
    if (last && last.name === null) last.addresses.push(a)
    else out.push({ name: null, addresses: [a] })
  }
  return out
}

export function asAddresses(raw: string): EmailAddress[] {
  return asGroupedAddresses(raw).flatMap((g) => g.addresses)
}

export function asMessageIds(raw: string): string[] | null {
  const ids = unfold(raw).match(/<[^<>\s]+>/g)
  return ids ? ids.map((s) => s.slice(1, -1)) : null
}

export function asDate(raw: string): string | null {
  const d = new Date(unfold(raw).replace(/\s*\([^)]*\)\s*$/, ''))
  return Number.isNaN(d.getTime()) ? null : utcDate(d)
}

export function asURLs(raw: string): string[] | null {
  const urls = unfold(raw).match(/<[^<>]+>/g)
  return urls ? urls.map((s) => s.slice(1, -1)) : null
}

function convert(raw: string, form: HeaderForm): unknown {
  switch (form) {
    case 'Raw':
      return raw
    case 'Text':
      return decodeText(raw)
    case 'Addresses':
      return asAddresses(raw)
    case 'GroupedAddresses':
      return asGroupedAddresses(raw)
    case 'MessageIds':
      return asMessageIds(raw)
    case 'Date':
      return asDate(raw)
    case 'URLs':
      return asURLs(raw)
  }
}

/** Value of a `header:` property for the given header list (RFC 8621 section 4.1.3). */
export function headerProperty(headers: RawHeader[], prop: string): unknown {
  const spec = parseHeaderProperty(prop)
  if (!spec) return null
  const lower = spec.name.toLowerCase()
  const values = headers.filter((h) => h.name.toLowerCase() === lower).map((h) => h.value)
  if (spec.all) return values.map((v) => convert(v, spec.form))
  const last = values[values.length - 1]
  return last === undefined ? null : convert(last, spec.form)
}
