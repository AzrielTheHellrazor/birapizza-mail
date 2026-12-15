import {
  SMTPServer,
  type SMTPServerAddress,
  type SMTPServerDataStream,
  type SMTPServerSession,
} from 'smtp-server'
import type { Logger } from '../lib/logger.js'
import type { AccountService } from '../services/accounts.js'
import type { MessageStore } from '../services/messages.js'
import {
  type AuthCheck,
  checkAuth,
  type DNSResolver,
  stripForgedAuthResults,
} from './auth-check.js'
import { IpLimiter, type IpLimitOptions } from './ip-limits.js'

export interface InboundSmtpOptions {
  /** Name we announce in the banner and in Received headers, e.g. mx.mail.bira.pizza */
  hostname: string
  maxMessageBytes: number
  maxRecipients?: number
  /** PEM key and certificate for STARTTLS. Without them STARTTLS is not offered. */
  tls?: { key: Buffer; cert: Buffer }
  accounts: AccountService
  store: MessageStore
  logger: Logger
  /** Called after a message has been stored for one recipient. */
  onDelivered?: (event: {
    accountId: string
    messageId: string
    raw: Buffer
    junk: boolean
  }) => void
  /** Verify SPF, DKIM and DMARC and act on the DMARC policy. Off unless set. */
  authChecks?: { resolver?: DNSResolver }
  /** Per client limits; unset means no limits beyond maxClients. */
  ipLimits?: IpLimitOptions
}

/** An error carrying an SMTP reply code, as smtp-server expects. */
function smtpError(code: number, message: string): Error {
  return Object.assign(new Error(message), { responseCode: code })
}

function readAll(stream: SMTPServerDataStream): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    stream.on('data', (c: Buffer) => chunks.push(c))
    stream.on('end', () => resolve(Buffer.concat(chunks)))
    stream.on('error', reject)
  })
}

/** Trace headers added on receipt (RFC 5321 4.4), with our authentication results. */
function traceHeaders(
  session: SMTPServerSession,
  hostname: string,
  recipient: string,
  authHeaders: string,
): string {
  const from = session.envelope.mailFrom ? session.envelope.mailFrom.address : ''
  const helo = session.hostNameAppearsAs || 'unknown'
  const proto = session.secure ? 'ESMTPS' : 'ESMTP'
  const date = new Date().toUTCString().replace('GMT', '+0000')
  return (
    `Return-Path: <${from}>\r\n` +
    `Delivered-To: ${recipient}\r\n` +
    authHeaders +
    `Received: from ${helo} (${session.clientHostname} [${session.remoteAddress}])\r\n` +
    `\tby ${hostname} (biramail) with ${proto} id ${session.id}\r\n` +
    `\tfor <${recipient}>; ${date}\r\n`
  )
}

/**
 * Inbound MX: accepts mail for existing accounts of active apps and stores it in their inbox.
 * No AUTH and no relaying on this listener; submission is a separate service.
 */
export function createInboundSmtp(opts: InboundSmtpOptions): SMTPServer {
  const maxRecipients = opts.maxRecipients ?? 100
  const limiter = opts.ipLimits ? new IpLimiter(opts.ipLimits) : null
  const admitted = new WeakSet<SMTPServerSession>()

  async function authenticateMessage(
    raw: Buffer,
    session: SMTPServerSession,
  ): Promise<AuthCheck | null> {
    if (!opts.authChecks) return null
    try {
      return await checkAuth({
        raw,
        ip: session.remoteAddress,
        helo: session.hostNameAppearsAs || '',
        sender: session.envelope.mailFrom ? session.envelope.mailFrom.address : '',
        hostname: opts.hostname,
        resolver: opts.authChecks.resolver,
      })
    } catch (err) {
      // A broken check must not lose mail: deliver without our verdict and let the filter decide.
      opts.logger.warn('smtp auth check failed', { session: session.id, error: String(err) })
      return null
    }
  }

  return new SMTPServer({
    name: opts.hostname,
    banner: 'biramail ESMTP',
    size: opts.maxMessageBytes,
    authOptional: true,
    disabledCommands: opts.tls ? ['AUTH'] : ['AUTH', 'STARTTLS'],
    ...(opts.tls ? { key: opts.tls.key, cert: opts.tls.cert } : {}),
    logger: false,
    maxClients: 200,
    socketTimeout: 60_000,

    onConnect(session: SMTPServerSession, callback) {
      if (!limiter) return callback()
      const res = limiter.connect(session.remoteAddress)
      if (!res.ok) {
        opts.logger.warn('smtp connection refused', {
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

    onRcptTo(address: SMTPServerAddress, session: SMTPServerSession, callback) {
      if (session.envelope.rcptTo.length >= maxRecipients) {
        return callback(smtpError(452, '4.5.3 Too many recipients'))
      }
      opts.accounts
        .findForDelivery(address.address)
        .then((found) => {
          if (found === 'unknown-domain') {
            return callback(smtpError(550, '5.7.1 Relaying denied'))
          }
          if (!found) return callback(smtpError(550, '5.1.1 No such user'))
          if (found.app.status !== 'active') {
            return callback(smtpError(550, '5.2.1 Mailbox disabled'))
          }
          callback()
        })
        .catch((err) => {
          opts.logger.error('smtp rcpt lookup failed', { error: String(err) })
          callback(smtpError(451, '4.3.0 Temporary lookup failure'))
        })
    },

    onData(stream: SMTPServerDataStream, session: SMTPServerSession, callback) {
      readAll(stream)
        .then(async (received) => {
          if (stream.sizeExceeded) {
            return callback(smtpError(552, '5.3.4 Message too big'))
          }
          const raw = stripForgedAuthResults(received, opts.hostname)
          const auth = await authenticateMessage(raw, session)
          const verdict = auth?.verdict ?? { action: 'accept' as const }
          if (auth) {
            opts.logger.info('smtp auth', {
              session: session.id,
              remote_ip: session.remoteAddress,
              spf: auth.result.spf ? auth.result.spf.status.result : 'none',
              dkim: auth.result.dkim.results.map((r) => r.status.result).join(',') || 'none',
              dmarc: auth.result.dmarc ? auth.result.dmarc.status.result : 'none',
              action: verdict.action,
            })
          }
          if (verdict.action === 'reject') {
            return callback(smtpError(550, `5.7.1 Rejected by ${verdict.reason}`))
          }
          const junk = verdict.action === 'junk'
          for (const rcpt of session.envelope.rcptTo) {
            const found = await opts.accounts.findForDelivery(rcpt.address)
            if (!found || found === 'unknown-domain') continue // removed since RCPT
            const withTrace = Buffer.concat([
              Buffer.from(
                traceHeaders(session, opts.hostname, found.account.address, auth?.headers ?? ''),
              ),
              raw,
            ])
            const mailboxIds = junk
              ? [(await opts.store.resolveMailbox(found.account.id, 'junk')).id]
              : undefined
            const message = await opts.store.deliver(found.account.id, withTrace, { mailboxIds })
            opts.logger.info('smtp delivered', {
              session: session.id,
              remote_ip: session.remoteAddress,
              account_id: found.account.id,
              message_id: message.id,
              size: withTrace.length,
              junk,
            })
            opts.onDelivered?.({
              accountId: found.account.id,
              messageId: message.id,
              raw: withTrace,
              junk,
            })
          }
          callback()
        })
        .catch((err) => {
          opts.logger.error('smtp delivery failed', { session: session.id, error: String(err) })
          callback(smtpError(451, '4.3.0 Temporary failure, try again later'))
        })
    },
  })
}
