import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { serve } from '@hono/node-server'
import { createApp } from './app.js'
import { loadConfig } from './config.js'
import { createDb } from './db/client.js'
import { runMigrations } from './db/migrate.js'
import { Forwarder } from './forwarding/forwarder.js'
import { Srs } from './forwarding/srs.js'
import { createLogger } from './lib/logger.js'
import { handleComplaint, looksLikeArf, parseComplaint } from './outbound/feedback.js'
import { dnsMxResolver } from './outbound/mx.js'
import { OutboundQueue } from './outbound/queue.js'
import { DEFAULT_WARMUP_SCHEDULE, parseWarmupSchedule, Throttle } from './outbound/throttle.js'
import { DeliveryWorker } from './outbound/worker.js'
import { AccountService } from './services/accounts.js'
import { MessageStore } from './services/messages.js'
import { createInboundSmtp } from './smtp/inbound.js'
import { RspamdClient } from './smtp/spam.js'
import { FsBlobStore } from './store/blobs.js'
import { WebhookDispatcher } from './webhooks/dispatcher.js'
import { recordReceived } from './webhooks/events.js'

const config = loadConfig()
const logger = createLogger(config.LOG_LEVEL)
const { db, listen, close } = createDb(config.DATABASE_URL)
const blobs = new FsBlobStore(config.BLOB_DIR)

await runMigrations(db)

const server = serve(
  { fetch: createApp({ db, config, logger, blobs, listen }).fetch, port: config.PORT },
  (info) => logger.info('listening', { port: info.port }),
)

const store = new MessageStore(db, blobs)
const srs = new Srs(
  config.SRS_SECRET ?? createHmac('sha256', config.ADMIN_TOKEN).update('srs').digest('hex'),
)
const forwarder = new Forwarder(new OutboundQueue(db, blobs), srs, logger)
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
        authChecks: config.SMTP_INBOUND_AUTH ? {} : undefined,
        spam: config.RSPAMD_URL
          ? new RspamdClient(config.RSPAMD_URL, config.RSPAMD_TIMEOUT_MS)
          : undefined,
        forwarding: { forwarder, srs },
        ipLimits: {
          maxConnections: config.SMTP_INBOUND_MAX_CONN_PER_IP,
          connectionsPerMinute: config.SMTP_INBOUND_CONN_PER_MINUTE,
        },
        onDelivered: ({ accountId, messageId, raw }) => {
          recordReceived(db, accountId, messageId).catch((err) =>
            logger.error('could not queue email.received', { error: String(err) }),
          )
          // Complaint reports (ARF) addressed to any of our mailboxes update suppressions.
          if (looksLikeArf(raw)) {
            parseComplaint(raw)
              .then((c) => (c ? handleComplaint(db, c) : null))
              .then((r) => r && logger.info('complaint report', { ...r }))
              .catch((err) => logger.error('complaint handling failed', { error: String(err) }))
          }
        },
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
      ipv4Only: config.OUTBOUND_IPV4_ONLY,
      throttle: new Throttle(db, {
        warmupStart: config.WARMUP_START ? new Date(`${config.WARMUP_START}T00:00:00Z`) : null,
        schedule: config.WARMUP_SCHEDULE
          ? parseWarmupSchedule(config.WARMUP_SCHEDULE)
          : DEFAULT_WARMUP_SCHEDULE,
        providerHourlyFraction: config.OUTBOUND_PROVIDER_HOURLY_FRACTION,
        maxConnectionsPerProvider: config.OUTBOUND_PROVIDER_CONNECTIONS,
      }),
    })
  : null
worker?.start()

const webhooks = new WebhookDispatcher({ db, logger })
webhooks.start()

const shutdown = (signal: string) => {
  logger.info('shutting down', { signal })
  smtp?.close(() => {})
  void worker?.stop()
  void webhooks.stop()
  server.close(() => {
    void close().finally(() => process.exit(0))
  })
}
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
