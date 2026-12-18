import { randomInt } from 'node:crypto'
import { and, desc, eq, gt, isNull, lt, or, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import {
  type App,
  apps,
  type InviteCode,
  inviteCodes,
  inviteRedemptions,
  type MailAccount,
} from '../db/schema.js'
import { sha256Hex } from '../lib/crypto.js'
import { ApiError, notFound } from '../lib/errors.js'
import { assertFeature } from '../lib/features.js'
import type { OutboundQueue } from '../outbound/queue.js'
import { type Language, render } from '../templates/index.js'
import { sendSecret } from '../templates/send.js'
import type { AccountService } from './accounts.js'
import type { EmailService } from './emails.js'

/** Crockford base32: no I, L, O, U, so codes survive being read out or typed by hand. */
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const CODE_GROUPS = 3
const GROUP_LEN = 4

/** `XXXX-XXXX-XXXX`: 60 bits, guessing is bounded by the signup rate limit. */
export function generateInviteCode(): string {
  const groups: string[] = []
  for (let g = 0; g < CODE_GROUPS; g++) {
    let s = ''
    for (let i = 0; i < GROUP_LEN; i++) s += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]
    groups.push(s)
  }
  return groups.join('-')
}

/** Uppercase, no separators or spaces, and the usual misreadings mapped (O→0, I/L→1). */
export function normalizeInviteCode(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1')
}

const hashCode = (code: string) => sha256Hex(`invite:${normalizeInviteCode(code)}`)

export const invalidInvite = () =>
  new ApiError(403, 'invalid_invite', 'This invite code is not valid or has been used up')

export function serializeInvite(i: InviteCode) {
  return {
    id: i.id,
    hint: i.hint,
    note: i.note,
    local_part: i.localPart,
    max_uses: i.maxUses,
    uses: i.uses,
    expires_at: i.expiresAt?.toISOString() ?? null,
    revoked_at: i.revokedAt?.toISOString() ?? null,
    created_at: i.createdAt.toISOString(),
  }
}

export interface CreateInviteInput {
  note?: string | null
  localPart?: string | null
  maxUses?: number
  expiresAt?: Date | null
  /** Also mail the code with the `invite` template. */
  send?: {
    email: string
    signupUrl?: string
    inviter?: string
    language?: Language
    from?: string
  }
}

export interface InviteMailer {
  emails: EmailService
  queue: OutboundQueue
}

/** Invite codes of one app; `redeem` is the only method that is not tenant-scoped. */
export class InviteService {
  constructor(
    private readonly db: Db,
    private readonly accounts: AccountService,
    private readonly mailer?: InviteMailer,
  ) {}

  async create(
    app: App,
    input: CreateInviteInput,
  ): Promise<{ invite: InviteCode; code: string; emailId?: string }> {
    const code = generateInviteCode()
    const send = input.send
    // Render first so bad variables fail before anything is stored.
    const rendered = send
      ? render(
          'invite',
          { code, signup_url: send.signupUrl, inviter: send.inviter },
          { language: send.language, appName: app.name },
        )
      : null
    const [invite] = await this.db
      .insert(inviteCodes)
      .values({
        appId: app.id,
        codeHash: hashCode(code),
        hint: code.slice(0, GROUP_LEN),
        note: input.note ?? null,
        localPart: input.localPart ?? null,
        maxUses: input.maxUses ?? 1,
        expiresAt: input.expiresAt ?? null,
      })
      .returning()
    if (!invite) throw new Error('insert returned no row')
    if (!send || !rendered) return { invite, code }
    if (!this.mailer) throw new Error('InviteService has no mailer')
    try {
      const message = await sendSecret(this.mailer.emails, this.mailer.queue, app, {
        from: send.from,
        to: send.email,
        rendered,
        category: 'invite',
      })
      return { invite, code, emailId: message.id }
    } catch (err) {
      // An invite nobody received is useless: drop it so the app can simply retry.
      await this.db.delete(inviteCodes).where(eq(inviteCodes.id, invite.id))
      throw err
    }
  }

  list(app: App): Promise<InviteCode[]> {
    return this.db
      .select()
      .from(inviteCodes)
      .where(eq(inviteCodes.appId, app.id))
      .orderBy(desc(inviteCodes.createdAt))
      .limit(500)
  }

  async get(app: App, id: string): Promise<InviteCode> {
    const [row] = await this.db
      .select()
      .from(inviteCodes)
      .where(and(eq(inviteCodes.id, id), eq(inviteCodes.appId, app.id)))
    if (!row) throw notFound('Invite')
    return row
  }

  /** Revoking keeps the row (and the accounts it opened); it only stops further use. */
  async revoke(app: App, id: string): Promise<InviteCode> {
    const [row] = await this.db
      .update(inviteCodes)
      .set({ revokedAt: sql`coalesce(${inviteCodes.revokedAt}, now())` })
      .where(and(eq(inviteCodes.id, id), eq(inviteCodes.appId, app.id)))
      .returning()
    if (!row) throw notFound('Invite')
    return row
  }

  /**
   * Opens an account with an invite code. The use is claimed first with a conditional update, so
   * concurrent signups can never exceed `max_uses`; if the account cannot be created the claim
   * is given back.
   */
  async redeem(input: {
    code: string
    localPart?: string
    password: string
    displayName?: string | null
  }): Promise<{ account: MailAccount; app: App }> {
    const [claimed] = await this.db
      .update(inviteCodes)
      .set({ uses: sql`${inviteCodes.uses} + 1` })
      .where(
        and(
          eq(inviteCodes.codeHash, hashCode(input.code)),
          isNull(inviteCodes.revokedAt),
          lt(inviteCodes.uses, inviteCodes.maxUses),
          or(isNull(inviteCodes.expiresAt), gt(inviteCodes.expiresAt, sql`now()`)),
        ),
      )
      .returning()
    if (!claimed) throw invalidInvite()

    const release = () =>
      this.db
        .update(inviteCodes)
        .set({ uses: sql`${inviteCodes.uses} - 1` })
        .where(eq(inviteCodes.id, claimed.id))
    try {
      const [app] = await this.db.select().from(apps).where(eq(apps.id, claimed.appId))
      if (app?.status !== 'active') throw invalidInvite()
      assertFeature(app, 'invites')
      const localPart = input.localPart ?? claimed.localPart
      if (!localPart) {
        throw new ApiError(400, 'validation_error', 'local_part is required for this invite')
      }
      if (claimed.localPart && claimed.localPart !== localPart) {
        throw new ApiError(422, 'invalid_local_part', 'This invite is for another address')
      }
      const { account } = await this.accounts.create(app, {
        localPart,
        password: input.password,
        displayName: input.displayName,
      })
      await this.db
        .insert(inviteRedemptions)
        .values({ inviteId: claimed.id, accountId: account.id })
      return { account, app }
    } catch (err) {
      await release()
      throw err
    }
  }
}
