import addressparser from 'nodemailer/lib/addressparser'

/**
 * MIME structure of a raw message with byte offsets, for IMAP FETCH: BODYSTRUCTURE, ENVELOPE
 * and BODY[section]. Header values are kept as they are on the wire (IMAP returns them
 * undecoded); only folding is removed.
 */
export interface MimePart {
  /** Offsets into the raw buffer. The header ends where the body starts. */
  start: number
  bodyStart: number
  end: number
  headers: [name: string, value: string][]
  type: string
  subtype: string
  params: [string, string][]
  /** Children of a multipart. */
  parts: MimePart[]
  /** The encapsulated message of a message/rfc822 part. */
  message: MimePart | null
}

const MAX_DEPTH = 20
const MAX_PARTS = 1000

export function parseMime(raw: Buffer): MimePart {
  const counter = { n: 0 }
  return parsePart(raw, 0, raw.length, 'text/plain', 0, counter)
}

function findHeaderEnd(
  raw: Buffer,
  start: number,
  end: number,
): { headerEnd: number; bodyStart: number } {
  // A part may start with its blank line directly (no headers).
  if (raw[start] === 0x0a) return { headerEnd: start, bodyStart: start + 1 }
  if (raw[start] === 0x0d && raw[start + 1] === 0x0a)
    return { headerEnd: start, bodyStart: start + 2 }
  for (let i = start; i < end; i++) {
    if (raw[i] !== 0x0a) continue
    if (raw[i + 1] === 0x0a && i + 1 < end) return { headerEnd: i + 1, bodyStart: i + 2 }
    if (raw[i + 1] === 0x0d && raw[i + 2] === 0x0a && i + 2 < end) {
      return { headerEnd: i + 1, bodyStart: i + 3 }
    }
  }
  return { headerEnd: end, bodyStart: end }
}

export function parseHeaders(text: string): [string, string][] {
  const out: [string, string][] = []
  for (const line of text.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && out.length > 0) {
      const last = out[out.length - 1] as [string, string]
      last[1] += ` ${line.trim()}`
      continue
    }
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    out.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()])
  }
  return out
}

export function header(part: Pick<MimePart, 'headers'>, name: string): string | null {
  const n = name.toLowerCase()
  for (const [k, v] of part.headers) if (k.toLowerCase() === n) return v
  return null
}

/** `type/subtype; a=b; c="d e"` → parts. Unparseable values fall back to the default type. */
export function parseContentType(
  value: string | null,
  fallback: string,
): { type: string; subtype: string; params: [string, string][] } {
  const [main = '', ...rest] = splitParams(value ?? fallback)
  const m = /^([^/\s]+)\/([^/\s;]+)$/.exec(main.trim())
  const [type, subtype] = m
    ? [m[1] as string, m[2] as string]
    : (fallback.split('/') as [string, string])
  return { type: type.toLowerCase(), subtype: subtype.toLowerCase(), params: rest.flatMap(param) }
}

/** Splits on `;` outside quotes. */
export function splitParams(value: string): string[] {
  const out: string[] = []
  let cur = ''
  let quoted = false
  for (let i = 0; i < value.length; i++) {
    const ch = value[i] as string
    if (ch === '\\' && quoted) {
      cur += ch + (value[i + 1] ?? '')
      i++
    } else if (ch === '"') {
      quoted = !quoted
      cur += ch
    } else if (ch === ';' && !quoted) {
      out.push(cur)
      cur = ''
    } else cur += ch
  }
  out.push(cur)
  return out.map((s) => s.trim()).filter((s, i) => i === 0 || s.length > 0)
}

function param(p: string): [string, string][] {
  const eq = p.indexOf('=')
  if (eq <= 0) return []
  const name = p.slice(0, eq).trim().toLowerCase()
  let v = p.slice(eq + 1).trim()
  if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
    v = v.slice(1, -1).replace(/\\(.)/g, '$1')
  }
  return [[name, v]]
}

