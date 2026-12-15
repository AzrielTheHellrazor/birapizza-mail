import libmime from 'libmime'
import { decode as decodeCharset } from 'libmime/lib/charset.js'

/** One header field as it appears in the message: name as written, raw value (unfolded later). */
export interface RawHeader {
  name: string
  value: string
}

/** A MIME part with the fields of JMAP's EmailBodyPart (RFC 8621 section 4.1.4). */
export interface MimePart {
  /** Dotted path like `1.2`; null for multipart containers. */
  partId: string | null
  headers: RawHeader[]
  type: string
  charset: string | null
  disposition: string | null
  name: string | null
  cid: string | null
  language: string[] | null
  location: string | null
  /** Encoded body bytes (before transfer decoding). Empty for multiparts. */
  body: Buffer
  transferEncoding: string
  subParts: MimePart[] | null
}

const MAX_DEPTH = 20
const MAX_PARTS = 1000

function splitHeaderBody(raw: Buffer): { head: string; body: Buffer } {
  const crlf = raw.indexOf('\r\n\r\n')
  const lf = raw.indexOf('\n\n')
  if (crlf !== -1 && (lf === -1 || crlf <= lf)) {
    return { head: raw.subarray(0, crlf).toString('latin1'), body: raw.subarray(crlf + 4) }
  }
  if (lf !== -1) return { head: raw.subarray(0, lf).toString('latin1'), body: raw.subarray(lf + 2) }
  // Only headers, or only a body when it does not start with a header line.
  const text = raw.toString('latin1')
  return /^[!-9;-~]+:/.test(text) ? { head: text, body: Buffer.alloc(0) } : { head: '', body: raw }
}

/** Header fields in order. Values keep their folding whitespace (CRLF removed, as JMAP Raw form wants it). */
export function parseHeaders(head: string): RawHeader[] {
  const out: RawHeader[] = []
  for (const line of head.split(/\r?\n/)) {
    const last = out[out.length - 1]
    if (/^[ \t]/.test(line) && last) {
      last.value += `\r\n${line}`
      continue
    }
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    out.push({ name: line.slice(0, colon), value: line.slice(colon + 1) })
  }
  // Header bytes are 8-bit; reinterpret as UTF-8 so raw UTF-8 headers (RFC 6532) survive.
  return out.map((h) => ({
    name: h.name,
    value: Buffer.from(h.value, 'latin1').toString('utf8'),
  }))
}

export function headerValue(headers: RawHeader[], name: string): string | null {
  const lower = name.toLowerCase()
  for (let i = headers.length - 1; i >= 0; i--) {
    const h = headers[i]
    if (h && h.name.toLowerCase() === lower) return h.value
  }
  return null
}

function unfold(value: string): string {
  return value.replace(/\r?\n(?=[ \t])/g, '').trim()
}

function splitMultipart(body: Buffer, boundary: string): Buffer[] {
  const text = body.toString('latin1')
  const delim = `--${boundary}`
  const parts: Buffer[] = []
  let pos = 0
  let start = -1
  for (;;) {
    let idx = text.indexOf(delim, pos)
    // The delimiter must start a line.
    while (idx > 0 && text[idx - 1] !== '\n') idx = text.indexOf(delim, idx + 1)
    if (idx === -1) {
      if (start !== -1) parts.push(body.subarray(start))
      break
    }
    if (start !== -1) {
      let end = idx
      if (text[end - 1] === '\n') end--
      if (text[end - 1] === '\r') end--
      parts.push(body.subarray(start, Math.max(start, end)))
    }
    const after = idx + delim.length
    if (text.startsWith('--', after)) break
    const eol = text.indexOf('\n', after)
    if (eol === -1) break
    start = eol + 1
    pos = start
  }
  return parts
}

/** Parses a message (or a message/rfc822 part body) into its MIME tree. */
export function parseMime(raw: Buffer): MimePart {
  let count = 0
  const walk = (data: Buffer, partId: string, depth: number, defaultType: string): MimePart => {
    count++
    const { head, body } = splitHeaderBody(data)
    const headers = parseHeaders(head)
    const ctRaw = headerValue(headers, 'content-type')
    const ct = ctRaw ? libmime.parseHeaderValue(unfold(ctRaw)) : null
    let type = (ct?.value || defaultType).toLowerCase()
    if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(type)) type = 'text/plain'
    const params = (ct?.params ?? {}) as Record<string, string>
    const cdRaw = headerValue(headers, 'content-disposition')
    const cd = cdRaw ? libmime.parseHeaderValue(unfold(cdRaw)) : null
    const cdParams = (cd?.params ?? {}) as Record<string, string>
    const rawName = cdParams.filename ?? params.name ?? null
    const cid = headerValue(headers, 'content-id')
    const lang = headerValue(headers, 'content-language')
    const loc = headerValue(headers, 'content-location')
    const part: MimePart = {
      partId,
      headers,
      type,
      charset: params.charset
        ? params.charset.toLowerCase()
        : type.startsWith('text/')
          ? 'us-ascii'
          : null,
      disposition: cd?.value ? cd.value.toLowerCase() : null,
      name: rawName ? libmime.decodeWords(rawName) : null,
      cid: cid ? unfold(cid).replace(/^<|>$/g, '') : null,
      language: lang
        ? unfold(lang)
            .split(/\s*,\s*/)
            .filter(Boolean)
        : null,
      location: loc ? unfold(loc) : null,
      body,
      transferEncoding: (
        unfold(headerValue(headers, 'content-transfer-encoding') ?? '7bit') || '7bit'
      ).toLowerCase(),
      subParts: null,
    }
    if (type.startsWith('multipart/') && params.boundary && depth < MAX_DEPTH) {
      const childDefault = type === 'multipart/digest' ? 'message/rfc822' : 'text/plain'
      part.partId = null
      part.charset = null
      part.subParts = []
      for (const [i, chunk] of splitMultipart(body, params.boundary).entries()) {
        if (count >= MAX_PARTS) break
        part.subParts.push(
          walk(chunk, partId ? `${partId}.${i + 1}` : String(i + 1), depth + 1, childDefault),
        )
      }
      part.body = Buffer.alloc(0)
    }
    return part
  }
  return walk(raw, '', 0, 'text/plain')
}

