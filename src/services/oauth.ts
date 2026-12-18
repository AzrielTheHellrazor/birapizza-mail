import { createHash } from 'node:crypto'
import { and, desc, eq, isNotNull, isNull, lt, or } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import {
  apps,
  type OAuthClient,
  type OAuthGrant,
  oauthClients,
  oauthGrants,
  passes,
} from '../db/schema.js'
import { randomBase62, sha256Hex } from '../lib/crypto.js'
import { passUsable } from './passes.js'

export const CODE_TTL_MS = 5 * 60_000
export const ACCESS_TTL_SECONDS = 3600
export const REFRESH_TTL_MS = 30 * 24 * 3600_000
/** A Client ID Metadata Document is fetched again after this. */
const CIMD_TTL_MS = 24 * 3600_000
const CIMD_MAX_BYTES = 32 * 1024

const ACCESS_PATTERN = /^bmo_[A-Za-z0-9]{43}$/
export const isOAuthAccessToken = (token: string) => ACCESS_PATTERN.test(token)

/** OAuth error answered as `{ error, error_description }` (RFC 6749 section 5.2). */
export class OAuthError extends Error {
  constructor(
    readonly error: string,
    readonly description: string,
    readonly status: 400 | 401 = 400,
  ) {
    super(description)
    this.name = 'OAuthError'
  }
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/** A redirect URI a client may register: https, or http on a loopback host (RFC 8252). */
export function validRedirectUri(uri: string): boolean {
  let u: URL
  try {
    u = new URL(uri)
  } catch {
    return false
  }
  if (u.hash || u.username || u.password) return false
  if (u.protocol === 'https:') return true
  return u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname)
}

/**
 * Exact match, except loopback redirects, which match on any port (RFC 8252 section 7.3;
 * Claude Code uses an ephemeral port on `localhost` and `127.0.0.1`).
 */
export function redirectMatches(registered: string[], uri: string): boolean {
  if (registered.includes(uri)) return true
  let u: URL
  try {
    u = new URL(uri)
  } catch {
    return false
  }
  if (u.protocol !== 'http:' || !LOOPBACK_HOSTS.has(u.hostname)) return false
  return registered.some((r) => {
    try {
      const v = new URL(r)
      return (
        v.protocol === 'http:' &&
        v.hostname === u.hostname &&
        v.pathname === u.pathname &&
        v.search === u.search
      )
    } catch {
      return false
    }
  })
}

/** A Client ID Metadata Document URL: https with a path (MCP spec). */
export function isCimdClientId(clientId: string): boolean {
  try {
    const u = new URL(clientId)
    return u.protocol === 'https:' && u.pathname !== '/' && !LOOPBACK_HOSTS.has(u.hostname)
  } catch {
    return false
  }
}

export const verifyPkce = (verifier: string, challenge: string) =>
  /^[A-Za-z0-9._~-]{43,128}$/.test(verifier) &&
  createHash('sha256').update(verifier).digest('base64url') === challenge

export type FetchMetadata = (url: string) => Promise<unknown>

/** Fetches a Client ID Metadata Document: no redirects, 5 s, at most 32 KiB of JSON. */
export const fetchClientMetadata: FetchMetadata = async (url) => {
  const res = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
    headers: { accept: 'application/json' },
  })
  if (!res.ok) throw new Error(`status ${res.status}`)
  const text = await res.text()
  if (text.length > CIMD_MAX_BYTES) throw new Error('document too large')
  return JSON.parse(text)
}

export interface GrantOwner {
  role: 'admin' | 'guest'
  passId?: string
}

export interface TokenSet {
  access_token: string
  token_type: 'Bearer'
  expires_in: number
  refresh_token: string
  scope: string
}

/** Who a valid access token acts as. */
export interface OAuthSubject {
  grant: OAuthGrant
  role: 'admin' | 'guest'
  passId: string | null
  appId: string | null
}

/**
 * OAuth 2.1 authorization server state for the MCP endpoint: clients (DCR or CIMD), one grant
 * per consent, single-use codes with S256 PKCE, short access tokens and rotating refresh tokens.
 * Only hashes are stored.
 */
export class OAuthService {
  constructor(
    private readonly db: Db,
    private readonly fetchMetadata: FetchMetadata = fetchClientMetadata,
  ) {}

