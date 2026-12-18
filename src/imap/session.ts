import type { Socket } from 'node:net'
import { TLSSocket } from 'node:tls'
import type { App, MailAccount, Message } from '../db/schema.js'
import type { AccountAuthenticator } from '../jmap/auth.js'
import type { PushHub } from '../jmap/push.js'
import { brandName } from '../lib/brand.js'
import type { Logger } from '../lib/logger.js'
import { QuotaExceededError } from '../services/quota.js'
import { type ParsedMessage, parseMessage } from '../store/parse.js'
import {
  bodyStructure,
  envelope,
  header,
  type ImapValue,
  type MimePart,
  parseMime,
  renderValue,
  type Section,
  sectionBytes,
} from './mime.js'
import {
  astring,
  CommandReader,
  decodeMutf7,
  encodeMutf7,
  ImapSyntaxError,
  inRanges,
  parseSequenceSet,
  type Segment,
  type Token,
  tokenize,
} from './parser.js'
import {
  DELIMITER,
  flagOf,
  ImapError,
  type ImapMailbox,
  type ImapStore,
  keywordOf,
  type MailboxEntry,
  normalizePath,
  PERMANENT_FLAGS,
} from './store.js'

export interface SessionOptions {
  hostname: string
  store: ImapStore
  authenticator: AccountAuthenticator
  push?: PushHub
  logger: Logger
  /** For STARTTLS. Without it STARTTLS is not offered. */
  tls?: { key: Buffer; cert: Buffer }
  /** The connection is already TLS (port 993). */
  secure: boolean
  /** Tests only: LOGIN without TLS. */
  allowInsecureAuth?: boolean
  maxMessageBytes: number
  /** Autologout after this much silence (RFC 9051: at least 30 minutes). */
  idleTimeoutMs?: number
}

type State = 'notauth' | 'auth' | 'selected' | 'logout'

interface Selected {
  box: ImapMailbox
  readOnly: boolean
  entries: MailboxEntry[]
}

