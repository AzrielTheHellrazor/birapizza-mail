import { describe, expect, it } from 'vitest'
import {
  bodyStructure,
  envelope,
  filterHeaderFields,
  findPart,
  parseMime,
  renderValue,
  sectionBytes,
} from '../src/imap/mime.js'
import {
  CommandReader,
  decodeMutf7,
  encodeMutf7,
  parseSequenceSet,
  tokenize,
} from '../src/imap/parser.js'

const crlf = (s: string) => Buffer.from(s.replace(/\r?\n/g, '\r\n'))
const render = (v: Parameters<typeof renderValue>[0]) => renderValue(v).toString('latin1')

const simple = crlf(`From: =?UTF-8?B?QWxp?= <ali@example.com>
To: veli@example.org, "Ayşe, Y" <ayse@example.net>
Subject: Merhaba
Date: Tue, 15 Dec 2026 19:00:00 +0000
Message-ID: <m1@example.com>
Content-Type: text/plain; charset=utf-8

satır 1
satır 2
`)

const multi = crlf(`From: a@b.c
Subject: Ekli
Content-Type: multipart/mixed; boundary="XX"

preamble
--XX
Content-Type: multipart/alternative; boundary=YY

--YY
Content-Type: text/plain

düz
--YY
Content-Type: text/html

<b>html</b>
--YY--
--XX
Content-Type: message/rfc822
Content-Disposition: attachment; filename="fwd.eml"

From: x@y.z
Subject: iç

iç gövde
--XX
Content-Type: application/pdf; name="a.pdf"
Content-Transfer-Encoding: base64
Content-Disposition: attachment; filename="a.pdf"

JVBERi0=
--XX--
epilogue
`)

describe('IMAP MIME structure', () => {
  it('builds the envelope with raw header values and address groups', () => {
    const env = render(envelope(parseMime(simple)))
    expect(env).toBe(
      '("Tue, 15 Dec 2026 19:00:00 +0000" "Merhaba" (("=?UTF-8?B?QWxp?=" NIL "ali" "example.com")) ' +
        '(("=?UTF-8?B?QWxp?=" NIL "ali" "example.com")) (("=?UTF-8?B?QWxp?=" NIL "ali" "example.com")) ' +
        `((NIL NIL "veli" "example.org")({8}\r\nAy\xc5\x9fe, Y NIL "ayse" "example.net")) NIL NIL NIL "<m1@example.com>")`,
    )
  })

  it('renders BODYSTRUCTURE of a simple text message with size and lines', () => {
    const bs = render(bodyStructure(simple, parseMime(simple), true))
    expect(bs).toBe(
      `("TEXT" "PLAIN" ("CHARSET" "utf-8") NIL NIL "7BIT" ${'satır 1\r\nsatır 2\r\n'.length + 2} 2 NIL NIL NIL NIL)`,
    )
  })

  it('parses nested multiparts and message/rfc822', () => {
    const root = parseMime(multi)
    expect(root.parts.map((p) => `${p.type}/${p.subtype}`)).toEqual([
      'multipart/alternative',
      'message/rfc822',
      'application/pdf',
    ])
    expect(findPart(root, [1, 2])?.subtype).toBe('html')
    expect(sectionBytes(multi, root, { path: [1, 1], kind: '', fields: [] })?.toString()).toBe(
      'düz',
    )
    expect(sectionBytes(multi, root, { path: [3], kind: '', fields: [] })?.toString()).toBe(
      'JVBERi0=',
    )
    expect(
      sectionBytes(multi, root, { path: [3], kind: 'MIME', fields: [] })?.toString(),
    ).toContain('name="a.pdf"')
    expect(sectionBytes(multi, root, { path: [2], kind: 'HEADER', fields: [] })?.toString()).toBe(
      'From: x@y.z\r\nSubject: iç\r\n\r\n',
    )
    expect(sectionBytes(multi, root, { path: [2], kind: 'TEXT', fields: [] })?.toString()).toBe(
      'iç gövde',
    )
    expect(sectionBytes(multi, root, { path: [2, 1], kind: '', fields: [] })?.toString()).toBe(
      'iç gövde',
    )
    expect(sectionBytes(multi, root, { path: [9], kind: '', fields: [] })).toBeNull()
    expect(sectionBytes(multi, root, { path: [], kind: 'TEXT', fields: [] })?.toString()).toMatch(
      /^preamble/,
    )

    const bs = render(bodyStructure(multi, root, true))
    expect(bs).toContain('"ALTERNATIVE" ("BOUNDARY" "YY")')
    expect(bs).toContain('"MESSAGE" "RFC822" NIL NIL NIL "7BIT"')
    expect(bs).toContain('("attachment" ("FILENAME" "a.pdf"))')
    expect(bs).toMatch(/"MIXED" \("BOUNDARY" "XX"\) NIL NIL NIL\)$/)
    // BODY (non-extensible) has no extension data.
    expect(render(bodyStructure(multi, root, false))).toMatch(/"MIXED"\)$/)
  })

  it('section 1 of a single-part message is its body', () => {
    const root = parseMime(simple)
    expect(sectionBytes(simple, root, { path: [1], kind: '', fields: [] })?.toString()).toBe(
      'satır 1\r\nsatır 2\r\n',
    )
  })

  it('filters header fields, keeping folded lines', () => {
    const head = crlf('Subject: a\n b\nFrom: x\nTo: y\n\n')
    expect(filterHeaderFields(head, ['subject', 'TO'], false).toString()).toBe(
      'Subject: a\r\n b\r\nTo: y\r\n\r\n',
    )
    expect(filterHeaderFields(head, ['subject'], true).toString()).toBe('From: x\r\nTo: y\r\n\r\n')
  })

  it('survives garbage', () => {
    const junk = Buffer.from('no header at all')
    const root = parseMime(junk)
    expect(root.type).toBe('text')
    expect(render(bodyStructure(junk, root, true))).toContain('"TEXT" "PLAIN"')
    const broken = crlf('Content-Type: multipart/mixed; boundary=Q\n\n--Q\n\nonly part, no end\n')
    expect(parseMime(broken).parts).toHaveLength(1)
  })
})

