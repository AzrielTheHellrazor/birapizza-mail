import type { Socket } from 'node:net'
import { TLSSocket } from 'node:tls'
import type { App, MailAccount } from '../db/schema.js'
import type { ImapStore } from '../imap/store.js'
import type { AccountAuthenticator } from '../jmap/auth.js'
import { brandName } from '../lib/brand.js'
import type { Logger } from '../lib/logger.js'

export interface Pop3SessionOptions {
  hostname: string
  store: ImapStore
  authenticator: AccountAuthenticator
  logger: Logger
  /** For STLS. Without it STLS is not offered. */
  tls?: { key: Buffer; cert: Buffer }
  /** Implicit TLS (port 995). */
  secure: boolean
  allowInsecureAuth?: boolean
  idleTimeoutMs?: number
}

interface DropEntry {
  messageId: string
  size: number
  deleted: boolean
}

const MAX_LINE = 8 * 1024

/**
 * One POP3 connection (RFC 1939 with CAPA, RFC 2449; STLS, RFC 2595; SASL PLAIN, RFC 5034).
 * The maildrop is the account's inbox as it was at login. DELE marks messages; they are removed
 * from the inbox only when the client ends with QUIT (the UPDATE state). RETR marks a message
 * read, so it shows as read in IMAP and JMAP clients too.
 */
export class Pop3Session {
  private socket: Socket
  private state: 'auth' | 'transaction' | 'closed' = 'auth'
  private buffer = ''
  private user: string | null = null
  private account: MailAccount | null = null
  private app: App | null = null
  private inboxId: string | null = null
  private drop: DropEntry[] = []
  private saslWait = false
  private chain: Promise<void> = Promise.resolve()
  private timer: NodeJS.Timeout | null = null