const SYSTEM_FLAGS = '(\\Answered \\Flagged \\Deleted \\Seen \\Draft)'
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export function internalDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getUTCDate())}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0000`
}

/** `15-Dec-2026` (SEARCH) or `15-Dec-2026 19:00:00 +0300` (APPEND). */
export function parseImapDate(s: string): Date | null {
  const m =
    /^\s?(\d{1,2})-([A-Za-z]{3})-(\d{4})(?: (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2}))?$/.exec(s)
  if (!m) return null
  const month = MONTHS.findIndex((x) => x.toLowerCase() === (m[2] as string).toLowerCase())
  if (month === -1) return null
  const utc = Date.UTC(
    Number(m[3]),
    month,
    Number(m[1]),
    Number(m[4] ?? 0),
    Number(m[5] ?? 0),
    Number(m[6] ?? 0),
  )
  const offset = m[7] ? (m[7] === '-' ? -1 : 1) * (Number(m[8]) * 60 + Number(m[9])) : 0
  return new Date(utc - offset * 60_000)
}

const flagList = (keywords: string[]) => `(${keywords.map(flagOf).join(' ')})`

/** Compact UID set for COPYUID: `1:3,7`. */
function uidSet(uids: number[]): string {
  const out: string[] = []
  let start = -1
  let prev = -1
  for (const u of uids) {
    if (start !== -1 && u === prev + 1) {
      prev = u
      continue
    }
    if (start !== -1) out.push(start === prev ? `${start}` : `${start}:${prev}`)
    start = u
    prev = u
  }
  if (start !== -1) out.push(start === prev ? `${start}` : `${start}:${prev}`)
  return out.join(',')
}

interface FetchItem {
  kind:
    | 'UID'
    | 'FLAGS'
    | 'INTERNALDATE'
    | 'RFC822.SIZE'
    | 'ENVELOPE'
    | 'BODY'
    | 'BODYSTRUCTURE'
    | 'SECTION'
    | 'MODSEQ'
  section?: Section
  partial?: [number, number]
  peek?: boolean
  label?: string
}

/**
 * One IMAP connection (IMAP4rev1 with LITERAL+, IDLE, UIDPLUS, MOVE, NAMESPACE, ID, UNSELECT,
 * CHILDREN, SPECIAL-USE). Commands run one at a time in arrival order.
 */
export class ImapSession {
  private socket: Socket
  private state: State = 'notauth'
  private account: MailAccount | null = null
  private app: App | null = null
  private selected: Selected | null = null
  /** SEARCHRES: UIDs saved by SEARCH RETURN (SAVE), used as `$` in sequence sets. */
  private savedUids: number[] = []
  /** CONDSTORE is on: FETCH responses carry MODSEQ (RFC 7162 3.1). */
  private condstore = false
  /** QRESYNC is on (ENABLE QRESYNC): expunges are reported as VANISHED. */
  private qresync = false
  private readonly reader: CommandReader
  private chain: Promise<void> = Promise.resolve()
  private idle: { tag: string; unsubscribe: (() => void) | null; timer: NodeJS.Timeout } | null =
    null
  private authWait: { tag: string } | null = null
  private timer: NodeJS.Timeout | null = null
  private closed = false

  constructor(
    socket: Socket,
    private readonly o: SessionOptions,
  ) {
    this.socket = socket
    this.reader = new CommandReader({
      maxLine: 64 * 1024,
      maxLiteral: o.maxMessageBytes,
      onContinue: () => this.write('+ Ready for literal data\r\n'),
      onTooBig: (tag, size) =>
        this.write(`${tag} NO [TOOBIG] Literal of ${size} bytes is too large\r\n`),
    })
    this.attach(socket)
    this.write(
      `* OK [CAPABILITY ${this.capabilities().join(' ')}] ${o.hostname} ${brandName()} IMAP ready\r\n`,
    )
    this.touch()
  }

  private attach(socket: Socket) {
    socket.on('data', (chunk: Buffer) => this.onData(chunk))
    socket.on('error', () => this.close())
    socket.on('close', () => this.close())
  }

  private get tlsActive() {
    return this.o.secure || this.socket instanceof TLSSocket
  }

  private capabilities(): string[] {
    const caps = ['IMAP4rev1', 'LITERAL+', 'SASL-IR', 'ID', 'ENABLE']
    if (this.state === 'notauth') {
      if (!this.tlsActive && this.o.tls) caps.push('STARTTLS')
      if (this.tlsActive || this.o.allowInsecureAuth) caps.push('AUTH=PLAIN')
      else caps.push('LOGINDISABLED')
    } else {
      caps.push(
        'IDLE',
        'UIDPLUS',
        'MOVE',
        'NAMESPACE',
        'UNSELECT',
        'CHILDREN',
        'SPECIAL-USE',
        'CREATE-SPECIAL-USE',
        'LIST-EXTENDED',
        'LIST-STATUS',
        'STATUS=SIZE',
        'ESEARCH',
        'SEARCHRES',
        'SORT',
        'SORT=DISPLAY',
        'CONDSTORE',
        'QRESYNC',
        'QUOTA',
        'QUOTA=RES-STORAGE',
      )
    }
    return caps
  }

  private write(data: string | Buffer) {
    if (this.closed || this.socket.destroyed) return
    this.socket.write(data)
  }

  private touch() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(
      () => {
        this.write('* BYE Autologout; idle for too long\r\n')
        this.socket.end()
      },
      this.o.idleTimeoutMs ?? 30 * 60_000,
    )
    this.timer.unref()
  }

  private close() {
    if (this.closed) return
    this.closed = true
    if (this.timer) clearTimeout(this.timer)
    if (this.idle) {
      clearTimeout(this.idle.timer)
      this.idle.unsubscribe?.()
      this.idle = null
    }
  }

  private onData(chunk: Buffer) {
    this.touch()
    this.reader.push(chunk)
    this.chain = this.chain
      .then(() => this.drain())
      .catch((err) => {
        this.o.logger.error('imap session error', { error: String(err) })
        this.write('* BYE Internal error\r\n')
        this.socket.destroy()
      })
  }

  /** Processes every complete command in the buffer. */
  private async drain() {
    for (;;) {
      if (this.closed) return
      if (this.idle || this.authWait) {
        const line = this.reader.nextLine()
        if (line === null) return
        if (this.idle) await this.endIdle(line)
        else await this.finishAuthenticate(line)
        continue
      }
      let cmd: Segment[] | null
      try {
        cmd = this.reader.nextCommand()
      } catch (err) {
        this.write(`* BAD ${(err as Error).message}\r\n`)
        this.socket.end()
        return
      }
      if (!cmd) return
      await this.run(cmd)
      // STARTTLS swaps the socket; anything the client sent before the handshake is dropped.
      if (this.state === 'logout') return
    }
  }

  private async run(segments: Segment[]) {
    let tag = '*'
    try {
      const tokens = tokenize(segments)
      const tagTok = tokens.shift()
      if (tagTok?.t !== 'atom' || !/^[^\s(){%*"\\+]+$/.test(tagTok.v)) {
        this.write('* BAD Missing or invalid tag\r\n')
        return
      }
      tag = tagTok.v
      const nameTok = tokens.shift()
      if (nameTok?.t !== 'atom') throw new ImapSyntaxError('Missing command')
      let name = nameTok.v.toUpperCase()
      let uid = false
      if (name === 'UID') {
        const sub = tokens.shift()
        if (sub?.t !== 'atom') throw new ImapSyntaxError('Missing UID command')
        name = sub.v.toUpperCase()
        uid = true
        if (!['FETCH', 'STORE', 'SEARCH', 'SORT', 'COPY', 'MOVE', 'EXPUNGE'].includes(name)) {
          throw new ImapSyntaxError(`UID ${name} is not supported`)
        }
      }
      await this.dispatch(tag, name, uid, tokens)
    } catch (err) {
      if (err instanceof ImapSyntaxError) this.write(`${tag} BAD ${err.message}\r\n`)
      else if (err instanceof ImapError) {
        this.write(`${tag} NO ${err.code ? `[${err.code}] ` : ''}${err.message}\r\n`)
      } else {
        this.o.logger.error('imap command failed', {
          app_id: this.app?.id,
          account_id: this.account?.id,
          error: String(err),
        })
        this.write(`${tag} NO [SERVERBUG] Internal error\r\n`)
      }
    }
  }

  private need(...states: State[]) {
    if (!states.includes(this.state)) {
      throw new ImapSyntaxError(
        this.state === 'notauth'
          ? 'Log in first'
          : this.state === 'auth'
            ? 'Select a mailbox first'
            : 'Wrong state',
      )
    }
  }

  private async dispatch(tag: string, name: string, uid: boolean, args: Token[]) {
    switch (name) {
      case 'CAPABILITY':
        this.write(
          `* CAPABILITY ${this.capabilities().join(' ')}\r\n${tag} OK CAPABILITY completed\r\n`,
        )
        return
      case 'NOOP':
      case 'CHECK':
        if (this.selected) await this.sync(true)
        this.write(`${tag} OK ${name} completed\r\n`)
        return
      case 'LOGOUT':
        this.write(`* BYE Logging out\r\n${tag} OK LOGOUT completed\r\n`)
        this.state = 'logout'
        this.socket.end()
        return
      case 'ID':
        this.write(
          `* ID ("name" "${brandName().replace(/["\\]/g, '')}")\r\n${tag} OK ID completed\r\n`,
        )
        return
      case 'ENABLE': {
        this.need('auth', 'selected')
        const enabled: string[] = []
        for (const t of args) {
          const ext = astring(t).toUpperCase()
          if (ext === 'CONDSTORE' || ext === 'QRESYNC') {
            this.condstore = true
            if (ext === 'QRESYNC') this.qresync = true
            if (!enabled.includes(ext)) enabled.push(ext)
          }
        }
        this.write(
          `* ENABLED${enabled.map((e) => ` ${e}`).join('')}\r\n${tag} OK ENABLE completed\r\n`,
        )
        return
      }
      case 'STARTTLS':
        return this.startTls(tag)
      case 'LOGIN':
        return this.login(tag, astring(args[0]), astring(args[1]))
      case 'AUTHENTICATE':
        return this.authenticate(tag, args)
    }

    this.need('auth', 'selected')
    switch (name) {
      case 'NAMESPACE':
        this.write(`* NAMESPACE (("" "${DELIMITER}")) NIL NIL\r\n${tag} OK NAMESPACE completed\r\n`)
        return
      case 'LIST':
      case 'LSUB':
        return this.list(tag, name, args)
      case 'SUBSCRIBE':
      case 'UNSUBSCRIBE':
        // Every mailbox is subscribed.
        this.write(`${tag} OK ${name} completed\r\n`)
        return
      case 'STATUS':
        return this.status(tag, args)
      case 'SELECT':
      case 'EXAMINE':
        return this.select(tag, mailboxArg(args[0]), name === 'EXAMINE', args[1])
      case 'CREATE': {
        const role = createUseRole(args[1])
        await this.o.store.createMailbox(this.acct().id, mailboxArg(args[0]), role)
        this.write(`${tag} OK CREATE completed\r\n`)
        return
      }
      case 'DELETE': {
        const path = mailboxArg(args[0])
        if (this.selected && normalizePath(this.selected.box.path) === normalizePath(path)) {
          throw new ImapError('Mailbox is selected', 'INUSE')
        }
        await this.o.store.deleteMailbox(this.acct().id, path)
        this.write(`${tag} OK DELETE completed\r\n`)
        return
      }
      case 'RENAME':
        await this.o.store.renameMailbox(this.acct().id, mailboxArg(args[0]), mailboxArg(args[1]))
        this.write(`${tag} OK RENAME completed\r\n`)
        return
      case 'APPEND':
        return this.append(tag, args)
      case 'GETQUOTAROOT': {
        // One quota root, "", covering the whole account (RFC 9208 4.3).
        const box = await this.o.store.findMailbox(this.acct().id, mailboxArg(args[0]))
        if (!box) throw new ImapError('No such mailbox', 'NONEXISTENT')
        this.write(
          `* QUOTAROOT ${quote(encodeMutf7(box.path))} ""\r\n${await this.quotaLine()}${tag} OK GETQUOTAROOT completed\r\n`,
        )
        return
      }
      case 'GETQUOTA':
        if (astring(args[0]) !== '') {
          throw new ImapError('No such quota root', 'NONEXISTENT')
        }
        this.write(`${await this.quotaLine()}${tag} OK GETQUOTA completed\r\n`)
        return
      case 'SETQUOTA':
        throw new ImapError('Quotas are set by the administrator', 'NOPERM')
      case 'IDLE':
        return this.startIdle(tag)
    }

    this.need('selected')
    switch (name) {
      case 'CLOSE':
      case 'UNSELECT': {
        const sel = this.sel()
        if (name === 'CLOSE' && !sel.readOnly)
          await this.o.store.expunge(this.acct().id, sel.box.id)
        this.selected = null
        this.state = 'auth'
        this.write(`${tag} OK ${name} completed\r\n`)
        return
      }
      case 'EXPUNGE': {
        const sel = this.sel()
        if (sel.readOnly) throw new ImapError('Mailbox is read-only', 'READ-ONLY')
        const only = uid ? this.resolve(args[0], true).map((e) => e.messageId) : undefined
        await this.o.store.expunge(this.acct().id, sel.box.id, only)
        await this.sync(true)
        this.write(`${tag} OK EXPUNGE completed\r\n`)
        return
      }
      case 'FETCH':
        return this.fetch(tag, uid, args)
      case 'STORE':
        return this.store(tag, uid, args)
      case 'SEARCH':
        return this.search(tag, uid, args)
      case 'SORT':
        return this.sort(tag, uid, args)
      case 'COPY':
      case 'MOVE':
        return this.copy(tag, uid, args, name === 'MOVE')
    }
    throw new ImapSyntaxError(`Unknown command ${name}`)
  }

  private acct(): MailAccount {
    if (!this.account) throw new ImapSyntaxError('Log in first')
    return this.account
  }

  private sel(): Selected {
    if (!this.selected) throw new ImapSyntaxError('Select a mailbox first')
    return this.selected
  }

  // ------------------------------------------------------------------ connection & login

  private async startTls(tag: string) {
    if (this.state !== 'notauth') throw new ImapSyntaxError('Already authenticated')
    if (this.tlsActive || !this.o.tls) throw new ImapSyntaxError('STARTTLS not available')
    this.write(`${tag} OK Begin TLS negotiation now\r\n`)
    const plain = this.socket
    plain.removeAllListeners('data')
    // Bytes sent before the handshake must not be treated as commands (command injection).
    this.reader.reset()
    const secure = new TLSSocket(plain, {
      isServer: true,
      key: this.o.tls.key,
      cert: this.o.tls.cert,
    })
    this.socket = secure
    this.attach(secure)
  }

  private async login(tag: string, username: string, password: string) {
    if (this.state !== 'notauth') throw new ImapSyntaxError('Already authenticated')
    if (!this.tlsActive && !this.o.allowInsecureAuth) {
      throw new ImapError('Use STARTTLS first', 'PRIVACYREQUIRED')
    }
    await this.verify(tag, username, password)
  }

  private async authenticate(tag: string, args: Token[]) {
    if (this.state !== 'notauth') throw new ImapSyntaxError('Already authenticated')
    const mech = astring(args[0]).toUpperCase()
    if (mech !== 'PLAIN') throw new ImapError('Unsupported mechanism', 'CANNOT')
    if (!this.tlsActive && !this.o.allowInsecureAuth) {
      throw new ImapError('Use STARTTLS first', 'PRIVACYREQUIRED')
    }
    if (args[1]) return this.plain(tag, astring(args[1]))
    this.authWait = { tag }
    this.write('+ \r\n')
  }

  private async finishAuthenticate(line: string) {
    const tag = this.authWait?.tag ?? '*'
    this.authWait = null
    if (line === '*') {
      this.write(`${tag} BAD Authentication canceled\r\n`)
      return
    }
    try {
      await this.plain(tag, line)
    } catch (err) {
      if (err instanceof ImapError)
        this.write(`${tag} NO ${err.code ? `[${err.code}] ` : ''}${err.message}\r\n`)
      else throw err
    }
  }

  private async plain(tag: string, b64: string) {
    const parts = Buffer.from(b64, 'base64').toString('utf8').split('\0')
    if (parts.length !== 3) throw new ImapError('Malformed credentials', 'AUTHENTICATIONFAILED')
    const [authz, user, pass] = parts as [string, string, string]
    if (authz && authz.toLowerCase() !== user.toLowerCase()) {
      throw new ImapError('Cannot act as another user', 'AUTHORIZATIONFAILED')
    }
    await this.verify(tag, user, pass)
  }

  private async verify(tag: string, username: string, password: string) {
    const res = await this.o.authenticator.verify(username, password)
    if (!res.ok) {
      this.o.logger.warn('imap auth failed', {
        username: username.slice(0, 200),
        reason: res.reason,
        remote_ip: this.socket.remoteAddress,
      })
      if (res.reason === 'locked')
        throw new ImapError('Too many failed logins, try later', 'UNAVAILABLE')
      throw new ImapError('Invalid credentials', 'AUTHENTICATIONFAILED')
    }
    this.account = res.account
    this.app = res.app
    this.state = 'auth'
    this.o.logger.info('imap login', {
      app_id: res.app.id,
      account_id: res.account.id,
      remote_ip: this.socket.remoteAddress,
    })
    this.write(`${tag} OK [CAPABILITY ${this.capabilities().join(' ')}] Logged in\r\n`)
  }

  // ------------------------------------------------------------------ mailboxes

  private async list(tag: string, name: string, args: Token[]) {
    let i = 0
    // LIST-EXTENDED (RFC 5258) selection options before the reference.
    const select = new Set<string>()
    if (name === 'LIST' && args[0]?.t === 'list') {
      for (const t of args[0].v) select.add(astring(t).toUpperCase())
      i++
    }
    const reference = decodeMutf7(astring(args[i]))
    const patternTok = args[i + 1]
    const patterns =
      patternTok?.t === 'list'
        ? patternTok.v.map((t) => decodeMutf7(astring(t)))
        : [decodeMutf7(astring(patternTok))]
    // Return options: RETURN (SUBSCRIBED CHILDREN SPECIAL-USE STATUS (...)).
    const ret = new Set<string>()
    let statusItems: Token | undefined
    const retTok = args[i + 2]
    if (name === 'LIST' && retTok?.t === 'atom' && retTok.v.toUpperCase() === 'RETURN') {
      const opts = args[i + 3]
      if (opts?.t !== 'list') throw new ImapSyntaxError('Expected return options')
      for (let k = 0; k < opts.v.length; k++) {
        const o = astring(opts.v[k]).toUpperCase()
        ret.add(o)
        if (o === 'STATUS') {
          statusItems = opts.v[k + 1]
          if (statusItems?.t !== 'list') throw new ImapSyntaxError('Expected status items')
          k++
        }
      }
    }
    if (patterns.length === 1 && patterns[0] === '' && select.size === 0) {
      this.write(`* ${name} (\\Noselect) "${DELIMITER}" ""\r\n${tag} OK ${name} completed\r\n`)
      return
    }
    const boxes = await this.o.store.listMailboxes(this.acct().id)
    const regexes = patterns.map((p) => patternRegex(reference + p))
    // Every mailbox is subscribed; SPECIAL-USE selection lists only special mailboxes.
    const onlySpecial = select.has('SPECIAL-USE')
    for (const b of boxes) {
      if (!regexes.some((r) => r.test(b.path))) continue
      if (onlySpecial && !b.specialUse) continue
      const attrs = [b.hasChildren ? '\\HasChildren' : '\\HasNoChildren']
      if (select.has('SUBSCRIBED') || ret.has('SUBSCRIBED')) attrs.push('\\Subscribed')
      if (b.specialUse) attrs.push(b.specialUse)
      const mbox = quote(encodeMutf7(b.path))
      this.write(`* ${name} (${attrs.join(' ')}) "${DELIMITER}" ${mbox}\r\n`)
      // LIST-STATUS (RFC 5819): a STATUS response right after each listed mailbox.
      if (statusItems?.t === 'list') {
        this.write(`* STATUS ${mbox} (${(await this.statusItems(b, statusItems)).join(' ')})\r\n`)
      }
    }
    this.write(`${tag} OK ${name} completed\r\n`)
  }

  /** `* QUOTA "" (STORAGE used limit)`, in units of 1024 octets (RFC 9208 5.1). */
  private async quotaLine(): Promise<string> {
    const q = await this.o.store.quota(this.acct().id)
    const kb = (n: number) => Math.ceil(n / 1024)
    return `* QUOTA "" (STORAGE ${kb(q.usedBytes)} ${Math.floor(q.limitBytes / 1024)})\r\n`
  }

  private async statusItems(box: ImapMailbox, items: Token): Promise<string[]> {
    if (items.t !== 'list') throw new ImapSyntaxError('Expected status items')
    const st = await this.o.store.status(box.id)
    const out: string[] = []
    for (const it of items.v) {
      const n = astring(it).toUpperCase()
      if (n === 'MESSAGES') out.push(`MESSAGES ${st.messages}`)
      else if (n === 'RECENT') out.push('RECENT 0')
      else if (n === 'UIDNEXT') out.push(`UIDNEXT ${await this.o.store.uidNext(box.id)}`)
      else if (n === 'UIDVALIDITY') out.push(`UIDVALIDITY ${box.uidValidity}`)
      else if (n === 'UNSEEN') out.push(`UNSEEN ${st.unseen}`)
      else if (n === 'SIZE') out.push(`SIZE ${st.size}`)
      else if (n === 'DELETED') out.push(`DELETED ${st.deleted}`)
      else if (n === 'DELETED-STORAGE')
        out.push(`DELETED-STORAGE ${Math.ceil(st.deletedSize / 1024)}`)
      else throw new ImapSyntaxError(`Unknown status item ${n}`)
    }
    return out
  }

  private async status(tag: string, args: Token[]) {
    const path = mailboxArg(args[0])
    const items = args[1]
    if (items?.t !== 'list') throw new ImapSyntaxError('Expected status items')
    const box = await this.o.store.findMailbox(this.acct().id, path)
    if (!box) throw new ImapError('No such mailbox', 'NONEXISTENT')
    const out = await this.statusItems(box, items)
    this.write(
      `* STATUS ${quote(encodeMutf7(box.path))} (${out.join(' ')})\r\n${tag} OK STATUS completed\r\n`,
    )
  }

  private async select(tag: string, path: string, readOnly: boolean, params?: Token) {
    // A failed SELECT leaves no mailbox selected (RFC 3501 6.3.1).
    this.selected = null
    this.state = 'auth'
    // SELECT box (CONDSTORE) or (QRESYNC (uidvalidity modseq [known-uids])) (RFC 7162 3.1.8, 3.2.5).
    let qr: { uidValidity: number; modseq: number; known: [number, number][] | null } | null = null
    if (params?.t === 'list') {
      for (let k = 0; k < params.v.length; k++) {
        const p = astring(params.v[k]).toUpperCase()
        if (p === 'CONDSTORE') this.condstore = true
        else if (p === 'QRESYNC') {
          if (!this.qresync) throw new ImapSyntaxError('ENABLE QRESYNC first')
          const q = params.v[k + 1]
          if (q?.t !== 'list' || q.v.length < 2) throw new ImapSyntaxError('Bad QRESYNC parameters')
          const known = q.v[2] ? parseSequenceSet(astring(q.v[2]), 2 ** 32 - 1) : null
          qr = { uidValidity: Number(astring(q.v[0])), modseq: Number(astring(q.v[1])), known }
          k++
        } else throw new ImapSyntaxError(`Unknown SELECT parameter ${p}`)
      }
    }
    const box = await this.o.store.findMailbox(this.acct().id, path)
    if (!box) throw new ImapError('No such mailbox', 'NONEXISTENT')
    const entries = await this.o.store.entries(box.id)
    const uidNext = await this.o.store.uidNext(box.id)
    const highest = await this.o.store.highestModseq(box.id)
    this.selected = { box, readOnly, entries }
    this.state = 'selected'
    const firstUnseen = entries.findIndex((e) => !e.keywords.includes('$seen'))
    let out =
      `* FLAGS ${SYSTEM_FLAGS}\r\n` +
      `* OK [PERMANENTFLAGS (${readOnly ? '' : PERMANENT_FLAGS.join(' ')})] Flags permitted\r\n` +
      `* ${entries.length} EXISTS\r\n* 0 RECENT\r\n` +
      (firstUnseen >= 0 ? `* OK [UNSEEN ${firstUnseen + 1}] First unseen\r\n` : '') +
      `* OK [UIDVALIDITY ${box.uidValidity}] UIDs valid\r\n` +
      `* OK [UIDNEXT ${uidNext}] Predicted next UID\r\n` +
      `* OK [HIGHESTMODSEQ ${highest}] Highest\r\n`
    if (qr && qr.uidValidity === box.uidValidity) {
      const known = qr.known
      const gone = (await this.o.store.vanishedSince(box.id, qr.modseq)).filter(
        (u) => !known || inRanges(u, known),
      )
      if (gone.length) out += `* VANISHED (EARLIER) ${uidSet(gone)}\r\n`
      entries.forEach((e, i) => {
        if (e.modseq > qr.modseq) {
          out += `* ${i + 1} FETCH (UID ${e.uid} FLAGS ${flagList(e.keywords)} MODSEQ (${e.modseq}))\r\n`
        }
      })
    }
    this.write(
      `${out}${tag} OK [${readOnly ? 'READ-ONLY' : 'READ-WRITE'}] ${readOnly ? 'EXAMINE' : 'SELECT'} completed\r\n`,
    )
  }

  /**
   * Brings the selected mailbox up to date and reports changes: new messages (EXISTS),
   * flag changes (FETCH) and, where allowed, removed messages (EXPUNGE).
   */
  private async sync(allowExpunge: boolean) {
    const sel = this.selected
    if (!sel) return
    const fresh = await this.o.store.entries(sel.box.id)
    const byUid = new Map(fresh.map((e) => [e.uid, e]))
    let out = ''
    if (allowExpunge) {
      const vanished: number[] = []
      for (let i = 0; i < sel.entries.length; ) {
        const e = sel.entries[i] as MailboxEntry
        if (!byUid.has(e.uid)) {
          if (this.qresync) vanished.push(e.uid)
          else out += `* ${i + 1} EXPUNGE\r\n`
          sel.entries.splice(i, 1)
        } else i++
      }
      if (vanished.length) out += `* VANISHED ${uidSet(vanished)}\r\n`
    }
    sel.entries.forEach((e, i) => {
      const now = byUid.get(e.uid)
      if (!now) return
      const flagsChanged = now.keywords.join(' ') !== e.keywords.join(' ')
      e.keywords = now.keywords
      const modseqChanged = now.modseq !== e.modseq
      e.modseq = now.modseq
      if (flagsChanged || (this.condstore && modseqChanged)) {
        const uidPart = this.condstore ? `UID ${e.uid} ` : ''
        const mod = this.condstore ? ` MODSEQ (${e.modseq})` : ''
        out += `* ${i + 1} FETCH (${uidPart}FLAGS ${flagList(e.keywords)}${mod})\r\n`
      }
    })
    const last = sel.entries.length ? (sel.entries[sel.entries.length - 1] as MailboxEntry).uid : 0
    const added = fresh.filter((e) => e.uid > last)
    if (added.length) {
      sel.entries.push(...added)
      out += `* ${sel.entries.length} EXISTS\r\n`
    }
    if (out) this.write(out)
  }

  // ------------------------------------------------------------------ messages

  /** Entries a sequence set (or UID set) names, in mailbox order. */
  private resolve(tok: Token | undefined, uid: boolean): MailboxEntry[] {
    const sel = this.sel()
    if (tok?.t !== 'atom') throw new ImapSyntaxError('Expected a sequence set')
    if (tok.v === '$') {
      // SEARCHRES: the result of the last SEARCH RETURN (SAVE).
      const saved = new Set(this.savedUids)
      return sel.entries.filter((e) => saved.has(e.uid))
    }
    if (uid) {
      const max = sel.entries.length ? (sel.entries[sel.entries.length - 1] as MailboxEntry).uid : 0
      if (tok.v === '*' && max === 0) return []
      const ranges = parseSequenceSet(tok.v, max)
      return sel.entries.filter((e) => inRanges(e.uid, ranges))
    }
    if (sel.entries.length === 0) {
      if (tok.v === '*' || /^\d/.test(tok.v)) throw new ImapSyntaxError('No messages')
    }
    const ranges = parseSequenceSet(tok.v, sel.entries.length)
    for (const [, hi] of ranges)
      if (hi > sel.entries.length) throw new ImapSyntaxError('Invalid message number')
    return sel.entries.filter((_, i) => inRanges(i + 1, ranges))
  }

  private seqOf(e: MailboxEntry): number {
    return this.sel().entries.indexOf(e) + 1
  }

  private async fetch(tag: string, uid: boolean, args: Token[]) {
    let targets = this.resolve(args[0], uid)
    const items = parseFetchItems(args[1])
    if (uid && !items.some((i) => i.kind === 'UID')) items.unshift({ kind: 'UID' })
    const sel = this.sel()
    // FETCH modifiers: (CHANGEDSINCE modseq [VANISHED]) (RFC 7162 3.1.4.1, 3.2.6).
    const mods = args[2]
    if (mods?.t === 'list') {
      let since: number | null = null
      let vanished = false
      for (let k = 0; k < mods.v.length; k++) {
        const m = astring(mods.v[k]).toUpperCase()
        if (m === 'CHANGEDSINCE') {
          since = Number(astring(mods.v[++k]))
          if (!Number.isSafeInteger(since) || since < 0)
            throw new ImapSyntaxError('Bad mod-sequence')
        } else if (m === 'VANISHED') vanished = true
        else throw new ImapSyntaxError(`Unknown FETCH modifier ${m}`)
      }
      if (since === null) throw new ImapSyntaxError('VANISHED needs CHANGEDSINCE')
      if (vanished && (!uid || !this.qresync)) {
        throw new ImapSyntaxError('VANISHED needs UID FETCH and QRESYNC')
      }
      this.condstore = true
      const changedSince = since
      if (vanished && args[0]?.t === 'atom') {
        const max = 2 ** 32 - 1
        const ranges =
          args[0].v === '$' ? null : parseSequenceSet(args[0].v.replace(/\*/g, String(max)), max)
        const gone = (await this.o.store.vanishedSince(sel.box.id, changedSince)).filter(
          (u) => !ranges || inRanges(u, ranges),
        )
        if (gone.length) this.write(`* VANISHED (EARLIER) ${uidSet(gone)}\r\n`)
      }
      targets = targets.filter((e) => e.modseq > changedSince)
    }
    if (items.some((i) => i.kind === 'MODSEQ')) this.condstore = true
    else if (this.condstore) items.push({ kind: 'MODSEQ' })
    const needsRaw = items.some((i) =>
      ['ENVELOPE', 'BODY', 'BODYSTRUCTURE', 'SECTION'].includes(i.kind),
    )
    const setsSeen = !sel.readOnly && items.some((i) => i.kind === 'SECTION' && !i.peek)

    const acct = this.acct()
    for (let start = 0; start < targets.length; start += 100) {
      const batch = targets.slice(start, start + 100)
      const msgs = await this.o.store.loadMessages(
        acct.id,
        batch.map((e) => e.messageId),
      )
      if (setsSeen) {
        const unseen = batch.filter((e) => !e.keywords.includes('$seen')).map((e) => e.messageId)
        const updated = await this.o.store.storeFlags(acct.id, unseen, 'add', ['$seen'])
        for (const e of batch) {
          const kw = updated.get(e.messageId)
          if (kw) e.keywords = kw
        }
      }
      for (const e of batch) {
        const m = msgs.get(e.messageId)
        if (!m) continue // expunged meanwhile
        const raw = needsRaw ? await this.o.store.messages.raw(m) : null
        this.write(this.fetchResponse(e, m, raw, items, setsSeen))
      }
    }
    await this.sync(uid)
    this.write(`${tag} OK ${uid ? 'UID ' : ''}FETCH completed\r\n`)
  }

  private fetchResponse(
    e: MailboxEntry,
    m: Message,
    raw: Buffer | null,
    items: FetchItem[],
    withFlags: boolean,
  ): Buffer {
    const parts: Buffer[] = []
    let root: MimePart | null = null
    const tree = () => {
      root ??= parseMime(raw as Buffer)
      return root
    }
    const add = (label: string, value: string | ImapValue) => {
      if (parts.length) parts.push(Buffer.from(' '))
      parts.push(Buffer.from(`${label} `))
      parts.push(typeof value === 'string' ? Buffer.from(value, 'latin1') : renderValue(value))
    }
    const kinds = new Set(items.map((i) => i.kind))
    if (withFlags && !kinds.has('FLAGS')) items = [...items, { kind: 'FLAGS' }]
    for (const it of items) {
      switch (it.kind) {
        case 'UID':
          add('UID', String(e.uid))
          break
        case 'FLAGS':
          add('FLAGS', flagList(e.keywords))
          break
        case 'MODSEQ':
          add('MODSEQ', `(${e.modseq})`)
          break
        case 'INTERNALDATE':
          add('INTERNALDATE', `"${internalDate(m.receivedAt)}"`)
          break
        case 'RFC822.SIZE':
          add('RFC822.SIZE', String(m.size))
          break
        case 'ENVELOPE':
          add('ENVELOPE', envelope(tree()))
          break
        case 'BODY':
          add('BODY', bodyStructure(raw as Buffer, tree(), false))
          break
        case 'BODYSTRUCTURE':
          add('BODYSTRUCTURE', bodyStructure(raw as Buffer, tree(), true))
          break
        case 'SECTION': {
          let bytes = sectionBytes(raw as Buffer, tree(), it.section as Section) ?? Buffer.alloc(0)
          let label = it.label as string
          if (it.partial) {
            const [from, len] = it.partial
            bytes = bytes.subarray(from, from + len)
            label += `<${from}>`
          }
          add(label, { literal: bytes })
          break
        }
      }
    }
    return Buffer.concat([
      Buffer.from(`* ${this.seqOf(e)} FETCH (`),
      ...parts,
      Buffer.from(')\r\n'),
    ])
  }

  private async store(tag: string, uid: boolean, args: Token[]) {
    const sel = this.sel()
    if (sel.readOnly) throw new ImapError('Mailbox is read-only', 'READ-ONLY')
    let targets = this.resolve(args[0], uid)
    let rest = args.slice(1)
    // STORE set (UNCHANGEDSINCE modseq) FLAGS ... (RFC 7162 3.1.3)
    let modified: MailboxEntry[] = []
    if (rest[0]?.t === 'list') {
      const mods = rest[0].v
      if (astring(mods[0]).toUpperCase() !== 'UNCHANGEDSINCE') {
        throw new ImapSyntaxError('Unknown STORE modifier')
      }
      const limit = Number(astring(mods[1]))
      if (!Number.isSafeInteger(limit) || limit < 0) throw new ImapSyntaxError('Bad mod-sequence')
      this.condstore = true
      const fresh = await this.o.store.modseqs(
        sel.box.id,
        targets.map((e) => e.messageId),
      )
      for (const e of targets) e.modseq = fresh.get(e.messageId) ?? e.modseq
      modified = targets.filter((e) => e.modseq > limit)
      targets = targets.filter((e) => e.modseq <= limit)
      rest = rest.slice(1)
    }
    const op = astring(rest[0]).toUpperCase()
    const m = /^([+-]?)FLAGS(\.SILENT)?$/.exec(op)
    if (!m) throw new ImapSyntaxError('Expected FLAGS, +FLAGS or -FLAGS')
    const flagToks = rest[1]?.t === 'list' ? rest[1].v : rest.slice(1)
    const keywords: string[] = []
    for (const t of flagToks) {
      const k = keywordOf(astring(t))
      if (k) keywords.push(k)
    }
    const mode = m[1] === '+' ? 'add' : m[1] === '-' ? 'remove' : 'set'
    const updated = await this.o.store.storeFlags(
      this.acct().id,
      targets.map((e) => e.messageId),
      mode,
      keywords,
    )
    const modseqs = this.condstore
      ? await this.o.store.modseqs(
          sel.box.id,
          targets.map((e) => e.messageId),
        )
      : new Map<string, number>()
    let out = ''
    for (const e of targets) {
      const kw = updated.get(e.messageId)
      if (!kw) continue
      e.keywords = kw
      e.modseq = modseqs.get(e.messageId) ?? e.modseq
      const uidPart = uid ? `UID ${e.uid} ` : ''
      const mod = this.condstore ? `MODSEQ (${e.modseq})` : ''
      if (!m[2]) {
        out += `* ${this.seqOf(e)} FETCH (${uidPart}FLAGS ${flagList(kw)}${mod ? ` ${mod}` : ''})\r\n`
      } else if (mod) {
        // .SILENT still reports the new mod-sequence (RFC 7162 3.1.3).
        out += `* ${this.seqOf(e)} FETCH (${uidPart}${mod})\r\n`
      }
    }
    if (out) this.write(out)
    await this.sync(uid)
    const failed = modified.map((e) => (uid ? e.uid : this.seqOf(e))).sort((a, b) => a - b)
    this.write(
      `${tag} OK ${failed.length ? `[MODIFIED ${uidSet(failed)}] ` : ''}${uid ? 'UID ' : ''}STORE completed\r\n`,
    )
  }

  private async copy(tag: string, uid: boolean, args: Token[], move: boolean) {
    const sel = this.sel()
    if (move && sel.readOnly) throw new ImapError('Mailbox is read-only', 'READ-ONLY')
    const targets = this.resolve(args[0], uid)
    const dest = await this.o.store.findMailbox(this.acct().id, mailboxArg(args[1]))
    if (!dest) throw new ImapError('No such mailbox', 'TRYCREATE')
    if (targets.length === 0) {
      this.write(`${tag} OK ${move ? 'MOVE' : 'COPY'} completed\r\n`)
      return
    }
    const ids = targets.map((e) => e.messageId)
    const newUids =
      move && dest.id !== sel.box.id
        ? await this.o.store.move(ids, sel.box.id, dest.id)
        : await this.o.store.copy(this.acct().id, ids, dest.id)
    const code = `COPYUID ${dest.uidValidity} ${uidSet(targets.map((e) => e.uid))} ${uidSet(newUids)}`
    if (move) {
      this.write(`* OK [${code}] Moved\r\n`)
      await this.sync(true)
      this.write(`${tag} OK MOVE completed\r\n`)
    } else {
      await this.sync(uid)
      this.write(`${tag} OK [${code}] COPY completed\r\n`)
    }
  }

  private async append(tag: string, args: Token[]) {
    const path = mailboxArg(args[0])
    let i = 1
    let keywords: string[] = []
    let date: Date | undefined
    if (args[i]?.t === 'list') {
      keywords = (args[i] as { v: Token[] }).v
        .map((t) => keywordOf(astring(t)))
        .filter((k): k is string => !!k)
      i++
    }
    const maybeDate = args[i]
    const last = args[args.length - 1]
    if (maybeDate && maybeDate !== last) {
      const d = parseImapDate(astring(maybeDate))
      if (!d) throw new ImapSyntaxError('Bad date')
      date = d
    }
    if (last?.t !== 'string') throw new ImapSyntaxError('Expected message literal')
    const box = await this.o.store.findMailbox(this.acct().id, path)
    if (!box) throw new ImapError('No such mailbox', 'TRYCREATE')
    if (last.v.length === 0) throw new ImapError('Empty message', 'CANNOT')
    const newUid = await this.o.store
      .append(this.acct().id, box.id, last.v, keywords, date)
      .catch((err) => {
        if (err instanceof QuotaExceededError) throw new ImapError(err.message, 'OVERQUOTA')
        throw err
      })
    if (this.selected && this.selected.box.id === box.id) await this.sync(true)
    this.write(`${tag} OK [APPENDUID ${box.uidValidity} ${newUid}] APPEND completed\r\n`)
  }

  /** Matching entries of the selected mailbox, in mailbox order. */
  private async matching(toks: Token[]): Promise<{ index: number; e: MailboxEntry; m: Message }[]> {
    const sel = this.sel()
    if (toks[0]?.t === 'atom' && toks[0].v.toUpperCase() === 'CHARSET') {
      const cs = astring(toks[1]).toUpperCase()
      if (!['UTF-8', 'US-ASCII'].includes(cs))
        throw new ImapError('Unsupported charset', 'BADCHARSET')
      toks = toks.slice(2)
    }
    const crit = parseSearch(toks, sel.entries.length, sel.entries, this.savedUids)
    const msgs = await this.o.store.loadMessages(
      this.acct().id,
      sel.entries.map((e) => e.messageId),
    )
    const hits: { index: number; e: MailboxEntry; m: Message }[] = []
    const rawCache = new Map<string, Buffer>()
    const rawOf = async (m: Message) => {
      let r = rawCache.get(m.id)
      if (!r) {
        r = await this.o.store.messages.raw(m)
        rawCache.set(m.id, r)
      }
      return r
    }
    for (let i = 0; i < sel.entries.length; i++) {
      const e = sel.entries[i] as MailboxEntry
      const m = msgs.get(e.messageId)
      if (!m) continue
      const content = async () => parseMessage(await rawOf(m))
      if (await matches(crit, { e, m, seq: i + 1, raw: () => rawOf(m), content })) {
        hits.push({ index: i, e, m })
      }
    }
    return hits
  }

  private async search(tag: string, uid: boolean, args: Token[]) {
    let toks = args
    // ESEARCH (RFC 4731) / SEARCHRES (RFC 5182): SEARCH RETURN (MIN MAX COUNT ALL SAVE) ...
    let ret: Set<string> | null = null
    if (toks[0]?.t === 'atom' && toks[0].v.toUpperCase() === 'RETURN') {
      const opts = toks[1]
      if (opts?.t !== 'list') throw new ImapSyntaxError('Expected return options')
      ret = new Set(opts.v.map((o) => astring(o).toUpperCase()))
      if (ret.size === 0) ret.add('ALL')
      toks = toks.slice(2)
    }
    const byModseq = toks.some((t) => t.t === 'atom' && t.v.toUpperCase() === 'MODSEQ')
    if (byModseq) this.condstore = true
    const hits = await this.matching(toks)
    const ids = hits.map((h) => (uid ? h.e.uid : h.index + 1))
    // With a MODSEQ key the answer carries the highest mod-sequence of the hits (RFC 7162 3.1.5).
    const top = byModseq && hits.length ? Math.max(...hits.map((h) => h.e.modseq)) : null
    if (ret?.has('SAVE')) this.savedUids = hits.map((h) => h.e.uid)
    if (!ret) {
      this.write(
        `* SEARCH${ids.length ? ` ${ids.join(' ')}` : ''}${top !== null ? ` (MODSEQ ${top})` : ''}\r\n`,
      )
    } else if (ret.size > 1 || !ret.has('SAVE')) {
      const parts = [`(TAG ${quote(tag)})`]
      if (uid) parts.push('UID')
      if (ret.has('MIN') && ids.length) parts.push(`MIN ${Math.min(...ids)}`)
      if (ret.has('MAX') && ids.length) parts.push(`MAX ${Math.max(...ids)}`)
      if (ret.has('ALL') && ids.length) parts.push(`ALL ${uidSet([...ids].sort((a, b) => a - b))}`)
      if (ret.has('COUNT')) parts.push(`COUNT ${ids.length}`)
      if (top !== null) parts.push(`MODSEQ ${top}`)
      this.write(`* ESEARCH ${parts.join(' ')}\r\n`)
    }
    await this.sync(uid)
    this.write(`${tag} OK ${uid ? 'UID ' : ''}SEARCH completed\r\n`)
  }

  /** SORT (RFC 5256, with DISPLAY from RFC 5957): SORT (criteria) charset search-keys. */
  private async sort(tag: string, uid: boolean, args: Token[]) {
    const critTok = args[0]
    if (critTok?.t !== 'list' || critTok.v.length === 0) {
      throw new ImapSyntaxError('Expected sort criteria')
    }
    const keys: { key: string; reverse: boolean }[] = []
    let reverse = false
    for (const t of critTok.v) {
      const k = astring(t).toUpperCase()
      if (k === 'REVERSE') {
        reverse = true
        continue
      }
      if (!SORT_KEYS.has(k)) throw new ImapSyntaxError(`Unknown sort key ${k}`)
      keys.push({ key: k, reverse })
      reverse = false
    }
    // The charset is required by SORT; CHARSET is not spelled out.
    const hits = await this.matching([
      { t: 'atom', v: 'CHARSET' } as Token,
      ...(args.slice(1) as Token[]),
    ])
    const sorted = [...hits].sort((a, b) => {
      for (const { key, reverse } of keys) {
        const c = compareSort(key, a, b)
        if (c !== 0) return reverse ? -c : c
      }
      return a.index - b.index // ties: mailbox order (RFC 5256 3)
    })
    const ids = sorted.map((h) => (uid ? h.e.uid : h.index + 1))
    this.write(`* SORT${ids.length ? ` ${ids.join(' ')}` : ''}\r\n`)
    await this.sync(uid)
    this.write(`${tag} OK ${uid ? 'UID ' : ''}SORT completed\r\n`)
  }

  // ------------------------------------------------------------------ IDLE

  private async startIdle(tag: string) {
    if (this.selected) await this.sync(true)
    this.write('+ idling\r\n')
    const timer = setTimeout(
      () => {
        this.write('* BYE IDLE for too long\r\n')
        this.socket.end()
      },
      this.o.idleTimeoutMs ?? 30 * 60_000,
    )
    timer.unref()
    this.idle = { tag, unsubscribe: null, timer }
    if (this.o.push && this.account) {
      this.idle.unsubscribe = await this.o.push.subscribe(this.account.id, () => {
        this.chain = this.chain
          .then(() => (this.idle ? this.sync(true) : undefined))
          .catch(() => {})
      })
    }
  }

  private async endIdle(line: string) {
    const idle = this.idle
    if (!idle) return
    clearTimeout(idle.timer)
    idle.unsubscribe?.()
    this.idle = null
    if (line.toUpperCase() === 'DONE') this.write(`${idle.tag} OK IDLE terminated\r\n`)
    else this.write(`${idle.tag} BAD Expected DONE\r\n`)
  }
}

