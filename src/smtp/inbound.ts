import { simpleParser } from 'mailparser'
import {
  SMTPServer,
  type SMTPServerAddress,
  type SMTPServerDataStream,
  type SMTPServerSession,
} from 'smtp-server'
import type { Forwarder } from '../forwarding/forwarder.js'
import { Srs } from '../forwarding/srs.js'
import { brandName } from '../lib/brand.js'
import { hasFeature } from '../lib/features.js'
import type { Logger } from '../lib/logger.js'
import { CATCH_ALL_KEYWORD, plusKeyword } from '../lib/plus.js'
import { logTlsReport, parseTlsReport } from '../protocols/mta-sts.js'
import type { AccountService } from '../services/accounts.js'
import type { MessageStore } from '../services/messages.js'
import { QuotaExceededError, type QuotaService } from '../services/quota.js'
import { evaluateRules, headerMap, type RuleMessage } from '../services/rules.js'
import type { VacationService } from '../services/vacation.js'
import { type ParsedMessage, parseMessage } from '../store/parse.js'
import {
  type AuthCheck,
  checkAuth,
  type DNSResolver,
  dropHeaderFields,
  stripForgedAuthResults,
} from './auth-check.js'
import { IpLimiter, type IpLimitOptions } from './ip-limits.js'
import { type SpamChecker, type SpamResult, spamHeaders, spamVerdict } from './spam.js'

export interface InboundSmtpOptions {
  /** Name we announce in the banner and in Received headers, e.g. mail.example.com */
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
  /** Spam scanner (Rspamd). If it is down, mail is accepted unscanned. */
  spam?: SpamChecker
  /** Account forwarding. Without it forwarding settings are ignored. */
  forwarding?: { forwarder: Forwarder; srs: Srs }
  /** Address whose mail is TLS reports (RFC 8460): parsed and logged, never stored. */
  tlsReportAddress?: string
  /** Storage quotas: full mailboxes get 452 4.2.2 at RCPT, and a warning at 90%. */
  quota?: QuotaService
  /** Out-of-office replies (JMAP VacationResponse). */
  vacation?: VacationService
}

/** Rspamd score from which mail that reached its account through a catch-all is junk. */
export const CATCH_ALL_JUNK_SCORE = 4

/** Scanner headers a sender could set to look clean; ours replace them. */
const isSpamHeader = (name: string) =>
  name === 'x-spam' || name.startsWith('x-spam-') || name.startsWith('x-rspamd-')

/** An error carrying an SMTP reply code, as smtp-server expects. */
export function smtpError(code: number, message: string): Error {
  return Object.assign(new Error(message), { responseCode: code })
}

