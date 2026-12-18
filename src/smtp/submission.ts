import { randomUUID } from 'node:crypto'
import {
  SMTPServer,
  type SMTPServerAddress,
  type SMTPServerAuthentication,
  type SMTPServerDataStream,
  type SMTPServerSession,
} from 'smtp-server'
import type { App, MailAccount } from '../db/schema.js'
import type { AccountAuthenticator } from '../jmap/auth.js'
import { brandName } from '../lib/brand.js'
import { ApiError } from '../lib/errors.js'
import type { Logger } from '../lib/logger.js'
import { isOwnSender } from '../lib/plus.js'
import { futureReleaseArgs, HoldError, holdUntil } from '../lib/release.js'
import type { OutboundQueue } from '../outbound/queue.js'
import { parseMessage } from '../store/parse.js'
import { dropHeaderFields } from './auth-check.js'
import { readAll, smtpError } from './inbound.js'
import { IpLimiter, type IpLimitOptions } from './ip-limits.js'

export interface SubmissionSmtpOptions {
  /** Name in the banner and in our Received header. */
  hostname: string
  maxMessageBytes: number
  maxRecipients?: number
  /** PEM key and certificate. Required in production: AUTH is only offered over TLS. */
  tls?: { key: Buffer; cert: Buffer }
  /** Implicit TLS (port 465). Otherwise STARTTLS (port 587). */
  secure?: boolean
  /** Tests only: allow AUTH without TLS. */
  allowInsecureAuth?: boolean
  authenticator: AccountAuthenticator
  queue: OutboundQueue
  logger: Logger
  ipLimits?: IpLimitOptions
}

interface Authed {
  account: MailAccount
  app: App
}

const ADDRESS = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/

/** Header block of a raw message (up to the first empty line), lowercased names. */
function headerNames(raw: Buffer): Set<string> {
  const text = raw.toString('latin1')
  const end = text.search(/\r?\n\r?\n/)
  const head = end === -1 ? text : text.slice(0, end)
  const names = new Set<string>()
  for (const line of head.split(/\r?\n/)) {
    const m = /^([!-9;-~]+):/.exec(line)
    if (m?.[1]) names.add(m[1].toLowerCase())
  }
  return names
}

/** RFC 5322 date in UTC, e.g. `Tue, 15 Dec 2026 19:30:00 +0000`. */
const rfc5322Date = (d = new Date()) => d.toUTCString().replace('GMT', '+0000')

/**
 * Message submission (RFC 6409) for mail clients: port 587 with STARTTLS or 465 with
 * implicit TLS. Accounts log in with their address and password and may only send as
 * themselves. Accepted mail goes into the outbound queue like the send API's; clients keep
 * their own copy in Sent (IMAP APPEND), as with any submission server.
 */
