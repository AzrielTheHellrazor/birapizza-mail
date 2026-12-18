import { randomBytes } from 'node:crypto'
import { and, count, eq, gt, isNull, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { type App, type MagicLink, magicLinks } from '../db/schema.js'
import { sha256Hex } from '../lib/crypto.js'
import { ApiError } from '../lib/errors.js'
import type { OutboundQueue } from '../outbound/queue.js'
import { escapeHtml, type Language, render } from '../templates/index.js'
import { sendSecret } from '../templates/send.js'
import type { EmailService } from './emails.js'

/** Links one address may be sent per app within RATE_WINDOW_MIN. */
export const MAX_LINKS_PER_WINDOW = 5
const RATE_WINDOW_MIN = 15
export const DEFAULT_TTL_MIN = 15
export const MAX_TTL_MIN = 60
/** Placeholder for the link in app-provided templates. */
export const LINK_PLACEHOLDER = '{{link}}'

export type { Language }

const hashToken = (token: string) => sha256Hex(`magic:${token}`)

export function serializeMagicLink(m: MagicLink) {
  return {
    id: m.id,
    email: m.email,
    email_id: m.emailId,
    metadata: m.metadata ?? null,
    expires_at: m.expiresAt.toISOString(),
    used_at: m.usedAt?.toISOString() ?? null,
    created_at: m.createdAt.toISOString(),
  }
}

export interface CreateMagicLinkInput {
  email: string
  redirectUrl: string
  from?: string
  language?: Language
  expiresInMinutes?: number
  metadata?: unknown
  /** Own template; text and html must each contain `{{link}}` where given. */
  subject?: string
  text?: string
  html?: string
}

/**
 * Passwordless sign-in for the apps' own users. The service makes a single-use token, mails it as
 * a link to the app's redirect URL and later tells the app whose token it was. Only a hash of the
 * token is stored, and the message is not filed in any mailbox.
 */
export class MagicLinkService {
  constructor(
    private readonly db: Db,
    private readonly emails: EmailService,
    private readonly queue: OutboundQueue,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async create(app: App, input: CreateMagicLinkInput): Promise<MagicLink> {
    const email = input.email.trim().toLowerCase()
    const [recent] = await this.db
      .select({ n: count() })
      .from(magicLinks)
      .where(
        and(
          eq(magicLinks.appId, app.id),
          eq(magicLinks.email, email),
          gt(magicLinks.createdAt, sql`now() - make_interval(mins => ${RATE_WINDOW_MIN})`),
        ),
      )
    if (Number(recent?.n ?? 0) >= MAX_LINKS_PER_WINDOW) {
      throw new ApiError(
        429,
        'too_many_links',
        `At most ${MAX_LINKS_PER_WINDOW} links per address in ${RATE_WINDOW_MIN} minutes`,
      )
    }

    const ttl = input.expiresInMinutes ?? DEFAULT_TTL_MIN
    const token = randomBytes(32).toString('base64url')
    const url = new URL(input.redirectUrl)
    url.searchParams.set('token', token)
    const link = url.toString()

    const own = input.text !== undefined || input.html !== undefined
    const rendered = render(
      'magic_link',
      { link, expires_in_minutes: ttl },
      { language: input.language, appName: app.name },
    )
    const message = await sendSecret(this.emails, this.queue, app, {
      from: input.from,
      to: email,
      category: 'magic_link',
      ttlSeconds: ttl * 60,
      rendered: own
        ? {
            subject: input.subject ?? rendered.subject,
            text: input.text?.replaceAll(LINK_PLACEHOLDER, link),
            html: input.html?.replaceAll(LINK_PLACEHOLDER, escapeHtml(link)),
          }
        : { ...rendered, subject: input.subject ?? rendered.subject },
    })

    const [row] = await this.db
      .insert(magicLinks)
      .values({
        appId: app.id,
        email,
        tokenHash: hashToken(token),
        redirectUrl: input.redirectUrl,
        metadata: input.metadata ?? null,
        emailId: message.id,
        expiresAt: new Date(this.now().getTime() + ttl * 60_000),
      })
      .returning()
    if (!row) throw new Error('insert returned no row')
    return row
  }

  /** Consumes a token of this app. Unknown, used and expired tokens all fail the same way. */
  async verify(app: App, token: string): Promise<MagicLink> {
    const [row] = await this.db
      .update(magicLinks)
      .set({ usedAt: this.now() })
      .where(
        and(
          eq(magicLinks.tokenHash, hashToken(token)),
          eq(magicLinks.appId, app.id),
          isNull(magicLinks.usedAt),
          gt(magicLinks.expiresAt, this.now()),
        ),
      )
      .returning()
    if (!row) {
      throw new ApiError(401, 'invalid_token', 'The link is not valid, was used or has expired')
    }
    return row
  }
}