/** Assigns leaf part ids depth-first (1, 2, 3, ...) so they are short and stable. */
export function numberParts(root: MimePart): Map<string, MimePart> {
  const byId = new Map<string, MimePart>()
  let n = 0
  const visit = (p: MimePart) => {
    if (p.subParts) {
      p.partId = null
      for (const c of p.subParts) visit(c)
    } else {
      n++
      p.partId = String(n)
      byId.set(p.partId, p)
    }
  }
  visit(root)
  return byId
}

function decodeQp(input: Buffer): Buffer {
  const s = input.toString('latin1').replace(/=\r?\n/g, '')
  const out: number[] = []
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c === 0x3d && /^[0-9a-fA-F]{2}$/.test(s.slice(i + 1, i + 3))) {
      out.push(Number.parseInt(s.slice(i + 1, i + 3), 16))
      i += 2
    } else {
      out.push(c & 0xff)
    }
  }
  return Buffer.from(out)
}

/** Body bytes with the transfer encoding removed. */
export function decodedContent(part: MimePart): Buffer {
  switch (part.transferEncoding) {
    case 'base64':
      return Buffer.from(part.body.toString('latin1').replace(/[^A-Za-z0-9+/=]/g, ''), 'base64')
    case 'quoted-printable':
      return decodeQp(part.body)
    default:
      return part.body
  }
}

/** Text of a text part in UTF-8; `problem` when the charset is unknown or bytes were invalid. */
export function decodedText(part: MimePart): { text: string; problem: boolean } {
  const bytes = decodedContent(part)
  const charset = (part.charset ?? 'utf-8').toLowerCase()
  let text: string
  let problem = false
  try {
    text = ['us-ascii', 'utf-8', 'utf8', 'ascii'].includes(charset)
      ? bytes.toString('utf8')
      : decodeCharset(bytes, charset)
  } catch {
    text = bytes.toString('utf8')
    problem = true
  }
  if (text.includes('�') && !bytes.toString('latin1').includes('�')) problem = true
  const ct = headerValue(part.headers, 'content-type')
  if (part.type === 'text/plain' && ct && /format\s*=\s*"?flowed/i.test(ct)) {
    text = libmime.decodeFlowed(text, /delsp\s*=\s*"?yes/i.test(ct))
  }
  return { text: text.replace(/\r\n/g, '\n'), problem }
}

const INLINE_MEDIA = /^(image|audio|video)\//

/**
 * RFC 8621 section 4.1.4 parseStructure: which leaf parts are the text body, the HTML body and
 * the attachments.
 */
export function bodyParts(root: MimePart): {
  textBody: MimePart[]
  htmlBody: MimePart[]
  attachments: MimePart[]
} {
  const textBody: MimePart[] = []
  const htmlBody: MimePart[] = []
  const attachments: MimePart[] = []

  const isInlineMediaType = (t: string) => INLINE_MEDIA.test(t)

  const parse = (
    parts: MimePart[],
    multipartType: string,
    inAlternative: boolean,
    htmlB: MimePart[] | null,
    textB: MimePart[] | null,
  ) => {
    const textLength = textB ? textB.length : -1
    const htmlLength = htmlB ? htmlB.length : -1
    for (const [i, part] of parts.entries()) {
      const isMultipart = part.type.startsWith('multipart/')
      const isInline =
        part.disposition !== 'attachment' &&
        (part.type === 'text/plain' || part.type === 'text/html' || isInlineMediaType(part.type)) &&
        (i === 0 || (multipartType !== 'related' && (isInlineMediaType(part.type) || !part.name)))
      if (isMultipart) {
        const sub = part.type.split('/')[1] ?? ''
        parse(part.subParts ?? [], sub, inAlternative || sub === 'alternative', htmlB, textB)
      } else if (isInline) {
        if (multipartType === 'alternative') {
          if (part.type === 'text/plain') textB?.push(part)
          else if (part.type === 'text/html') htmlB?.push(part)
          else attachments.push(part)
          continue
        }
        if (inAlternative) {
          if (part.type === 'text/plain') htmlB = null
          if (part.type === 'text/html') textB = null
        }
        textB?.push(part)
        htmlB?.push(part)
        if ((!textB || !htmlB) && isInlineMediaType(part.type)) attachments.push(part)
      } else {
        attachments.push(part)
      }
    }
    if (multipartType === 'alternative' && textB && htmlB) {
      // Fill a missing alternative with the other one.
      if (textLength === textB.length && htmlLength !== htmlB.length) {
        textB.push(...htmlB.slice(htmlLength))
      }
      if (htmlLength === htmlB.length && textLength !== textB.length) {
        htmlB.push(...textB.slice(textLength))
      }
    }
  }

  if (root.subParts) {
    const sub = root.type.split('/')[1] ?? ''
    parse(root.subParts, sub, sub === 'alternative', htmlBody, textBody)
  } else {
    parse([root], 'mixed', false, htmlBody, textBody)
  }
  return { textBody, htmlBody, attachments }
}

/** Size in bytes of the decoded content. */
export function partSize(part: MimePart): number {
  return part.subParts ? 0 : decodedContent(part).length
}

export { unfold }