  /** Dynamic Client Registration (RFC 7591), public clients only. */
  async register(input: { redirectUris: string[]; name?: string }): Promise<OAuthClient> {
    if (input.redirectUris.length === 0 || input.redirectUris.length > 10) {
      throw new OAuthError('invalid_redirect_uri', 'redirect_uris must have 1 to 10 entries')
    }
    for (const uri of input.redirectUris) {
      if (!validRedirectUri(uri)) {
        throw new OAuthError('invalid_redirect_uri', `Not allowed: ${uri}`)
      }
    }
    const [client] = await this.db
      .insert(oauthClients)
      .values({
        id: `bmc_${randomBase62(24)}`,
        kind: 'dcr',
        name: input.name?.slice(0, 100) || null,
        redirectUris: input.redirectUris,
      })
      .returning()
    if (!client) throw new Error('insert returned no row')
    return client
  }

  /** A registered client, or a CIMD client (fetched and cached); null when unknown. */
  async client(clientId: string): Promise<OAuthClient | null> {
    const [row] = await this.db.select().from(oauthClients).where(eq(oauthClients.id, clientId))
    if (!isCimdClientId(clientId)) return row ?? null
    if (row?.fetchedAt && Date.now() - row.fetchedAt.getTime() < CIMD_TTL_MS) return row
    let doc: unknown
    try {
      doc = await this.fetchMetadata(clientId)
    } catch {
      return row ?? null
    }
    const d = doc as { client_id?: unknown; redirect_uris?: unknown; client_name?: unknown }
    if (d?.client_id !== clientId || !Array.isArray(d.redirect_uris)) return null
    const redirectUris = d.redirect_uris.filter(
      (u): u is string => typeof u === 'string' && validRedirectUri(u),
    )
    if (redirectUris.length === 0) return null
    const name = typeof d.client_name === 'string' ? d.client_name.slice(0, 100) : null
    const values = { kind: 'cimd', name, redirectUris, fetchedAt: new Date() }
    const [saved] = await this.db
      .insert(oauthClients)
      .values({ id: clientId, ...values })
      .onConflictDoUpdate({ target: oauthClients.id, set: values })
      .returning()
    return saved ?? null
  }

  /** Records a consent and returns its single-use authorization code. */
  async createCode(input: {
    client: OAuthClient
    redirectUri: string
    codeChallenge: string
    owner: GrantOwner
    appId?: string | null
  }): Promise<string> {
    const code = randomBase62(43)
    await this.db.insert(oauthGrants).values({
      clientId: input.client.id,
      clientName: input.client.name,
      redirectUri: input.redirectUri,
      role: input.owner.role,
      passId: input.owner.role === 'guest' ? (input.owner.passId ?? null) : null,
      appId: input.appId ?? null,
      codeHash: sha256Hex(code),
      codeChallenge: input.codeChallenge,
      codeExpiresAt: new Date(Date.now() + CODE_TTL_MS),
    })
    return code
  }

  async exchangeCode(input: {
    code: string
    verifier: string
    clientId: string
    redirectUri: string
  }): Promise<TokenSet> {
    const [grant] = await this.db
      .select()
      .from(oauthGrants)
      .where(eq(oauthGrants.codeHash, sha256Hex(input.code)))
    if (!grant || grant.revokedAt) throw new OAuthError('invalid_grant', 'Unknown code')
    if (grant.accessHash) {
      // A code used twice: end the grant (RFC 6749 section 4.1.2).
      await this.revokeGrant(grant.id)
      throw new OAuthError('invalid_grant', 'Code already used')
    }
    if (!grant.codeExpiresAt || grant.codeExpiresAt.getTime() < Date.now()) {
      throw new OAuthError('invalid_grant', 'Code expired')
    }
    if (grant.clientId !== input.clientId || grant.redirectUri !== input.redirectUri) {
      throw new OAuthError('invalid_grant', 'Code was issued to another client or redirect_uri')
    }
    if (!grant.codeChallenge || !verifyPkce(input.verifier, grant.codeChallenge)) {
      throw new OAuthError('invalid_grant', 'PKCE verification failed')
    }
    return this.issue(grant.id, { codeExpiresAt: null })
  }

  async refresh(input: { refreshToken: string; clientId: string }): Promise<TokenSet> {
    const [grant] = await this.db
      .select()
      .from(oauthGrants)
      .where(eq(oauthGrants.refreshHash, sha256Hex(input.refreshToken)))
    if (
      !grant ||
      grant.revokedAt ||
      grant.clientId !== input.clientId ||
      !grant.refreshExpiresAt ||
      grant.refreshExpiresAt.getTime() < Date.now() ||
      !(await this.ownerValid(grant))
    ) {
      throw new OAuthError('invalid_grant', 'Refresh token is not valid')
    }
    return this.issue(grant.id, {})
  }