// ------------------------------------------------------------------ helpers

/** CREATE-SPECIAL-USE (RFC 6154 3): CREATE name (USE (\\Archive)) -> mailbox role. */
const USE_ROLES: Record<string, string> = {
  '\\ARCHIVE': 'archive',
  '\\DRAFTS': 'drafts',
  '\\JUNK': 'junk',
  '\\SENT': 'sent',
  '\\TRASH': 'trash',
}

function createUseRole(tok: Token | undefined): string | undefined {
  if (!tok) return undefined
  if (tok.t !== 'list') throw new ImapSyntaxError('Expected CREATE parameters')
  let role: string | undefined
  for (let i = 0; i < tok.v.length; i++) {
    if (astring(tok.v[i]).toUpperCase() !== 'USE') continue
    const uses = tok.v[i + 1]
    if (uses?.t !== 'list') throw new ImapSyntaxError('Expected USE attributes')
    if (uses.v.length !== 1) throw new ImapError('One special use per mailbox', 'USEATTR')
    const found = USE_ROLES[astring(uses.v[0]).toUpperCase()]
    if (!found) throw new ImapError('Unsupported special use', 'USEATTR')
    role = found
    i++
  }
  return role
}

const SORT_KEYS = new Set([
  'ARRIVAL',
  'CC',
  'DATE',
  'FROM',
  'SIZE',
  'SUBJECT',
  'TO',
  'DISPLAYFROM',
  'DISPLAYTO',
])