function parsePart(
  raw: Buffer,
  start: number,
  end: number,
  defaultType: string,
  depth: number,
  counter: { n: number },
): MimePart {
  counter.n++
  const { headerEnd, bodyStart } = findHeaderEnd(raw, start, end)
  const headers = parseHeaders(raw.toString('latin1', start, headerEnd))
  const ct = parseContentType(header({ headers }, 'content-type'), defaultType)
  const part: MimePart = {
    start,
    bodyStart,
    end,
    headers,
    type: ct.type,
    subtype: ct.subtype,
    params: ct.params,
    parts: [],
    message: null,
  }
  if (depth >= MAX_DEPTH || counter.n >= MAX_PARTS) return part

  if (part.type === 'multipart') {
    const boundary = ct.params.find(([k]) => k === 'boundary')?.[1]
    if (!boundary) return part
    const childDefault = part.subtype === 'digest' ? 'message/rfc822' : 'text/plain'
    for (const [s, e] of splitMultipart(raw, bodyStart, end, boundary)) {
      part.parts.push(parsePart(raw, s, e, childDefault, depth + 1, counter))
    }
    // A multipart with no parts is treated as a single empty text part by clients anyway.
  } else if (part.type === 'message' && (part.subtype === 'rfc822' || part.subtype === 'global')) {
    part.message = parsePart(raw, bodyStart, end, 'text/plain', depth + 1, counter)
  }
  return part
}

/** Byte ranges of the body parts between `--boundary` delimiter lines (RFC 2046 5.1.1). */
function splitMultipart(
  raw: Buffer,
  start: number,
  end: number,
  boundary: string,
): [number, number][] {
  const delim = Buffer.from(`--${boundary}`, 'latin1')
  const ranges: [number, number][] = []
  let partStart = -1
  let pos = start
  while (pos < end) {
    const idx = raw.indexOf(delim, pos)
    if (idx === -1 || idx >= end) break
    const atLineStart = idx === start || raw[idx - 1] === 0x0a
    const after = idx + delim.length
    if (!atLineStart) {
      pos = after
      continue
    }
    const closing = raw[after] === 0x2d && raw[after + 1] === 0x2d
    // The line break before the delimiter belongs to the delimiter.
    let partEnd = idx
    if (partEnd > start && raw[partEnd - 1] === 0x0a) partEnd--
    if (partEnd > start && raw[partEnd - 1] === 0x0d) partEnd--
    if (partStart !== -1) ranges.push([partStart, Math.max(partStart, partEnd)])
    if (closing) return ranges
    // Skip the rest of the delimiter line (transport padding) and its line break.
    let lineEnd = raw.indexOf(0x0a, after)
    if (lineEnd === -1 || lineEnd >= end) lineEnd = end - 1
    partStart = lineEnd + 1
    pos = partStart
  }
  // Missing closing delimiter: the last part runs to the end.
  if (partStart !== -1 && partStart <= end) ranges.push([partStart, end])
  return ranges
}

/**
 * The part a section number points to (RFC 3501 6.4.5): `1`, `1.2`, ... Inside a
 * message/rfc822 part, numbers continue with the encapsulated message's parts.
 */
export function findPart(root: MimePart, path: number[]): MimePart | null {
  let cur: MimePart = root
  for (const n of path) {
    const container: MimePart = cur.message ?? cur
    if (container.type === 'multipart') {
      const next = container.parts[n - 1]
      if (!next) return null
      cur = next
    } else {
      // A non-multipart has exactly one part, numbered 1: itself.
      if (n !== 1) return null
      cur = container
    }
  }
  return cur
}

// ------------------------------------------------------------------- IMAP rendering

/** A value of an IMAP response, rendered by `renderValue`. */
export type ImapValue =
  | null
  | number
  | string
  | Buffer
  | { atom: string }
  | { literal: Buffer }
  | { adjacent: ImapValue[] }
  | ImapValue[]

export const atom = (s: string): ImapValue => ({ atom: s })