  constructor(
    socket: Socket,
    private readonly o: Pop3SessionOptions,
  ) {
    this.socket = socket
    this.attach(socket)
    this.write(`+OK ${o.hostname} ${brandName()} POP3 ready\r\n`)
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

  private get mayAuth() {
    return this.tlsActive || this.o.allowInsecureAuth === true
  }

  private write(data: string | Buffer) {
    if (this.state === 'closed' || this.socket.destroyed) return
    this.socket.write(data)
  }

  private touch() {
    if (this.timer) clearTimeout(this.timer)
    // RFC 1939: the autologout timer must be at least 10 minutes.
    this.timer = setTimeout(
      () => {
        this.write('-ERR Autologout; idle for too long\r\n')
        this.socket.end()
      },
      this.o.idleTimeoutMs ?? 10 * 60_000,
    )
  }

  private close() {
    if (this.timer) clearTimeout(this.timer)
    // Without QUIT nothing is deleted (RFC 1939 section 6).
    this.state = 'closed'
  }

  private onData(chunk: Buffer) {
    this.touch()
    this.buffer += chunk.toString('latin1')
    if (this.buffer.length > MAX_LINE && !this.buffer.includes('\n')) {
      this.write('-ERR Line too long\r\n')
      this.socket.end()
      return
    }
    let nl = this.buffer.indexOf('\n')
    while (nl !== -1) {
      const line = this.buffer.slice(0, nl).replace(/\r$/, '')
      this.buffer = this.buffer.slice(nl + 1)
      this.chain = this.chain
        .then(() => this.handle(line))
        .catch((err) => {
          this.o.logger.error('pop3 command failed', { error: String(err) })
          this.write('-ERR Internal error\r\n')
        })
      // STLS swaps the socket; bytes already buffered behind it must not run as commands.
      if (/^STLS\s*$/i.test(line)) {
        this.buffer = ''
        break
      }
      nl = this.buffer.indexOf('\n')
    }
  }

  private capabilities(): string[] {
    const caps = ['TOP', 'UIDL', 'RESP-CODES', 'PIPELINING', 'AUTH-RESP-CODE']
    if (this.state === 'auth') {
      if (!this.tlsActive && this.o.tls) caps.push('STLS')
      if (this.mayAuth) caps.push('USER', 'SASL PLAIN')
    }
    caps.push('EXPIRE NEVER', 'LOGIN-DELAY 0', `IMPLEMENTATION ${brandName()}`)
    return caps
  }

  private async handle(line: string): Promise<void> {
    if (this.state === 'closed') return
    if (this.saslWait) {
      this.saslWait = false
      if (line === '*') return this.write('-ERR Authentication canceled\r\n')
      return this.plain(line)
    }
    const sp = line.indexOf(' ')
    const cmd = (sp === -1 ? line : line.slice(0, sp)).toUpperCase()
    const arg = sp === -1 ? '' : line.slice(sp + 1)
    const args = arg.split(' ').filter(Boolean)

    switch (cmd) {
      case 'CAPA':
        return this.write(
          `+OK Capability list follows\r\n${this.capabilities().join('\r\n')}\r\n.\r\n`,
        )
      case 'NOOP':
        return this.write(this.state === 'transaction' ? '+OK\r\n' : '-ERR Not logged in\r\n')
      case 'QUIT':
        return this.quit()
    }

    if (this.state === 'auth') {
      switch (cmd) {
        case 'STLS':
          return this.startTls()
        case 'USER':
          if (!this.mayAuth) return this.write('-ERR [AUTH] Use STLS first\r\n')
          if (!arg) return this.write('-ERR Missing user name\r\n')
          this.user = arg.trim()
          return this.write('+OK Send PASS\r\n')
        case 'PASS':
          if (!this.mayAuth) return this.write('-ERR [AUTH] Use STLS first\r\n')
          if (!this.user) return this.write('-ERR Send USER first\r\n')
          return this.login(this.user, arg)
        case 'AUTH': {
          if (args.length === 0) return this.write('+OK\r\nPLAIN\r\n.\r\n')
          if (!this.mayAuth) return this.write('-ERR [AUTH] Use STLS first\r\n')
          if (args[0]?.toUpperCase() !== 'PLAIN') {
            return this.write('-ERR Unsupported mechanism\r\n')
          }
          if (args[1] && args[1] !== '=') return this.plain(args[1])
          this.saslWait = true
          return this.write('+ \r\n')
        }
        default:
          return this.write('-ERR Not logged in\r\n')
      }
    }

    switch (cmd) {
      case 'STAT': {
        const live = this.live()
        return this.write(`+OK ${live.length} ${live.reduce((n, e) => n + e.size, 0)}\r\n`)
      }
      case 'LIST':
      case 'UIDL': {
        const show = (n: number, e: DropEntry) =>
          cmd === 'LIST' ? `${n} ${e.size}` : `${n} ${e.messageId}`
        if (args[0]) {
          const found = this.entry(args[0])
          if (typeof found === 'string') return this.write(`-ERR ${found}\r\n`)
          return this.write(`+OK ${show(found.n, found.e)}\r\n`)
        }
        const lines = this.drop.map((e, i) => (e.deleted ? null : show(i + 1, e))).filter(Boolean)
        return this.write(`+OK\r\n${lines.map((l) => `${l}\r\n`).join('')}.\r\n`)
      }
      case 'RETR':
      case 'TOP': {
        const found = this.entry(args[0] ?? '')
        if (typeof found === 'string') return this.write(`-ERR ${found}\r\n`)
        let lines: number | null = null
        if (cmd === 'TOP') {
          lines = Number(args[1])
          if (!Number.isInteger(lines) || lines < 0) return this.write('-ERR Bad line count\r\n')
        }
        return this.retrieve(found.e, lines)
      }
      case 'DELE': {
        const found = this.entry(args[0] ?? '')
        if (typeof found === 'string') return this.write(`-ERR ${found}\r\n`)
        found.e.deleted = true
        return this.write(`+OK Message ${found.n} deleted\r\n`)
      }
      case 'RSET':
        for (const e of this.drop) e.deleted = false
        return this.write(`+OK ${this.drop.length} messages\r\n`)
      default:
        return this.write('-ERR Unknown command\r\n')
    }
  }

  private live() {
    return this.drop.filter((e) => !e.deleted)
  }

  private entry(arg: string): { n: number; e: DropEntry } | string {
    const n = Number(arg)
    if (!/^\d+$/.test(arg) || !Number.isInteger(n)) return 'Bad message number'
    const e = this.drop[n - 1]
    if (!e) return 'No such message'
    if (e.deleted) return 'Message already deleted'
    return { n, e }
  }

  private startTls() {
    if (this.tlsActive || !this.o.tls) return this.write('-ERR STLS not available\r\n')
    this.write('+OK Begin TLS negotiation\r\n')
    const plain = this.socket
    plain.removeAllListeners('data')
    this.buffer = ''
    const secure = new TLSSocket(plain, {
      isServer: true,
      key: this.o.tls.key,
      cert: this.o.tls.cert,
    })
    this.socket = secure
    this.attach(secure)
  }

  private async plain(b64: string) {
    const parts = Buffer.from(b64, 'base64').toString('utf8').split('\0')
    if (parts.length !== 3) return this.write('-ERR [AUTH] Malformed credentials\r\n')
    const [authz, user, pass] = parts as [string, string, string]
    if (authz && authz.toLowerCase() !== user.toLowerCase()) {
      return this.write('-ERR [AUTH] Cannot act as another user\r\n')
    }
    return this.login(user, pass)
  }

  private async login(username: string, password: string) {
    const res = await this.o.authenticator.verify(username, password)
    if (!res.ok) {
      this.o.logger.warn('pop3 auth failed', {
        username: username.slice(0, 200),
        reason: res.reason,
        remote_ip: this.socket.remoteAddress,
      })
      this.user = null
      if (res.reason === 'locked') {
        return this.write('-ERR [SYS/TEMP] Too many failed logins, try later\r\n')
      }
      return this.write('-ERR [AUTH] Invalid credentials\r\n')
    }
    const inbox = await this.o.store.findMailbox(res.account.id, 'INBOX')
    if (!inbox) return this.write('-ERR [SYS/PERM] No inbox\r\n')
    const entries = await this.o.store.entries(inbox.id)
    const loaded = await this.o.store.loadMessages(
      res.account.id,
      entries.map((e) => e.messageId),
    )
    this.drop = entries
      .filter((e) => loaded.has(e.messageId))
      .map((e) => ({
        messageId: e.messageId,
        size: loaded.get(e.messageId)?.size ?? 0,
        deleted: false,
      }))
    this.account = res.account
    this.app = res.app
    this.inboxId = inbox.id
    this.state = 'transaction'
    this.o.logger.info('pop3 login', {
      app_id: res.app.id,
      account_id: res.account.id,
      remote_ip: this.socket.remoteAddress,
      messages: this.drop.length,
    })
    this.write(`+OK ${this.drop.length} messages\r\n`)
  }

  private async retrieve(e: DropEntry, topLines: number | null) {
    const account = this.account as MailAccount
    const message = (await this.o.store.loadMessages(account.id, [e.messageId])).get(e.messageId)
    if (!message) return this.write('-ERR Message is gone\r\n')
    let raw = (await this.o.store.messages.raw(message)).toString('latin1')
    if (topLines !== null) {
      const sep = /\r?\n\r?\n/.exec(raw)
      if (sep) {
        const head = raw.slice(0, sep.index + sep[0].length)
        const body = raw.slice(sep.index + sep[0].length).split(/\r?\n/)
        raw = head + body.slice(0, topLines).join('\r\n')
      }
    } else {
      await this.o.store.storeFlags(account.id, [e.messageId], 'add', ['$seen'])
    }
    // CRLF line ends and dot-stuffing (RFC 1939 section 3).
    const lines = raw.replace(/\r?\n$/, '').split(/\r?\n/)
    const body = lines.map((l) => (l.startsWith('.') ? `.${l}` : l)).join('\r\n')
    this.write(Buffer.from(`+OK ${e.size} octets\r\n${body}\r\n.\r\n`, 'latin1'))
  }

  private async quit() {
    if (this.state === 'transaction' && this.account && this.inboxId) {
      const doomed = this.drop.filter((e) => e.deleted).map((e) => e.messageId)
      if (doomed.length > 0) {
        await this.o.store.storeFlags(this.account.id, doomed, 'add', ['$deleted'])
        await this.o.store.expunge(this.account.id, this.inboxId, doomed)
        // A message that also lives in another mailbox survives there, without the flag.
        await this.o.store.storeFlags(this.account.id, doomed, 'remove', ['$deleted'])
        this.o.logger.info('pop3 deleted', {
          app_id: this.app?.id,
          account_id: this.account.id,
          count: doomed.length,
        })
      }
    }
    this.write(`+OK ${this.o.hostname} ${brandName()} POP3 signing off\r\n`)
    this.state = 'closed'
    this.socket.end()
  }
}
