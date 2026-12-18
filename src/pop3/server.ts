import { createServer, type Server, type Socket } from 'node:net'
import { createServer as createTlsServer } from 'node:tls'
import type { ImapStore } from '../imap/store.js'
import type { AccountAuthenticator } from '../jmap/auth.js'
import type { Logger } from '../lib/logger.js'
import { IpLimiter, type IpLimitOptions } from '../smtp/ip-limits.js'
import { Pop3Session } from './session.js'

export interface Pop3ServerOptions {
  hostname: string
  store: ImapStore
  authenticator: AccountAuthenticator
  logger: Logger
  tls?: { key: Buffer; cert: Buffer }
  /** Implicit TLS (port 995). Otherwise plain with STLS (110). */
  secure?: boolean
  allowInsecureAuth?: boolean
  maxConnections?: number
  ipLimits?: IpLimitOptions
  idleTimeoutMs?: number
}

/** POP3 listener: one Pop3Session per connection. */
export function createPop3Server(o: Pop3ServerOptions): Server {
  const limiter = o.ipLimits ? new IpLimiter(o.ipLimits) : null
  let open = 0
  const max = o.maxConnections ?? 200

  const onConnection = (socket: Socket) => {
    const ip = socket.remoteAddress ?? ''
    if (open >= max) {
      socket.end('-ERR [SYS/TEMP] Too many connections\r\n')
      return
    }
    if (limiter) {
      const res = limiter.connect(ip)
      if (!res.ok) {
        o.logger.warn('pop3 connection refused', { remote_ip: ip, reason: res.reason })
        socket.end('-ERR [SYS/TEMP] Too many connections from your address\r\n')
        return
      }
    }
    open++
    socket.once('close', () => {
      open--
      limiter?.disconnect(ip)
    })
    socket.setKeepAlive(true, 60_000)
    new Pop3Session(socket, {
      hostname: o.hostname,
      store: o.store,
      authenticator: o.authenticator,
      logger: o.logger,
      tls: o.tls,
      secure: o.secure ?? false,
      allowInsecureAuth: o.allowInsecureAuth,
      idleTimeoutMs: o.idleTimeoutMs,
    })
  }

  if (o.secure) {
    if (!o.tls) throw new Error('POP3 over TLS needs a key and certificate')
    const server = createTlsServer({ key: o.tls.key, cert: o.tls.cert }, onConnection)
    server.on('tlsClientError', () => {})
    return server as unknown as Server
  }
  return createServer(onConnection)
}