/** Quoted string, or a literal when the text can't be quoted (8-bit, CR/LF, long). */
export function renderString(s: string | Buffer): string | Buffer {
  const buf = typeof s === 'string' ? Buffer.from(s, 'utf8') : s
  const quotable =
    buf.length <= 1000 && !buf.some((b) => b === 0x0d || b === 0x0a || b === 0 || b > 0x7e)
  if (quotable) return `"${buf.toString('latin1').replace(/(["\\])/g, '\\$1')}"`
  return Buffer.concat([Buffer.from(`{${buf.length}}\r\n`), buf])
}

export function renderValue(v: ImapValue): Buffer {
  const chunks: Buffer[] = []
  const walk = (x: ImapValue) => {
    if (x === null) chunks.push(Buffer.from('NIL'))
    else if (typeof x === 'number') chunks.push(Buffer.from(String(x)))
    else if (typeof x === 'string' || Buffer.isBuffer(x)) {
      const r = renderString(x)
      chunks.push(typeof r === 'string' ? Buffer.from(r, 'latin1') : r)
    } else if (Array.isArray(x)) {
      chunks.push(Buffer.from('('))
      x.forEach((y, i) => {
        if (i > 0) chunks.push(Buffer.from(' '))
        walk(y)
      })
      chunks.push(Buffer.from(')'))
    } else if ('adjacent' in x) {
      // A list without separators: address lists (RFC 3501 `"(" 1*address ")"`).
      chunks.push(Buffer.from('('))
      for (const y of x.adjacent) walk(y)
      chunks.push(Buffer.from(')'))
    } else if ('atom' in x) chunks.push(Buffer.from(x.atom, 'latin1'))
    else chunks.push(Buffer.from(`{${x.literal.length}}\r\n`), x.literal)
  }
  walk(v)
  return Buffer.concat(chunks)
}

const headerBytes = (raw: Buffer, p: MimePart) => raw.subarray(p.start, p.bodyStart)
const nstring = (s: string | null): ImapValue =>
  s === null || s === '' ? null : Buffer.from(s, 'latin1')

function addresses(value: string | null): ImapValue {
  if (!value) return null
  const out: ImapValue[] = []
  const one = (name: string, address: string) => {
    const at = address.lastIndexOf('@')
    out.push([
      nstring(name || null),
      null,
      nstring(at === -1 ? address : address.slice(0, at)),
      nstring(at === -1 ? null : address.slice(at + 1)),
    ])
  }
  for (const a of addressparser(value)) {
    if ('group' in a && a.group) {
      // Group syntax (RFC 3501 7.4.2): start marker with the name, members, end marker.
      out.push([null, null, nstring(a.name || ''), null])
      for (const m of a.group) if (m.address) one(m.name, m.address)
      out.push([null, null, null, null])
    } else if ('address' in a && a.address) one(a.name, a.address)
  }
  return out.length ? { adjacent: out } : null
}

export function envelope(part: MimePart): ImapValue {
  const h = (n: string) => header(part, n)
  const from = h('from')
  return [
    nstring(h('date')),
    nstring(h('subject')),
    addresses(from),
    addresses(h('sender') ?? from),
    addresses(h('reply-to') ?? from),
    addresses(h('to')),
    addresses(h('cc')),
    addresses(h('bcc')),
    nstring(h('in-reply-to')),
    nstring(h('message-id')),
  ]
}

function paramList(params: [string, string][]): ImapValue {
  if (params.length === 0) return null
  return params.flatMap(([k, v]) => [Buffer.from(k.toUpperCase()), Buffer.from(v, 'latin1')])
}

function disposition(part: MimePart): ImapValue {
  const v = header(part, 'content-disposition')
  if (!v) return null
  const [main = '', ...rest] = splitParams(v)
  return [Buffer.from(main.trim().toLowerCase() || 'attachment'), paramList(rest.flatMap(param))]
}

function countLines(raw: Buffer, start: number, end: number): number {
  if (end <= start) return 0
  let n = 0
  for (let i = start; i < end; i++) if (raw[i] === 0x0a) n++
  return raw[end - 1] === 0x0a ? n : n + 1
}

