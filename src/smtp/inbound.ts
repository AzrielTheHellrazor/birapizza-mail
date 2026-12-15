import {
  SMTPServer,
  type SMTPServerAddress,
  type SMTPServerDataStream,
  type SMTPServerSession,
} from 'smtp-server'
import type { Logger } from '../lib/logger.js'
import type { AccountService } from '../services/accounts.js'
import type { MessageStore } from '../services/messages.js'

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
  onDelivered?: (event: { accountId: string; messageId: string; raw: Buffer }) => void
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

/** Trace headers added on receipt (RFC 5321 4.4). */
function traceHeaders(session: SMTPServerSession, hostname: string, recipient: string): string {
  const from = session.envelope.mailFrom ? session.envelope.mailFrom.address : ''
  const helo = session.hostNameAppearsAs || 'unknown'
  const proto = session.secure ? 'ESMTPS' : 'ESMTP'
  const date = new Date().toUTCString().replace('GMT', '+0000')
  return (
    `Return-Path: <${from}>\r\n` +
    `Delivered-To: ${recipient}\r\n` +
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
        .then(async (raw) => {
          if (stream.sizeExceeded) {
            return callback(smtpError(552, '5.3.4 Message too big'))
          }
          for (const rcpt of session.envelope.rcptTo) {
            const found = await opts.accounts.findForDelivery(rcpt.address)
            if (!found || found === 'unknown-domain') continue // removed since RCPT
            const withTrace = Buffer.concat([
              Buffer.from(traceHeaders(session, opts.hostname, found.account.address)),
              raw,
            ])
            const message = await opts.store.deliver(found.account.id, withTrace)
            opts.logger.info('smtp delivered', {
              session: session.id,
              remote_ip: session.remoteAddress,
              account_id: found.account.id,
              message_id: message.id,
              size: withTrace.length,
            })
            opts.onDelivered?.({
              accountId: found.account.id,
              messageId: message.id,
              raw: withTrace,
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