export function readAll(stream: SMTPServerDataStream): Promise<Buffer> {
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
  extraHeaders: string,
): string {
  const from = session.envelope.mailFrom ? session.envelope.mailFrom.address : ''
  const helo = session.hostNameAppearsAs || 'unknown'
  const proto = session.secure ? 'ESMTPS' : 'ESMTP'
  const date = new Date().toUTCString().replace('GMT', '+0000')
  return (
    `Return-Path: <${from}>\r\n` +
    `Delivered-To: ${recipient}\r\n` +
    extraHeaders +
    `Received: from ${helo} (${session.clientHostname} [${session.remoteAddress}])\r\n` +
    `\tby ${hostname} (${brandName()}) with ${proto} id ${session.id}\r\n` +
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

  async function scanMessage(raw: Buffer, session: SMTPServerSession): Promise<SpamResult | null> {
    if (!opts.spam) return null
    try {
      return await opts.spam.check({
        raw,
        ip: session.remoteAddress,
        helo: session.hostNameAppearsAs || '',
        from: session.envelope.mailFrom ? session.envelope.mailFrom.address : '',
        rcpt: session.envelope.rcptTo.map((r) => r.address),
        queueId: session.id,
        mta: opts.hostname,
      })
    } catch (err) {
      // Fail open: a scanner outage must not bounce or delay legitimate mail.
      opts.logger.warn('smtp spam scan failed', { session: session.id, error: String(err) })
      return null
    }
  }

  /** A bounce for mail we forwarded, addressed to a valid SRS address of ours. */
  function isSrsBounce(address: string): boolean {
    if (!opts.forwarding) return false
    const local = address.slice(0, address.lastIndexOf('@'))
    return Srs.isSrs(local) && opts.forwarding.srs.reverse(local) !== null
  }

  const reportSink = opts.tlsReportAddress?.toLowerCase()
  const isReportSink = (address: string) =>
    reportSink !== undefined && address.trim().toLowerCase() === reportSink

  async function readTlsReports(raw: Buffer, session: SMTPServerSession): Promise<void> {
    try {
      const parsed = await simpleParser(raw)
      const parts = parsed.attachments.filter(
        (a) => /tlsrpt|json|gzip/i.test(a.contentType) || /\.json(\.gz)?$/i.test(a.filename ?? ''),
      )
      if (parts.length === 0) throw new Error('no report attachment')
      for (const part of parts) logTlsReport(opts.logger, parseTlsReport(part.content), 'mail')
    } catch (err) {
      opts.logger.warn('tls report unreadable', {
        via: 'mail',
        session: session.id,
        from: session.envelope.mailFrom ? session.envelope.mailFrom.address : '',
        error: String(err),
      })
    }
  }

  return new SMTPServer({
    name: opts.hostname,
    banner: `${brandName()} ESMTP`,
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
      if (isReportSink(address.address)) return callback()
      opts.accounts
        .findForDelivery(address.address)
        .then(async (found) => {
          if (found === 'unknown-domain') {
            return callback(smtpError(550, '5.7.1 Relaying denied'))
          }
          if (!found && isSrsBounce(address.address)) return callback()
          if (!found) return callback(smtpError(550, '5.1.1 No such user'))
          if (found.app.status !== 'active' || !hasFeature(found.app, 'mailboxes')) {
            return callback(smtpError(550, '5.2.1 Mailbox disabled'))
          }
          // Full: a temporary failure, so the sender retries once there is room (decision Y4).
          if (opts.quota) {
            try {
              await opts.quota.assertRoom(found.account.id)
            } catch (err) {
              if (!(err instanceof QuotaExceededError)) throw err
              opts.logger.info('smtp rcpt over quota', {
                app_id: found.app.id,
                account_id: found.account.id,
                scope: err.scope,
              })
              return callback(smtpError(452, '4.2.2 Mailbox full, try again later'))
            }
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
          let raw = stripForgedAuthResults(received, opts.hostname)
          if (opts.spam) raw = dropHeaderFields(raw, isSpamHeader)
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
          const scan = await scanMessage(raw, session)
          const spam = scan ? spamVerdict(scan) : { action: 'accept' as const }
          if (scan) {
            opts.logger.info('smtp spam scan', {
              session: session.id,
              remote_ip: session.remoteAddress,
              score: scan.score,
              action: scan.action,
              symbols: scan.symbols.slice(0, 10).map((x) => x.name),
            })
          }
          if (spam.action === 'reject') return callback(smtpError(550, spam.message))
          if (spam.action === 'defer') return callback(smtpError(451, spam.message))
          const junk = verdict.action === 'junk' || spam.action === 'junk'
          const extraHeaders = (auth?.headers ?? '') + (scan ? spamHeaders(scan, junk) : '')
          // Parsed once, only when a rule or vacation reply needs it.
          let parsed: Promise<ParsedMessage> | undefined
          const parsedMessage = () => {
            parsed ??= parseMessage(raw)
            return parsed
          }
          const ruleMessage = async (): Promise<RuleMessage> => {
            const p = await parsedMessage()
            return {
              from: p.from.map((a) => a.email),
              to: p.to.map((a) => a.email),
              cc: p.cc.map((a) => a.email),
              subject: p.subject ?? '',
              size: raw.length,
              headers: headerMap(raw),
            }
          }
          for (const rcpt of session.envelope.rcptTo) {
            if (isReportSink(rcpt.address)) {
              await readTlsReports(raw, session)
              continue
            }
            const found = await opts.accounts.findForDelivery(rcpt.address)
            if (!found && isSrsBounce(rcpt.address)) {
              // The forwarding target rejected after accepting. The outbound queue already
              // reports synchronous failures; late bounces are only logged, never relayed on.
              opts.logger.info('smtp srs bounce dropped', {
                session: session.id,
                remote_ip: session.remoteAddress,
                size: raw.length,
              })
              continue
            }
            if (!found || found === 'unknown-domain') continue // removed since RCPT
            const sender = session.envelope.mailFrom ? session.envelope.mailFrom.address : ''
            // Filter rules (decision Y3) see non-junk mail only.
            const rules =
              !junk && found.account.rules.length > 0
                ? evaluateRules(found.account.rules, await ruleMessage())
                : null
            const ruleJunk = rules?.junk === true
            const withTrace = Buffer.concat([
              Buffer.from(
                traceHeaders(session, opts.hostname, found.account.address, extraHeaders),
              ),
              raw,
            ])
            if (rules && rules.forwardTo.length > 0 && !ruleJunk) {
              if (opts.forwarding && hasFeature(found.app, 'forwarding')) {
                await opts.forwarding.forwarder.forward({
                  app: found.app,
                  account: found.account,
                  sender,
                  raw: withTrace.subarray(withTrace.indexOf('\r\n') + 2),
                  previous: raw,
                  junk: false,
                  targets: rules.forwardTo,
                })
              }
            }
            if (rules?.discard) {
              opts.logger.info('smtp discarded by rule', {
                session: session.id,
                app_id: found.app.id,
                account_id: found.account.id,
                rules: rules.matched,
              })
              continue
            }
            const fwd =
              opts.forwarding && hasFeature(found.app, 'forwarding')
                ? await opts.forwarding.forwarder.forward({
                    app: found.app,
                    account: found.account,
                    sender: session.envelope.mailFrom ? session.envelope.mailFrom.address : '',
                    // Without our Return-Path: the next hop adds its own (RFC 5321 4.4).
                    raw: withTrace.subarray(withTrace.indexOf('\r\n') + 2),
                    previous: raw,
                    junk: junk || ruleJunk,
                  })
                : null
            if (fwd?.forwarded && !found.account.forwardKeepCopy) {
              opts.logger.info('smtp forwarded only', {
                session: session.id,
                app_id: found.app.id,
                account_id: found.account.id,
                outbound_id: fwd.outboundId,
              })
              continue
            }
            // Catch-all domains draw dictionary spam: a lower score already counts as junk.
            const rcptJunk =
              junk ||
              ruleJunk ||
              (found.catchAll === true && (scan?.score ?? 0) >= CATCH_ALL_JUNK_SCORE)
            const ruleBox =
              !rcptJunk && rules?.mailbox
                ? await opts.store.findMailboxByPath(found.account.id, rules.mailbox)
                : null
            // `ali+faturalar@` lands in a top-level "faturalar" folder when there is one.
            const tagBox =
              !rcptJunk && found.tag
                ? await opts.store.findMailboxByName(found.account.id, found.tag)
                : null
            const mailboxIds = rcptJunk
              ? [(await opts.store.resolveMailbox(found.account.id, 'junk')).id]
              : ruleBox
                ? [ruleBox.id]
                : tagBox
                  ? [tagBox.id]
                  : undefined
            const keywords = [
              ...(found.tag ? [plusKeyword(found.tag)] : []),
              ...(found.catchAll ? [CATCH_ALL_KEYWORD] : []),
              ...(rules && !rcptJunk ? rules.keywords : []),
            ]
            const message = await opts.store.deliver(found.account.id, withTrace, {
              mailboxIds,
              keywords,
            })
            opts.logger.info('smtp delivered', {
              session: session.id,
              remote_ip: session.remoteAddress,
              app_id: found.app.id,
              account_id: found.account.id,
              from: session.envelope.mailFrom ? session.envelope.mailFrom.address : '',
              to: found.account.address,
              message_id: message.id,
              size: withTrace.length,
              junk: rcptJunk,
              ...(found.tag ? { tag: found.tag } : {}),
              ...(found.catchAll ? { catch_all: true } : {}),
              ...(rules?.matched.length ? { rules: rules.matched } : {}),
            })
            if (opts.vacation && !rcptJunk) {
              await opts.vacation
                .maybeReply({
                  app: found.app,
                  account: found.account,
                  recipient: rcpt.address,
                  sender,
                  headers: headerMap(raw),
                  parsed: await parsedMessage(),
                  junk: rcptJunk,
                })
                .catch((err) => opts.logger.error('vacation reply error', { error: String(err) }))
            }
            if (opts.quota) {
              await opts.quota
                .checkWarning(found.account.id, opts.store)
                .catch((err) => opts.logger.error('quota warning failed', { error: String(err) }))
            }
            opts.onDelivered?.({
              accountId: found.account.id,
              messageId: message.id,
              raw: withTrace,
              junk: rcptJunk,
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
