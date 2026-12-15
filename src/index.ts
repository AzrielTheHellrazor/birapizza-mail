import { readFileSync } from 'node:fs'
import { serve } from '@hono/node-server'
import { createApp } from './app.js'
import { loadConfig } from './config.js'
import { createDb } from './db/client.js'
import { runMigrations } from './db/migrate.js'
import { createLogger } from './lib/logger.js'
import { dnsMxResolver } from './outbound/mx.js'
import { DeliveryWorker } from './outbound/worker.js'
import { AccountService } from './services/accounts.js'
import { MessageStore } from './services/messages.js'
import { createInboundSmtp } from './smtp/inbound.js'
import { FsBlobStore } from './store/blobs.js'

const config = loadConfig()
const logger = createLogger(config.LOG_LEVEL)
const { db, close } = createDb(config.DATABASE_URL)
const blobs = new FsBlobStore(config.BLOB_DIR)

await runMigrations(db)

const server = serve(
  { fetch: createApp({ db, config, logger, blobs }).fetch, port: config.PORT },
  (info) => logger.info('listening', { port: info.port }),
)

const store = new MessageStore(db, blobs)
const smtp =
  config.SMTP_INBOUND_PORT > 0
    ? createInboundSmtp({
        hostname: config.SMTP_HOSTNAME ?? config.MAIL_BASE_DOMAIN,
        maxMessageBytes: config.MAX_MESSAGE_BYTES,
        tls:
          config.SMTP_TLS_KEY_FILE && config.SMTP_TLS_CERT_FILE
            ? {
                key: readFileSync(config.SMTP_TLS_KEY_FILE),
                cert: readFileSync(config.SMTP_TLS_CERT_FILE),
              }
            : undefined,
        accounts: new AccountService(db, store),
        store,
        logger,
      })
    : null
smtp?.on('error', (err) => logger.error('smtp server error', { error: String(err) }))
smtp?.listen(config.SMTP_INBOUND_PORT, () =>
  logger.info('smtp listening', { port: config.SMTP_INBOUND_PORT }),
)

const worker = config.OUTBOUND_ENABLED
  ? new DeliveryWorker({
      db,
      blobs,
      store,
      logger,
      resolveMx: dnsMxResolver,
      helo: config.SMTP_HOSTNAME ?? config.MAIL_BASE_DOMAIN,
      port: config.OUTBOUND_PORT,
      concurrency: config.OUTBOUND_CONCURRENCY,
    })
  : null
worker?.start()

const shutdown = (signal: string) => {
  logger.info('shutting down', { signal })
  smtp?.close(() => {})
  void worker?.stop()
  server.close(() => {
    void close().finally(() => process.exit(0))
  })
}
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
