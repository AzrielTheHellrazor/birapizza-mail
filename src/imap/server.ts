import { createServer, type Server, type Socket } from 'node:net'
import { createServer as createTlsServer } from 'node:tls'
import type { AccountAuthenticator } from '../jmap/auth.js'
import type { PushHub } from '../jmap/push.js'
import type { Logger } from '../lib/logger.js'
import { IpLimiter, type IpLimitOptions } from '../smtp/ip-limits.js'
import { ImapSession } from './session.js'
import type { ImapStore } from './store.js'

export interface ImapServerOptions {
  hostname: string
  store: ImapStore
  authenticator: AccountAuthenticator
  push?: PushHub
  logger: Logger
  tls?: { key: Buffer; cert: Buffer }
  /** Implicit TLS (port 993). Otherwise plain with STARTTLS (143). */
  secure?: boolean
  allowInsecureAuth?: boolean
  maxMessageBytes: number
  maxConnections?: number
  ipLimits?: IpLimitOptions
  idleTimeoutMs?: number
}

/** IMAP listener: one ImapSession per connection. */
export function createImapServer(o: ImapServerOptions): Server {
  const limiter = o.ipLimits ? new IpLimiter(o.ipLimits) : null
  let open = 0
  const max = o.maxConnections ?? 500

  const onConnection = (socket: Socket) => {
    const ip = socket.remoteAddress ?? ''
    if (open >= max) {
      socket.end('* BYE Too many connections\r\n')
      return
    }
    if (limiter) {
      const res = limiter.connect(ip)
      if (!res.ok) {
        o.logger.warn('imap connection refused', { remote_ip: ip, reason: res.reason })
        socket.end('* BYE Too many connections from your address\r\n')
        return
      }
    }
    open++
    socket.once('close', () => {
      open--
      limiter?.disconnect(ip)
    })
    socket.setKeepAlive(true, 60_000)
    new ImapSession(socket, {
      hostname: o.hostname,
      store: o.store,
      authenticator: o.authenticator,
      push: o.push,
      logger: o.logger,
      tls: o.tls,
      secure: o.secure ?? false,
      allowInsecureAuth: o.allowInsecureAuth,
      maxMessageBytes: o.maxMessageBytes,
      idleTimeoutMs: o.idleTimeoutMs,
    })
  }

  if (o.secure) {
    if (!o.tls) throw new Error('IMAP over TLS needs a key and certificate')
    const server = createTlsServer({ key: o.tls.key, cert: o.tls.cert }, onConnection)
    server.on('tlsClientError', () => {})
    return server as unknown as Server
  }
  return createServer(onConnection)
}