/** RFC 5256 base subject: no Re:/Fwd: prefixes or [fwd] wrappers, lowercase. */
export function baseSubject(subject: string | null): string {
  let s = (subject ?? '').replace(/\s+/g, ' ').trim()
  for (let prev = ''; prev !== s; ) {
    prev = s
    s = s
      .replace(/^(?:\[[^\]]*\]\s*)?(?:re|fw|fwd)\s*(?:\[[^\]]*\])?\s*:\s*/i, '')
      .replace(/^\[fwd:\s*(.*)\]$/i, '$1')
      .replace(/\s*\(fwd\)$/i, '')
      .trim()
  }
  return s.toLowerCase()
}

type SortHit = { index: number; e: MailboxEntry; m: Message }

const mailboxOf = (a: { email?: string | null }[] | null | undefined) =>
  (a?.[0]?.email ?? '').split('@')[0]?.toLowerCase() ?? ''
const displayOf = (a: { name?: string | null; email?: string | null }[] | null | undefined) =>
  (a?.[0]?.name || a?.[0]?.email || '').toLowerCase()

function compareSort(key: string, a: SortHit, b: SortHit): number {
  const cmp = (x: string | number, y: string | number) => (x < y ? -1 : x > y ? 1 : 0)
  switch (key) {
    case 'ARRIVAL':
      return cmp(a.m.receivedAt.getTime(), b.m.receivedAt.getTime())
    case 'DATE':
      return cmp((a.m.sentAt ?? a.m.receivedAt).getTime(), (b.m.sentAt ?? b.m.receivedAt).getTime())
    case 'SIZE':
      return cmp(a.m.size, b.m.size)
    case 'SUBJECT':
      return cmp(baseSubject(a.m.subject), baseSubject(b.m.subject))
    case 'FROM':
      return cmp(mailboxOf(a.m.from), mailboxOf(b.m.from))
    case 'TO':
      return cmp(mailboxOf(a.m.to), mailboxOf(b.m.to))
    case 'CC':
      return cmp(mailboxOf(a.m.cc), mailboxOf(b.m.cc))
    case 'DISPLAYFROM':
      return cmp(displayOf(a.m.from), displayOf(b.m.from))
    case 'DISPLAYTO':
      return cmp(displayOf(a.m.to), displayOf(b.m.to))
  }
  return 0
}

