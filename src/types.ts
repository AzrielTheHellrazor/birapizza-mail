import type { App } from './db/schema.js'

/** Hono environment shared by all routes. */
export type AppEnv = {
  Variables: {
    /** Set by `appAuth` for /v1 routes: the tenant the API key belongs to. */
    app: App
    apiKeyId: string
  }
}
