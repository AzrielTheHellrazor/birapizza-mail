import { generateKeyPair } from 'node:crypto'
import { promisify } from 'node:util'
import { and, desc, eq } from 'drizzle-orm'
import { dkimSign } from 'mailauth'
import type { Db } from '../db/client.js'
import { type App, apps, type DkimKey, dkimKeys } from '../db/schema.js'
import { baseDomain, isUnderBase } from '../lib/base-domain.js'

const generate = promisify(generateKeyPair)

/** Selector like `bm202612`: rotating keys later only needs a new month. */
export function selectorFor(date: Date): string {
  return `bm${date.getUTCFullYear()}${String(date.getUTCMonth() + 1).padStart(2, '0')}`
}

/** The TXT value to publish at `<selector>._domainkey.<domain>`. */
export function dkimTxt(key: Pick<DkimKey, 'publicKey'>): string {
  return `v=DKIM1; k=rsa; p=${key.publicKey}`
}

/** Creates and stores a 2048-bit RSA key for one of the app's mail domains. */
export async function createDkimKey(
  db: Db,
  app: App,
  domain = app.mailDomain,
  now = new Date(),
): Promise<DkimKey> {
  const { privateKey, publicKey } = await generate('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  const [row] = await db
    .insert(dkimKeys)
    .values({
      appId: app.id,
      domain,
      selector: selectorFor(now),
      privateKey,
      publicKey: publicKey.toString('base64'),
    })
    .onConflictDoNothing()
    .returning()
  if (row) return row
  // Lost a race with another creator: use theirs.
  const existing = await activeDkimKey(db, app, domain)
  if (!existing) throw new Error('DKIM key creation failed')
  return existing
}

export async function activeDkimKey(
  db: Db,
  app: App,
  domain = app.mailDomain,
): Promise<DkimKey | null> {
  const [row] = await db
    .select()
    .from(dkimKeys)
    .where(and(eq(dkimKeys.appId, app.id), eq(dkimKeys.domain, domain), eq(dkimKeys.active, true)))
    .orderBy(desc(dkimKeys.createdAt))
    .limit(1)
  return row ?? null
}

export async function ensureDkimKey(db: Db, app: App, domain = app.mailDomain): Promise<DkimKey> {
  return (await activeDkimKey(db, app, domain)) ?? createDkimKey(db, app, domain)
}

/**
 * The key that signs mail from `domain`. Mail from the base domain and from every
 * `<slug>.<base>` app domain is signed with the base domain's key (d=<base>): DMARC's relaxed
 * alignment accepts it, so a new app needs no DKIM record of its own. Other domains (custom
 * domains) use their own key.
 */
export async function signingKey(db: Db, app: App, domain: string): Promise<DkimKey> {
  const base = baseDomain()
  if (!base || !isUnderBase(domain)) return ensureDkimKey(db, app, domain)
  const [owner] = await db.select().from(apps).where(eq(apps.mailDomain, base))
  const keyApp = owner ?? app
  return ensureDkimKey(db, keyApp, base)
}

/**
 * mailauth's default header list plus List-Unsubscribe-Post, which RFC 8058 requires to be
 * covered by the signature for one-click unsubscribe.
 */
const SIGNED_HEADERS =
  'From:Sender:Reply-To:Subject:Date:Message-ID:To:Cc:MIME-Version:Content-Type:' +
  'Content-Transfer-Encoding:Content-ID:Content-Description:Resent-Date:Resent-From:' +
  'Resent-Sender:Resent-To:Resent-Cc:Resent-Message-ID:In-Reply-To:References:List-Id:' +
  'List-Help:List-Unsubscribe:List-Unsubscribe-Post:List-Subscribe:List-Post:List-Owner:' +
  'List-Archive:BIMI-Selector'

/** Returns the message with a DKIM-Signature header (rsa-sha256, relaxed/relaxed) prepended. */
export async function signMessage(raw: Buffer, key: DkimKey): Promise<Buffer> {
  const result = await dkimSign(raw, {
    canonicalization: 'relaxed/relaxed',
    algorithm: 'rsa-sha256',
    headerList: SIGNED_HEADERS,
    signatureData: [
      { signingDomain: key.domain, selector: key.selector, privateKey: key.privateKey },
    ],
  })
  if (result.errors.length > 0 || !result.signatures) {
    throw new Error(`DKIM signing failed: ${JSON.stringify(result.errors)}`)
  }
  return Buffer.concat([Buffer.from(result.signatures), raw])
}