function mailboxArg(tok: Token | undefined): string {
  return decodeMutf7(astring(tok))
}

function quote(s: string): string {
  return `"${s.replace(/(["\\])/g, '\\$1')}"`
}

function patternRegex(pattern: string): RegExp {
  let re = ''
  for (const ch of pattern) {
    if (ch === '*') re += '.*'
    else if (ch === '%') re += `[^${DELIMITER}]*`
    else re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  // INBOX matches case-insensitively.
  return new RegExp(
    `^${re.replace(/^INBOX/i, '(?:INBOX|inbox|Inbox)')}$`,
    /^inbox/i.test(pattern) ? 'i' : '',
  )
}

const MACROS: Record<string, string[]> = {
  ALL: ['FLAGS', 'INTERNALDATE', 'RFC822.SIZE', 'ENVELOPE'],
  FAST: ['FLAGS', 'INTERNALDATE', 'RFC822.SIZE'],
  FULL: ['FLAGS', 'INTERNALDATE', 'RFC822.SIZE', 'ENVELOPE', 'BODY'],
}

export function parseFetchItems(tok: Token | undefined): FetchItem[] {
  if (!tok) throw new ImapSyntaxError('Expected fetch items')
  const names =
    tok.t === 'list'
      ? tok.v.map((t) => (t.t === 'atom' ? t.v : astring(t)))
      : tok.t === 'atom' && MACROS[tok.v.toUpperCase()]
        ? (MACROS[tok.v.toUpperCase()] as string[])
        : [astring(tok)]
  return names.map(parseFetchItem)
}

function parseFetchItem(raw: string): FetchItem {
  const up = raw.toUpperCase()
  switch (up) {
    case 'UID':
    case 'FLAGS':
    case 'INTERNALDATE':
    case 'RFC822.SIZE':
    case 'ENVELOPE':
    case 'BODY':
    case 'BODYSTRUCTURE':
    case 'MODSEQ':
      return { kind: up }
    case 'RFC822':
      return { kind: 'SECTION', section: { path: [], kind: '', fields: [] }, label: 'RFC822' }
    case 'RFC822.HEADER':
      return {
        kind: 'SECTION',
        section: { path: [], kind: 'HEADER', fields: [] },
        peek: true,
        label: 'RFC822.HEADER',
      }
    case 'RFC822.TEXT':
      return {
        kind: 'SECTION',
        section: { path: [], kind: 'TEXT', fields: [] },
        label: 'RFC822.TEXT',
      }
  }
  const m = /^(BODY(?:\.PEEK)?)\[([^\]]*)\](?:<(\d+)\.(\d+)>)?$/i.exec(raw)
  if (!m) throw new ImapSyntaxError(`Unknown fetch item ${raw}`)
  const section = parseSection(m[2] as string)
  const fieldsPart = section.fields.length
    ? ` (${section.fields.map((f) => f.toUpperCase()).join(' ')})`
    : ''
  const spec = [...section.path.map(String), section.kind].filter(Boolean).join('.')
  return {
    kind: 'SECTION',
    section,
    peek: (m[1] as string).toUpperCase() === 'BODY.PEEK',
    partial: m[3] !== undefined ? [Number(m[3]), Number(m[4])] : undefined,
    label: `BODY[${spec}${fieldsPart}]`,
  }
}

