import { serve } from '@hono/node-server'
import { createApp } from './app.js'
import { loadConfig } from './config.js'
import { createDb } from './db/client.js'
import { runMigrations } from './db/migrate.js'
import { createLogger } from './lib/logger.js'
import { FsBlobStore } from './store/blobs.js'

const config = loadConfig()
const logger = createLogger(config.LOG_LEVEL)
const { db, close } = createDb(config.DATABASE_URL)

await runMigrations(db)

const server = serve(
  {
    fetch: createApp({ db, config, logger, blobs: new FsBlobStore(config.BLOB_DIR) }).fetch,
    port: config.PORT,
  },
  (info) => logger.info('listening', { port: info.port }),
)

const shutdown = (signal: string) => {
  logger.info('shutting down', { signal })
  server.close(() => {
    void close().finally(() => process.exit(0))
  })
}
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