describe('IMAP command parsing', () => {
  const reader = () => {
    const events: string[] = []
    const r = new CommandReader({
      maxLine: 1000,
      maxLiteral: 100,
      onContinue: () => events.push('continue'),
      onTooBig: (tag, n) => events.push(`toobig ${tag} ${n}`),
    })
    return { r, events }
  }

  it('reads commands with synchronizing and non-synchronizing literals', () => {
    const { r, events } = reader()
    r.push(Buffer.from('a1 LOGIN {5}\r\n'))
    expect(r.nextCommand()).toBeNull()
    expect(events).toEqual(['continue'])
    r.push(Buffer.from('ali@x {3+}\r\nş1 NOOP\r\n'))
    const cmd = r.nextCommand()
    expect(cmd).not.toBeNull()
    const toks = tokenize(cmd ?? [])
    expect(
      toks.map((t) => (t.t === 'string' ? t.v.toString() : t.t === 'atom' ? t.v : 'list')),
    ).toEqual(['a1', 'LOGIN', 'ali@x', 'ş1', 'NOOP'])
    expect(r.nextCommand()).toBeNull()
  })

  it('rejects oversized literals and discards non-synchronizing ones', () => {
    const { r, events } = reader()
    r.push(Buffer.from(`a2 APPEND INBOX {200+}\r\n${'x'.repeat(200)}a3 NOOP\r\n`))
    const cmd = r.nextCommand()
    expect(events).toEqual(['toobig a2 200'])
    expect(tokenize(cmd ?? []).map((t) => (t.t === 'atom' ? t.v : ''))).toEqual(['a3', 'NOOP'])
  })

  it('tokenizes lists, quoted strings and fetch attributes with brackets', () => {
    const toks = tokenize([
      { line: 'a FETCH 1:* (FLAGS BODY.PEEK[HEADER.FIELDS (FROM TO)]<0.100> "q \\"x\\"") NIL' },
    ])
    expect(toks[3]).toEqual({
      t: 'list',
      v: [
        { t: 'atom', v: 'FLAGS' },
        { t: 'atom', v: 'BODY.PEEK[HEADER.FIELDS (FROM TO)]<0.100>' },
        { t: 'string', v: Buffer.from('q "x"') },
      ],
    })
    expect(() => tokenize([{ line: 'a (b' }])).toThrow()
  })

  it('parses sequence sets', () => {
    expect(parseSequenceSet('1:3,7,9:*', 12)).toEqual([
      [1, 3],
      [7, 7],
      [9, 12],
    ])
    expect(parseSequenceSet('5:2', 9)).toEqual([[2, 5]])
    expect(() => parseSequenceSet('0', 5)).toThrow()
    expect(() => parseSequenceSet('1;2', 5)).toThrow()
  })

  it('round-trips modified UTF-7 mailbox names', () => {
    expect(encodeMutf7('Gönderilenler & Taslak')).toBe('G&APY-nderilenler &- Taslak')
    expect(decodeMutf7('G&APY-nderilenler &- Taslak')).toBe('Gönderilenler & Taslak')
    expect(decodeMutf7(encodeMutf7('日本語'))).toBe('日本語')
  })
})
