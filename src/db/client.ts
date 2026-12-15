import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import * as schema from './schema.js'

export function createDb(url: string, options: { max?: number } = {}) {
  const sqlClient = postgres(url, { max: options.max ?? 10, onnotice: () => {} })
  const db = drizzle(sqlClient, { schema })
  return { db, close: () => sqlClient.end() }
}

export type Db = ReturnType<typeof createDb>['db']