function parseSection(spec: string): Section {
  const m =
    /^((?:\d+\.)*\d+)?\.?(HEADER\.FIELDS\.NOT|HEADER\.FIELDS|HEADER|TEXT|MIME)?\s*(?:\(([^)]*)\))?$/i.exec(
      spec.trim(),
    )
  if (!m) throw new ImapSyntaxError('Bad section')
  const path = m[1] ? m[1].split('.').map(Number) : []
  if (path.some((n) => n < 1)) throw new ImapSyntaxError('Bad section part')
  const kind = (m[2]?.toUpperCase() ?? '') as Section['kind']
  if (kind === 'MIME' && path.length === 0) throw new ImapSyntaxError('MIME needs a part number')
  const fields = m[3]
    ? m[3]
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map((f) => f.replace(/^"|"$/g, ''))
    : []
  if (kind.startsWith('HEADER.FIELDS') && fields.length === 0)
    throw new ImapSyntaxError('Missing header fields')
  return { path, kind, fields }
}

// ------------------------------------------------------------------ SEARCH

type Crit =
  | { op: 'and'; of: Crit[] }
  | { op: 'or'; a: Crit; b: Crit }
  | { op: 'not'; a: Crit }
  | { op: 'all' }
  | { op: 'none' }
  | { op: 'kw'; kw: string; has: boolean }
  | { op: 'date'; field: 'internal' | 'sent'; cmp: 'before' | 'on' | 'since'; day: number }
  | { op: 'size'; cmp: 'larger' | 'smaller'; n: number }
  | { op: 'addr'; field: 'from' | 'to' | 'cc' | 'bcc'; text: string }
  | { op: 'subject'; text: string }
  | { op: 'header'; name: string; text: string }
  | { op: 'body'; text: string; whole: boolean }
  | { op: 'seq'; ranges: [number, number][] }
  | { op: 'uid'; ranges: [number, number][] }
  | { op: 'modseq'; min: number }

