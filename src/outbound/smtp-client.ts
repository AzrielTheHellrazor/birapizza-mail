import { promises as dns } from 'node:dns'
import { isIP } from 'node:net'
import SMTPConnection from 'nodemailer/lib/smtp-connection/index.js'

export interface DeliveryAttempt {
  host: string
  port: number
  /** Our HELO/EHLO name. */
  helo: string
  mailFrom: string
  recipients: string[]
  raw: Buffer
  timeoutMs?: number
  /** Connect to an IPv4 address of `host` only (TLS still uses `host` as the server name). */
  ipv4Only?: boolean
  /**
   * MTA-STS enforce: STARTTLS is required and the certificate must be valid for `host`.
   * Without it TLS is opportunistic and unverified.
   */
  requireTls?: boolean
}

export interface RecipientResult {
  address: string
  /** 'ok' = accepted, 'perm' = 5xx, 'temp' = 4xx or connection problem. */
  outcome: 'ok' | 'perm' | 'temp'
  response: string
}

type SmtpError = Error & { responseCode?: number; response?: string; code?: string }

function classify(err: SmtpError): 'perm' | 'temp' {
  return err.responseCode && err.responseCode >= 500 && err.responseCode < 600 ? 'perm' : 'temp'
}

function describe(err: SmtpError): string {
  return err.response ?? `${err.code ?? 'ERROR'} ${err.message}`
}

/**
 * One SMTP transaction to one host: opportunistic STARTTLS (certificates are not verified, as is
 * usual between MTAs without MTA-STS/DANE; with `requireTls` they are), then MAIL/RCPT/DATA. Never throws; every recipient
 * gets an outcome.
 */
export async function deliverToHost(a: DeliveryAttempt): Promise<RecipientResult[]> {
  let address = a.host
  if (a.ipv4Only && !isIP(a.host)) {
    try {
      const v4 = await dns.resolve4(a.host)
      if (!v4[0]) throw new Error('no A record')
      address = v4[0]
    } catch (err) {
      return a.recipients.map((r) => ({
        address: r,
        outcome: 'temp' as const,
        response: `no IPv4 address for ${a.host}: ${(err as Error).message}`,
      }))
    }
  }
  return session(a, address)
}

function session(a: DeliveryAttempt, address: string): Promise<RecipientResult[]> {
  const timeout = a.timeoutMs ?? 60_000
  const conn = new SMTPConnection({
    host: address,
    servername: a.host,
    port: a.port,
    name: a.helo,
    secure: false,
    opportunisticTLS: !a.requireTls,
    requireTLS: a.requireTls ?? false,
    tls: { rejectUnauthorized: a.requireTls ?? false, servername: a.host },
    connectionTimeout: Math.min(timeout, 30_000),
    greetingTimeout: Math.min(timeout, 30_000),
    socketTimeout: timeout,
  })
  const all = (outcome: 'perm' | 'temp', response: string) =>
    a.recipients.map((address) => ({ address, outcome, response }))

  return new Promise((resolve) => {
    let settled = false
    const finish = (results: RecipientResult[]) => {
      if (settled) return
      settled = true
      try {
        conn.quit()
      } catch {
        conn.close()
      }
      resolve(results)
    }
    conn.on('error', (err: SmtpError) => finish(all('temp', describe(err))))
    conn.connect((err?: SmtpError) => {
      if (err) return finish(all(classify(err), describe(err)))
      conn.send({ from: a.mailFrom, to: a.recipients }, a.raw, (sendErr, info) => {
        if (sendErr) {
          const e = sendErr as SmtpError
          // A rejected RCPT for every recipient also lands here; nodemailer keeps per-rcpt errors.
          const perRcpt = (
            e as unknown as { rejectedErrors?: (SmtpError & { recipient?: string })[] }
          ).rejectedErrors
          if (perRcpt?.length) {
            return finish(
              a.recipients.map((address) => {
                const r = perRcpt.find((x) => x.recipient === address)
                return r
                  ? { address, outcome: classify(r), response: describe(r) }
                  : { address, outcome: classify(e), response: describe(e) }
              }),
            )
          }
          return finish(all(classify(e), describe(e)))
        }
        const rejected = new Map(
          (info.rejectedErrors ?? []).map((r) => [
            (r as SmtpError & { recipient?: string }).recipient ?? '',
            r as SmtpError,
          ]),
        )
        finish(
          a.recipients.map((address) => {
            const r = rejected.get(address)
            if (r) return { address, outcome: classify(r), response: describe(r) }
            if (info.rejected.includes(address)) {
              return { address, outcome: 'perm' as const, response: 'rejected' }
            }
            return { address, outcome: 'ok' as const, response: info.response }
          }),
        )
      })
    })
  })
}