  private async issue(
    grantId: string,
    extra: Partial<typeof oauthGrants.$inferInsert>,
  ): Promise<TokenSet> {
    const access = `bmo_${randomBase62(43)}`
    const refresh = `bmr_${randomBase62(48)}`
    const now = Date.now()
    await this.db
      .update(oauthGrants)
      .set({
        ...extra,
        accessHash: sha256Hex(access),
        accessExpiresAt: new Date(now + ACCESS_TTL_SECONDS * 1000),
        refreshHash: sha256Hex(refresh),
        refreshExpiresAt: new Date(now + REFRESH_TTL_MS),
        lastUsedAt: new Date(now),
      })
      .where(eq(oauthGrants.id, grantId))
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: ACCESS_TTL_SECONDS,
      refresh_token: refresh,
      scope: 'mcp',
    }
  }

  /** The admin still exists by definition; a guest's pass must be usable and own the app. */
  private async ownerValid(grant: OAuthGrant): Promise<boolean> {
    if (grant.role === 'admin') {
      if (!grant.appId) return true
      const [app] = await this.db.select({ id: apps.id }).from(apps).where(eq(apps.id, grant.appId))
      return Boolean(app)
    }
    if (!grant.passId) return false
    const [pass] = await this.db.select().from(passes).where(eq(passes.id, grant.passId))
    if (!pass || !passUsable(pass)) return false
    if (!grant.appId) return true
    const [app] = await this.db
      .select({ owner: apps.ownerPassId })
      .from(apps)
      .where(eq(apps.id, grant.appId))
    return app?.owner === grant.passId
  }

  /** Whom an access token acts as, or null. */
  async verifyAccess(token: string): Promise<OAuthSubject | null> {
    if (!isOAuthAccessToken(token)) return null
    const [grant] = await this.db
      .select()
      .from(oauthGrants)
      .where(eq(oauthGrants.accessHash, sha256Hex(token)))
    if (!grant || grant.revokedAt) return null
    if (!grant.accessExpiresAt || grant.accessExpiresAt.getTime() < Date.now()) return null
    if (!(await this.ownerValid(grant))) return null
    if (Date.now() - (grant.lastUsedAt?.getTime() ?? 0) > 60_000) {
      await this.db
        .update(oauthGrants)
        .set({ lastUsedAt: new Date() })
        .where(eq(oauthGrants.id, grant.id))
    }
    return {
      grant,
      role: grant.role as 'admin' | 'guest',
      passId: grant.passId,
      appId: grant.appId,
    }
  }

  /** RFC 7009: revokes the grant behind an access or refresh token; unknown tokens are ignored. */
  async revokeToken(token: string, clientId?: string): Promise<void> {
    const hash = sha256Hex(token)
    const [grant] = await this.db
      .select()
      .from(oauthGrants)
      .where(or(eq(oauthGrants.accessHash, hash), eq(oauthGrants.refreshHash, hash)))
    if (grant && (!clientId || grant.clientId === clientId)) await this.revokeGrant(grant.id)
  }

  private async revokeGrant(id: string) {
    await this.db
      .update(oauthGrants)
      .set({ revokedAt: new Date(), accessHash: null, refreshHash: null, codeHash: null })
      .where(eq(oauthGrants.id, id))
  }

  /** Active connections: all of them for the admin, a guest's own otherwise. */
  listGrants(owner: GrantOwner): Promise<OAuthGrant[]> {
    const active = and(isNull(oauthGrants.revokedAt), isNotNull(oauthGrants.refreshHash))
    return this.db
      .select()
      .from(oauthGrants)
      .where(
        owner.role === 'admin'
          ? active
          : and(
              active,
              eq(oauthGrants.passId, owner.passId ?? '00000000-0000-0000-0000-000000000000'),
            ),
      )
      .orderBy(desc(oauthGrants.createdAt))
  }

  /** Revokes a connection the owner can see; false when there is none. */
  async revoke(owner: GrantOwner, id: string): Promise<boolean> {
    const visible = await this.listGrants(owner)
    if (!visible.some((g) => g.id === id)) return false
    await this.revokeGrant(id)
    return true
  }

  /** Drops unused codes and dead grants. */
  async sweep(now = new Date()): Promise<void> {
    const hourAgo = new Date(now.getTime() - 3600_000)
    await this.db
      .delete(oauthGrants)
      .where(
        or(
          and(isNull(oauthGrants.accessHash), lt(oauthGrants.createdAt, hourAgo)),
          lt(oauthGrants.refreshExpiresAt, now),
        ),
      )
  }
}

export function serializeGrant(g: OAuthGrant) {
  return {
    id: g.id,
    client_id: g.clientId,
    client_name: g.clientName,
    redirect_host: (() => {
      try {
        return new URL(g.redirectUri).host
      } catch {
        return null
      }
    })(),
    role: g.role,
    pass_id: g.passId,
    app_id: g.appId,
    last_used_at: g.lastUsedAt?.toISOString() ?? null,
    created_at: g.createdAt.toISOString(),
  }
}