export function createSubmissionSmtp(opts: SubmissionSmtpOptions): SMTPServer {
  const maxRecipients = opts.maxRecipients ?? 100
  const limiter = opts.ipLimits ? new IpLimiter(opts.ipLimits) : null
  const admitted = new WeakSet<SMTPServerSession>()
  const authed = new WeakMap<SMTPServerSession, Authed>()
  /** FUTURERELEASE hold of the current transaction (RFC 4865). */
  const holds = new WeakMap<SMTPServerSession, Date | null>()

  const server = new SMTPServer({
    name: opts.hostname,
    banner: `${brandName()} submission`,
    secure: opts.secure ?? false,
    ...(opts.tls ? { key: opts.tls.key, cert: opts.tls.cert } : {}),
    hideSTARTTLS: !opts.tls,
    authMethods: ['PLAIN', 'LOGIN'],
    authOptional: false,
    allowInsecureAuth: opts.allowInsecureAuth ?? false,
    size: opts.maxMessageBytes,
    logger: false,
    maxClients: 100,
    socketTimeout: 120_000,

    onConnect(session: SMTPServerSession, callback) {
      if (!limiter) return callback()
      const res = limiter.connect(session.remoteAddress)
      if (!res.ok) {
        opts.logger.warn('submission connection refused', {
          remote_ip: session.remoteAddress,
          reason: res.reason,
        })
        return callback(smtpError(421, '4.7.0 Too many connections, try again later'))
      }
      admitted.add(session)
      callback()
    },

    onClose(session: SMTPServerSession) {
      if (limiter && admitted.delete(session)) limiter.disconnect(session.remoteAddress)
    },

    onAuth(auth: SMTPServerAuthentication, session: SMTPServerSession, callback) {
      const username = auth.username ?? ''
      const password = auth.password ?? ''
      opts.authenticator
        .verify(username, password)
        .then((res) => {
          if (!res.ok) {
            opts.logger.warn('submission auth failed', {
              remote_ip: session.remoteAddress,
              username: username.slice(0, 200),
              reason: res.reason,
            })
            if (res.reason === 'locked') {
              return callback(smtpError(454, '4.7.0 Too many failed logins, try again later'))
            }
            if (res.reason === 'suspended') {
              return callback(smtpError(535, '5.7.8 Account disabled'))
            }
            return callback(smtpError(535, '5.7.8 Authentication credentials invalid'))
          }
          authed.set(session, { account: res.account, app: res.app })
          opts.logger.info('submission login', {
            app_id: res.app.id,
            account_id: res.account.id,
            remote_ip: session.remoteAddress,
          })
          callback(null, { user: res.account.id })
        })
        .catch((err) => {
          opts.logger.error('submission auth error', { error: String(err) })
          callback(smtpError(454, '4.7.0 Temporary authentication failure'))
        })
    },

    onMailFrom(address: SMTPServerAddress, session: SMTPServerSession, callback) {
      const who = authed.get(session)
      if (!who) return callback(smtpError(530, '5.7.0 Authentication required'))
      if (!isOwnSender(who.account, address.address)) {
        return callback(smtpError(553, `5.7.1 You may only send as <${who.account.address}>`))
      }
      try {
        holds.set(session, holdUntil(address.args || null))
      } catch (err) {
        if (err instanceof HoldError) return callback(smtpError(501, `5.5.4 ${err.message}`))
        throw err
      }
      callback()
    },

    onRcptTo(address: SMTPServerAddress, session: SMTPServerSession, callback) {
      if (session.envelope.rcptTo.length >= maxRecipients) {
        return callback(smtpError(452, '4.5.3 Too many recipients'))
      }
      if (!ADDRESS.test(address.address)) {
        return callback(smtpError(553, '5.1.3 Bad recipient address syntax'))
      }
      callback()
    },

    onData(stream: SMTPServerDataStream, session: SMTPServerSession, callback) {
      const who = authed.get(session)
      readAll(stream)
        .then(async (received) => {
          if (stream.sizeExceeded) return callback(smtpError(552, '5.3.4 Message too big'))
          if (!who) return callback(smtpError(530, '5.7.0 Authentication required'))
          const parsed = await parseMessage(received)
          const address = (parsed.from[0]?.email ?? '').toLowerCase()
          if (parsed.from.length !== 1 || !isOwnSender(who.account, address)) {
            const own = who.account.address
            return callback(smtpError(550, `5.7.1 From header must be <${own}>`))
          }
          const mailFrom = (session.envelope.mailFrom || { address }).address.toLowerCase()

          // Submission fixups (RFC 6409 section 8): Date and Message-ID when missing, and
          // never pass Bcc on to the recipients.
          const names = headerNames(received)
          let fixups = ''
          if (!names.has('date')) fixups += `Date: ${rfc5322Date()}\r\n`
          if (!names.has('message-id')) {
            fixups += `Message-ID: <${randomUUID()}@${address.slice(address.indexOf('@') + 1)}>\r\n`
          }
          // Our hop, without the client's IP address (it would reveal the user's location).
          const received1 =
            `Received: from authenticated-user by ${opts.hostname} (${brandName()})\r\n` +
            `\twith ${session.secure ? 'ESMTPSA' : 'ESMTPA'} id ${session.id}; ${rfc5322Date()}\r\n`
          const raw = Buffer.concat([
            Buffer.from(received1 + fixups),
            dropHeaderFields(received, (name) => name === 'bcc'),
          ])

          const recipients = session.envelope.rcptTo.map((r) => r.address)
          const scheduledAt = holds.get(session) ?? null
          const queued = await opts.queue.enqueue({
            scheduledAt,
            app: who.app,
            accountId: who.account.id,
            mailFrom,
            recipients,
            raw,
            summary: {
              fromHeader: address,
              subject: parsed.subject ?? '',
              to: parsed.to.map((a) => a.email),
              cc: parsed.cc.map((a) => a.email),
              bcc: parsed.bcc.map((a) => a.email),
              replyTo: parsed.replyTo.map((a) => a.email),
              tags: [],
            },
          })
          opts.logger.info('submission accepted', {
            app_id: who.app.id,
            account_id: who.account.id,
            message_id: queued.message.id,
            from: address,
            recipients: recipients.length,
            size: raw.length,
            ...(scheduledAt ? { hold_until: scheduledAt.toISOString() } : {}),
          })
          callback(
            null,
            scheduledAt
              ? `2.0.0 Held until ${scheduledAt.toISOString()} as ${queued.message.id}`
              : `2.0.0 Queued as ${queued.message.id}`,
          )
        })
        .catch((err) => {
          if (err instanceof ApiError) {
            opts.logger.warn('submission refused', {
              app_id: who?.app.id,
              account_id: who?.account.id,
              code: err.code,
              reason: err.message,
            })
            if (err.status === 429) return callback(smtpError(451, `4.7.1 ${err.message}`))
            if (err.code === 'sending_paused')
              return callback(smtpError(554, `5.7.1 ${err.message}`))
            if (err.status >= 500) return callback(smtpError(451, '4.3.0 Temporary failure'))
            return callback(smtpError(550, `5.7.1 ${err.message}`))
          }
          opts.logger.error('submission failed', { session: session.id, error: String(err) })
          callback(smtpError(451, '4.3.0 Temporary failure, try again later'))
        })
    },
  })
  advertiseFutureRelease(server)
  return server
}

/**
 * Adds `FUTURERELEASE` to the EHLO reply. smtp-server has no option for extra EHLO keywords, so
 * each connection's 250 multi-line EHLO response (the only one listing PIPELINING) gets it.
 */
function advertiseFutureRelease(server: SMTPServer) {
  type Conn = { send(code: number, data: unknown, context?: unknown): unknown }
  const connections = (server as unknown as { connections: Set<Conn> }).connections
  const add = connections.add.bind(connections)
  connections.add = (conn: Conn) => {
    const send = conn.send.bind(conn)
    conn.send = (code, data, context) => {
      if (code === 250 && Array.isArray(data) && data.includes('PIPELINING')) {
        data = [...data, `FUTURERELEASE ${futureReleaseArgs().join(' ')}`]
      }
      return send(code, data, context)
    }
    return add(conn)
  }
}