interface Ctx {
  e: MailboxEntry
  m: Message
  seq: number
  raw: () => Promise<Buffer>
  content: () => Promise<ParsedMessage>
}

const dayOf = (d: Date) => Math.floor(d.getTime() / 86_400_000)

function parseSearch(
  tokens: Token[],
  count: number,
  entries: MailboxEntry[],
  savedUids: number[] = [],
): Crit {
  let i = 0
  const maxUid = entries.length ? (entries[entries.length - 1] as MailboxEntry).uid : 0
  const str = () => {
    const t = tokens[i++]
    if (!t) throw new ImapSyntaxError('Missing search argument')
    return astring(t)
  }
  const date = () => {
    const d = parseImapDate(str())
    if (!d) throw new ImapSyntaxError('Bad date')
    return dayOf(d)
  }
  const one = (): Crit => {
    const t = tokens[i++]
    if (!t) throw new ImapSyntaxError('Missing search key')
    if (t.t === 'list') return { op: 'and', of: subParse(t.v) }
    const key = astring(t).toUpperCase()
    switch (key) {
      case 'ALL':
        return { op: 'all' }
      case 'ANSWERED':
      case 'DELETED':
      case 'DRAFT':
      case 'FLAGGED':
      case 'SEEN':
        return { op: 'kw', kw: `$${key.toLowerCase()}`, has: true }
      case 'UNANSWERED':
      case 'UNDELETED':
      case 'UNDRAFT':
      case 'UNFLAGGED':
      case 'UNSEEN':
        return { op: 'kw', kw: `$${key.slice(2).toLowerCase()}`, has: false }
      case 'NEW':
      case 'RECENT':
        return { op: 'none' }
      case 'OLD':
        return { op: 'all' }
      case 'KEYWORD':
      case 'UNKEYWORD': {
        const kw = keywordOf(str())
        return kw
          ? { op: 'kw', kw, has: key === 'KEYWORD' }
          : { op: key === 'KEYWORD' ? 'none' : 'all' }
      }
      case 'BEFORE':
      case 'ON':
      case 'SINCE':
        return { op: 'date', field: 'internal', cmp: key.toLowerCase() as 'before', day: date() }
      case 'SENTBEFORE':
      case 'SENTON':
      case 'SENTSINCE':
        return {
          op: 'date',
          field: 'sent',
          cmp: key.slice(4).toLowerCase() as 'before',
          day: date(),
        }
      case 'LARGER':
      case 'SMALLER':
        return { op: 'size', cmp: key.toLowerCase() as 'larger', n: Number(str()) }
      case 'FROM':
      case 'TO':
      case 'CC':
      case 'BCC':
        return { op: 'addr', field: key.toLowerCase() as 'from', text: str().toLowerCase() }
      case 'SUBJECT':
        return { op: 'subject', text: str().toLowerCase() }
      case 'HEADER':
        return { op: 'header', name: str(), text: str().toLowerCase() }
      case 'BODY':
        return { op: 'body', text: str().toLowerCase(), whole: false }
      case 'TEXT':
        return { op: 'body', text: str().toLowerCase(), whole: true }
      case 'NOT':
        return { op: 'not', a: one() }
      case 'OR': {
        const a = one()
        return { op: 'or', a, b: one() }
      }
      case 'UID': {
        const set = str()
        return { op: 'uid', ranges: maxUid ? parseSequenceSet(set, maxUid) : [] }
      }
      case '$':
        return { op: 'uid', ranges: savedUids.map((u) => [u, u] as [number, number]) }
      case 'MODSEQ': {
        // MODSEQ [entry-name entry-type] mod-sequence (RFC 7162 3.1.5); entries are ignored.
        let v = str()
        if (!/^\d+$/.test(v)) {
          str()
          v = str()
        }
        if (!/^\d+$/.test(v)) throw new ImapSyntaxError('Bad mod-sequence')
        return { op: 'modseq', min: Number(v) }
      }
      default:
        if (/^[0-9*:,]+$/.test(key))
          return { op: 'seq', ranges: count ? parseSequenceSet(key, count) : [] }
        throw new ImapSyntaxError(`Unknown search key ${key}`)
    }
  }
  const subParse = (toks: Token[]): Crit[] => {
    const saved = { tokens, i }
    tokens = toks
    i = 0
    const out: Crit[] = []
    while (i < tokens.length) out.push(one())
    tokens = saved.tokens
    i = saved.i
    return out
  }
  const all: Crit[] = []
  while (i < tokens.length) all.push(one())
  if (all.length === 0) throw new ImapSyntaxError('Missing search key')
  return { op: 'and', of: all }
}