/** BODYSTRUCTURE (extensible = true) or BODY (false) of a part (RFC 3501 7.4.2). */
export function bodyStructure(raw: Buffer, part: MimePart, extensible: boolean): ImapValue {
  if (part.type === 'multipart') {
    const children: ImapValue[] = part.parts.length
      ? part.parts.map((p) => bodyStructure(raw, p, extensible))
      : [bodyStructure(raw, { ...part, type: 'text', subtype: 'plain', params: [] }, extensible)]
    const out: ImapValue[] = [...children, Buffer.from(part.subtype.toUpperCase())]
    if (extensible) {
      out.push(
        paramList(part.params),
        disposition(part),
        nstring(header(part, 'content-language')),
        nstring(header(part, 'content-location')),
      )
    }
    return out
  }
  const size = part.end - part.bodyStart
  const out: ImapValue[] = [
    Buffer.from(part.type.toUpperCase()),
    Buffer.from(part.subtype.toUpperCase()),
    paramList(part.params),
    nstring(header(part, 'content-id')),
    nstring(header(part, 'content-description')),
    Buffer.from((header(part, 'content-transfer-encoding') ?? '7bit').toUpperCase()),
    size,
  ]
  if (part.message) {
    out.push(envelope(part.message), bodyStructure(raw, part.message, extensible))
    out.push(countLines(raw, part.bodyStart, part.end))
  } else if (part.type === 'text') {
    out.push(countLines(raw, part.bodyStart, part.end))
  }
  if (extensible) {
    out.push(
      nstring(header(part, 'content-md5')),
      disposition(part),
      nstring(header(part, 'content-language')),
      nstring(header(part, 'content-location')),
    )
  }
  return out
}

/** A parsed BODY[...] section spec. */
export interface Section {
  path: number[]
  /** '' (whole part), HEADER, HEADER.FIELDS, HEADER.FIELDS.NOT, TEXT or MIME. */
  kind: '' | 'HEADER' | 'HEADER.FIELDS' | 'HEADER.FIELDS.NOT' | 'TEXT' | 'MIME'
  fields: string[]
}

/** Bytes of a section, or null if the part does not exist (returned as an empty string). */
export function sectionBytes(raw: Buffer, root: MimePart, s: Section): Buffer | null {
  if (s.path.length === 0 && s.kind === '') return raw
  const part = s.path.length ? findPart(root, s.path) : root
  if (!part) return null
  switch (s.kind) {
    case '':
      // BODY[1] of a non-multipart top-level message is its body.
      return raw.subarray(part.bodyStart, part.end)
    case 'MIME':
      return headerBytes(raw, part)
    case 'HEADER':
    case 'HEADER.FIELDS':
    case 'HEADER.FIELDS.NOT':
    case 'TEXT': {
      // On a numbered part these refer to the encapsulated message (message/rfc822).
      const msg = s.path.length ? part.message : root
      if (!msg) return null
      if (s.kind === 'TEXT') return raw.subarray(msg.bodyStart, msg.end)
      const head = headerBytes(raw, msg)
      if (s.kind === 'HEADER') return head
      return filterHeaderFields(head, s.fields, s.kind === 'HEADER.FIELDS.NOT')
    }
  }
}

/** Header lines whose names are (or are not) in `fields`, plus the blank line. */
export function filterHeaderFields(head: Buffer, fields: string[], not: boolean): Buffer {
  const want = new Set(fields.map((f) => f.toLowerCase()))
  const text = head.toString('latin1')
  const lines = text.split(/(?<=\n)/)
  let out = ''
  let keep = false
  for (const line of lines) {
    if (line === '\r\n' || line === '\n') break
    if (/^[ \t]/.test(line)) {
      if (keep) out += line
      continue
    }
    const name = line
      .slice(0, Math.max(0, line.indexOf(':')))
      .trim()
      .toLowerCase()
    keep = name !== '' && want.has(name) !== not
    if (keep) out += line
  }
  return Buffer.from(`${out}\r\n`, 'latin1')
}
