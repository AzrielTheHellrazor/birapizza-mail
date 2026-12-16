import { and, eq } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { type App, apps, type MailAccount, mailAccounts } from '../db/schema.js'
import { sha256Hex } from '../lib/crypto.js'
import { hasFeature } from '../lib/features.js'
import { verifyPassword } from '../lib/password.js'

/** Successful logins are remembered briefly: scrypt costs ~50 ms and clients send credentials on every call. */
const CACHE_MS = 5 * 60_000
const CACHE_MAX = 10_000
/** After this many wrong passwords for one address, the address is locked for the window. */
const MAX_FAILURES = 10
const FAILURE_WINDOW_MS = 15 * 60_000

const DUMMY_HASH =
  'scrypt$15$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='

export type AuthResult =
  | { ok: true; account: MailAccount; app: App }
  | { ok: false; reason: 'invalid' | 'locked' | 'suspended' }

/** HTTP Basic authentication of a mail account by its address and password. */
export class AccountAuthenticator {
  private readonly cache = new Map<string, { accountId: string; hash: string; expires: number }>()
  private readonly failures = new Map<string, number[]>()

  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  async authenticate(header: string | undefined): Promise<AuthResult> {
    const creds = parseBasic(header)
    if (!creds) return { ok: false, reason: 'invalid' }
    return this.verify(creds.username, creds.password)
  }

  /** Checks an address and password (also used by SMTP submission and IMAP). */
  async verify(username: string, password: string): Promise<AuthResult> {
    const creds = { username, password }
    const address = creds.username.trim().toLowerCase()
    const t = this.now()
    const recent = (this.failures.get(address) ?? []).filter((x) => t - x < FAILURE_WINDOW_MS)
    if (recent.length >= MAX_FAILURES) return { ok: false, reason: 'locked' }

    const [row] = await this.db
      .select({ account: mailAccounts, app: apps })
      .from(mailAccounts)
      .innerJoin(apps, eq(apps.id, mailAccounts.appId))
      .where(and(eq(mailAccounts.address, address)))
    const key = sha256Hex(`${address}\0${creds.password}`)
    const cached = this.cache.get(key)
    let valid = false
    if (row && cached && cached.expires > t && cached.accountId === row.account.id) {
      // A password change invalidates the cached login.
      valid = cached.hash === row.account.passwordHash
    } else if (!row) {
      // Same cost as a real check, so response times do not reveal which addresses exist.
      await verifyPassword(creds.password, DUMMY_HASH)
    } else {
      valid = await verifyPassword(creds.password, row.account.passwordHash)
      if (valid) {
        if (this.cache.size >= CACHE_MAX) this.cache.clear()
        this.cache.set(key, {
          accountId: row.account.id,
          hash: row.account.passwordHash,
          expires: t + CACHE_MS,
        })
      }
    }
    if (!row || !valid) {
      recent.push(t)
      this.failures.set(address, recent)
      if (this.failures.size > CACHE_MAX) this.failures.clear()
      return { ok: false, reason: 'invalid' }
    }
    this.failures.delete(address)
    // Logins of an app without mailbox access are refused like a suspended app.
    if (
      row.app.status !== 'active' ||
      !hasFeature(row.app, 'mailboxes') ||
      !hasFeature(row.app, 'mail_access')
    ) {
      return { ok: false, reason: 'suspended' }
    }
    return { ok: true, account: row.account, app: row.app }
  }
}

export function parseBasic(
  header: string | undefined,
): { username: string; password: string } | null {
  const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header ?? '')
  if (!m) return null
  const decoded = Buffer.from(m[1] as string, 'base64').toString('utf8')
  const colon = decoded.indexOf(':')
  if (colon <= 0) return null
  return { username: decoded.slice(0, colon), password: decoded.slice(colon + 1) }
}
