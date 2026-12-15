import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import * as schema from './schema.js'

export function createDb(url: string, options: { max?: number } = {}) {
  const sqlClient = postgres(url, { max: options.max ?? 10, onnotice: () => {} })
  const db = drizzle(sqlClient, { schema })
  /** LISTEN on a channel over a dedicated connection; resolves once listening. */
  const listen = async (channel: string, onMessage: (payload: string) => void) => {
    const sub = await sqlClient.listen(channel, onMessage)
    return () => sub.unlisten()
  }
  return { db, listen, close: () => sqlClient.end() }
}

export type Db = ReturnType<typeof createDb>['db']

export type Listen = ReturnType<typeof createDb>['listen']
