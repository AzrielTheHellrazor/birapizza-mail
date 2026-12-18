import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'drizzle-orm'
import { createApp } from '../src/app.js'
import { createDb } from '../src/db/client.js'
import { runMigrations } from '../src/db/migrate.js'
import { type Logger, silentLogger } from '../src/lib/logger.js'
import type { DomainResolver } from '../src/services/domains.js'
import { type FetchMetadata, OAuthService } from '../src/services/oauth.js'
import { FsBlobStore } from '../src/store/blobs.js'

/** Response whose JSON body is untyped, so tests can assert on it freely. */
// biome-ignore lint/suspicious/noExplicitAny: test-only convenience
export type TestResponse = Omit<Response, 'json'> & { json(): Promise<any> }

export const ADMIN_TOKEN = 'test-admin-token-0123456789abcdefghij'

const url =
  process.env.TEST_DATABASE_URL ?? 'postgres://biramail:biramail@localhost:5432/biramail_test'

/** Real PostgreSQL test harness: migrates once per file, truncates between tests. */
export async function setupTestApp(
  opts: { resolver?: DomainResolver; logger?: Logger; fetchClientMetadata?: FetchMetadata } = {},
) {
  const { db, listen, close } = createDb(url, { max: 3 })
  await runMigrations(db)
  const blobs = new FsBlobStore(mkdtempSync(join(tmpdir(), 'biramail-blobs-')))
  const app = createApp({
    db,
    config: {
      ADMIN_TOKEN,
      MAIL_BASE_DOMAIN: 'mail.example.test',
      MAX_MESSAGE_BYTES: 64 * 1024,
      SMTP_HOSTNAME: 'mx.example.test',
      // Owns the base domain and mails the console's login links.
      BASE_DOMAIN_APP: 'bira',
    },
    blobs,
    listen,
    logger: opts.logger ?? silentLogger,
    resolver: opts.resolver,
    oauthService: new OAuthService(db, opts.fetchClientMetadata),
  })

  const request = async (
    method: string,
    path: string,
    opts: {
      token?: string
      body?: unknown
      raw?: string | Buffer
      contentType?: string
      headers?: Record<string, string>
    } = {},
  ): Promise<TestResponse> => {
    const headers: Record<string, string> = { ...opts.headers }
    if (opts.token) headers.authorization = `Bearer ${opts.token}`
    let body: string | Uint8Array | undefined
    if (opts.raw !== undefined) {
      headers['content-type'] = opts.contentType ?? 'message/rfc822'
      body = typeof opts.raw === 'string' ? opts.raw : new Uint8Array(opts.raw)
    } else if (opts.body !== undefined) {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(opts.body)
    }
    return app.request(path, { method, headers, body })
  }
  const admin = (method: string, path: string, body?: unknown) =>
    request(method, path, { token: ADMIN_TOKEN, body })

  /** Creates an app with an API key and returns both. */
  const appWithKey = async (slug: string) => {
    const created = await admin('POST', '/admin/apps', { slug, name: slug })
    if (created.status !== 201) throw new Error(`appWithKey(${slug}): ${created.status}`)
    const { app: a } = await created.json()
    const { api_key } = await (
      await admin('POST', `/admin/apps/${a.id}/keys`, { name: 'k' })
    ).json()
    return { app: a, key: api_key.key as string, keyId: api_key.id as string }
  }

  return {
    app,
    blobs,
    appWithKey,
    db,
    request,
    admin,
    reset: () =>
      db.execute(
        sql`truncate table log_events, jmap_changes, webhook_deliveries, webhooks, idempotency_keys, email_events, suppressions, outbound_recipients, outbound_messages, dkim_keys, message_mailboxes, messages, mailboxes, mail_accounts, api_keys, apps, passes, oauth_clients cascade`,
      ),
    close,
  }
}
