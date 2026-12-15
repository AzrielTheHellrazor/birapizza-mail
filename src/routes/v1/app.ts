import { Hono } from 'hono'
import { serializeApp } from '../../services/apps.js'
import type { AppEnv } from '../../types.js'

/** `GET /v1/app`: the app the calling API key belongs to. Handy for checking integration. */
export function v1AppRoutes() {
  return new Hono<AppEnv>().get('/', (c) => c.json({ app: serializeApp(c.get('app')) }))
}