async function matches(c: Crit, x: Ctx): Promise<boolean> {
  switch (c.op) {
    case 'and':
      for (const s of c.of) if (!(await matches(s, x))) return false
      return true
    case 'or':
      return (await matches(c.a, x)) || (await matches(c.b, x))
    case 'not':
      return !(await matches(c.a, x))
    case 'all':
      return true
    case 'none':
      return false
    case 'kw':
      return x.e.keywords.includes(c.kw) === c.has
    case 'date': {
      const d = c.field === 'internal' ? x.m.receivedAt : x.m.sentAt
      if (!d) return false
      const day = dayOf(d)
      return c.cmp === 'before' ? day < c.day : c.cmp === 'on' ? day === c.day : day >= c.day
    }
    case 'size':
      return c.cmp === 'larger' ? x.m.size > c.n : x.m.size < c.n
    case 'addr':
      return x.m[c.field].some((a) => `${a.name ?? ''} <${a.email}>`.toLowerCase().includes(c.text))
    case 'subject':
      return (x.m.subject ?? '').toLowerCase().includes(c.text)
    case 'header': {
      const raw = await x.raw()
      const root = parseMime(raw)
      const v = header(root, c.name)
      return (v ?? '').toLowerCase().includes(c.text) && v !== null
    }
    case 'body': {
      const content = await x.content()
      const text = `${content.text ?? ''}\n${content.html ?? ''}`.toLowerCase()
      if (text.includes(c.text)) return true
      if (!c.whole) return false
      const raw = await x.raw()
      const head = raw.subarray(0, parseMime(raw).bodyStart).toString('utf8').toLowerCase()
      return head.includes(c.text)
    }
    case 'seq':
      return inRanges(x.seq, c.ranges)
    case 'uid':
      return inRanges(x.e.uid, c.ranges)
    case 'modseq':
      return x.e.modseq >= c.min
  }
}
