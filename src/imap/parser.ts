/**
 * IMAP command input (RFC 9051 / 3501): splitting the byte stream into commands, with
 * synchronizing (`{n}`) and non-synchronizing (`{n+}`, LITERAL+) literals, and tokenizing a
 * command into atoms, strings and lists.
 */

export class ImapSyntaxError extends Error {}

/** A command as it arrived: text lines and the literals between them. */
export type Segment = { line: string } | { literal: Buffer }

export interface ReaderOptions {
  maxLine: number
  maxLiteral: number
  /** Called when a synchronizing literal is announced; the server sends `+ ...`. */
  onContinue: () => void
  /** Called with a too-large literal's size; the command is then dropped. */
  onTooBig: (tag: string, size: number) => void
}

/**
 * Buffers input and returns complete commands. In `raw` mode (IDLE, AUTHENTICATE) the next
 * line is returned as is.
 */
export class CommandReader {
  private buf: Buffer = Buffer.alloc(0)
  private segments: Segment[] = []
  private literal: number | null = null
  /** Bytes of a too-big literal still to discard. */
  private skip = 0

  constructor(private readonly o: ReaderOptions) {}

  /** Drops everything buffered (after STARTTLS: plaintext sent early must not run). */
  reset() {
    this.buf = Buffer.alloc(0)
    this.segments = []
    this.literal = null
    this.skip = 0
  }

  push(chunk: Buffer) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
  }

  /** Next raw line (without CRLF), or null if none is complete yet. */
  nextLine(): string | null {
    const idx = this.buf.indexOf('\r\n')
    if (idx === -1) {
      if (this.buf.length > this.o.maxLine) throw new ImapSyntaxError('Line too long')
      return null
    }
    const line = this.buf.toString('utf8', 0, idx)
    this.buf = this.buf.subarray(idx + 2)
    return line
  }

  /** Next complete command, or null if more input is needed. */
  nextCommand(): Segment[] | null {
    for (;;) {
      if (this.skip > 0) {
        const n = Math.min(this.skip, this.buf.length)
        this.buf = this.buf.subarray(n)
        this.skip -= n
        if (this.skip > 0) return null
        continue
      }
      if (this.literal !== null) {
        if (this.buf.length < this.literal) return null
        this.segments.push({ literal: Buffer.from(this.buf.subarray(0, this.literal)) })
        this.buf = this.buf.subarray(this.literal)
        this.literal = null
        continue
      }
      const line = this.nextLine()
      if (line === null) return null
      const m = /\{(\d{1,10})(\+)?\}$/.exec(line)
      if (m) {
        const size = Number(m[1])
        if (size > this.o.maxLiteral) {
          const tag =
            (this.segments[0] && 'line' in this.segments[0] ? this.segments[0].line : line).split(
              ' ',
              1,
            )[0] ?? '*'
          this.segments = []
          // A non-synchronizing literal is on its way and must be read and thrown away.
          if (m[2]) this.skip = size
          this.o.onTooBig(tag, size)
          continue
        }
        this.segments.push({ line: line.slice(0, m.index) })
        this.literal = size
        if (!m[2]) this.o.onContinue()
        continue
      }
      this.segments.push({ line })
      const cmd = this.segments
      this.segments = []
      return cmd
    }
  }
}

export type Token =
  { t: 'atom'; v: string } | { t: 'string'; v: Buffer } | { t: 'list'; v: Token[] }

/**
 * Tokenizes a command. `[...]` inside an atom is kept as part of it (fetch attributes such as
 * `BODY.PEEK[HEADER.FIELDS (FROM TO)]<0.100>`), parsed later by the fetch parser.
 */
export function tokenize(segments: Segment[]): Token[] {
  const root: Token[] = []
  const stack: Token[][] = [root]
  const top = () => stack[stack.length - 1] as Token[]

  for (const seg of segments) {
    if ('literal' in seg) {
      top().push({ t: 'string', v: seg.literal })
      continue
    }
    const s = seg.line
    let i = 0
    while (i < s.length) {
      const ch = s[i] as string
      if (ch === ' ') {
        i++
      } else if (ch === '(') {
        const list: Token[] = []
        top().push({ t: 'list', v: list })
        stack.push(list)
        i++
      } else if (ch === ')') {
        if (stack.length === 1) throw new ImapSyntaxError('Unbalanced parenthesis')
        stack.pop()
        i++
      } else if (ch === '"') {
        let out = ''
        i++
        for (;;) {
          if (i >= s.length) throw new ImapSyntaxError('Unterminated quoted string')
          const c = s[i] as string
          if (c === '\\') {
            out += s[i + 1] ?? ''
            i += 2
          } else if (c === '"') {
            i++
            break
          } else {
            out += c
            i++
          }
        }
        top().push({ t: 'string', v: Buffer.from(out, 'utf8') })
      } else {
        let j = i
        let depth = 0
        while (j < s.length) {
          const c = s[j] as string
          if (c === '[') depth++
          else if (c === ']') depth = Math.max(0, depth - 1)
          else if (depth === 0 && (c === ' ' || c === '(' || c === ')')) break
          j++
        }
        top().push({ t: 'atom', v: s.slice(i, j) })
        i = j
      }
    }
  }
  if (stack.length !== 1) throw new ImapSyntaxError('Unbalanced parenthesis')
  return root
}

/** Text of an atom or string argument (astring). */
export function astring(tok: Token | undefined): string {
  if (!tok || tok.t === 'list') throw new ImapSyntaxError('Expected a string')
  return tok.t === 'atom' ? tok.v : tok.v.toString('utf8')
}

/** A sequence set, `1:5,7,10:*`, as ranges; `*` is resolved with `max`. */
export function parseSequenceSet(text: string, max: number): [number, number][] {
  if (!/^[0-9*:,]+$/.test(text)) throw new ImapSyntaxError('Bad sequence set')
  const num = (x: string) => {
    if (x === '*') return max
    if (!/^[1-9]\d{0,9}$/.test(x)) throw new ImapSyntaxError('Bad sequence number')
    return Number(x)
  }
  return text.split(',').map((part) => {
    const [a, b, ...rest] = part.split(':')
    if (rest.length || a === undefined) throw new ImapSyntaxError('Bad sequence set')
    const lo = num(a)
    const hi = b === undefined ? lo : num(b)
    return lo <= hi ? [lo, hi] : [hi, lo]
  })
}

export const inRanges = (n: number, ranges: [number, number][]) =>
  ranges.some(([lo, hi]) => n >= lo && n <= hi)

/** Modified UTF-7 mailbox names (RFC 3501 5.1.3), for clients that did not ENABLE UTF8. */
export function decodeMutf7(s: string): string {
  return s.replace(/&([^-]*)-/g, (_, b64: string) => {
    if (b64 === '') return '&'
    const buf = Buffer.from(b64.replace(/,/g, '/'), 'base64')
    let out = ''
    for (let i = 0; i + 1 < buf.length; i += 2) out += String.fromCharCode(buf.readUInt16BE(i))
    return out
  })
}

export function encodeMutf7(s: string): string {
  return s.replace(/&|[^\x20-\x7e]+/g, (chunk) => {
    if (chunk === '&') return '&-'
    const buf = Buffer.alloc(chunk.length * 2)
    for (let i = 0; i < chunk.length; i++) buf.writeUInt16BE(chunk.charCodeAt(i), i * 2)
    return `&${buf.toString('base64').replace(/=+$/, '').replace(/\//g, ',')}-`
  })
}
