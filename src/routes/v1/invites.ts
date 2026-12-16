import { Hono } from 'hono'
import { z } from 'zod'
import { ApiError } from '../../lib/errors.js'
import { requireFeature } from '../../lib/features.js'
import { localPartSchema, passwordSchema } from '../../lib/local-part.js'
import { parseBody, parseWith } from '../../lib/validation.js'
import { serializeAccount } from '../../services/accounts.js'
import { type InviteService, serializeInvite } from '../../services/invites.js'
import type { AppEnv } from '../../types.js'

const CreateBody = z.object({
  /** Free text for the app, e.g. who the invite is for. */
  note: z.string().trim().min(1).max(200).nullable().optional(),
  /** Restrict the invite to this address. */
  local_part: localPartSchema.nullable().optional(),
  max_uses: z.number().int().min(1).max(10_000).default(1),
  expires_at: z.iso.datetime({ offset: true }).nullable().optional(),
  /** Mail the code with the `invite` template. */
  send: z
    .object({
      email: z.email().max(320),
      signup_url: z.url().max(2000).optional(),
      inviter: z.string().trim().min(1).max(200).optional(),
      language: z.enum(['tr', 'en']).optional(),
      from: z.string().min(3).max(320).optional(),
    })
    .optional(),
})
const IdParam = z.uuid()

/** `/v1/invites`: invite codes of the calling app. */
export function v1InviteRoutes(invites: InviteService) {
  const id = (raw: string | undefined) => parseWith(IdParam, raw)
  return new Hono<AppEnv>()
    .use(requireFeature('invites'))
    .post('/', async (c) => {
      const body = await parseBody(c, CreateBody)
      const expiresAt = body.expires_at ? new Date(body.expires_at) : null
      if (expiresAt && expiresAt.getTime() <= Date.now()) {
        throw new ApiError(422, 'invalid_expiry', 'expires_at must be in the future')
      }
      const { invite, code, emailId } = await invites.create(c.get('app'), {
        note: body.note,
        localPart: body.local_part,
        maxUses: body.max_uses,
        expiresAt,
        send: body.send && {
          email: body.send.email,
          signupUrl: body.send.signup_url,
          inviter: body.send.inviter,
          language: body.send.language,
          from: body.send.from,
        },
      })
      return c.json({ invite: serializeInvite(invite), code, email_id: emailId ?? null }, 201)
    })
    .get('/', async (c) =>
      c.json({ invites: (await invites.list(c.get('app'))).map(serializeInvite) }),
    )
    .get('/:id', async (c) =>
      c.json({ invite: serializeInvite(await invites.get(c.get('app'), id(c.req.param('id')))) }),
    )
    .delete('/:id', async (c) =>
      c.json({
        invite: serializeInvite(await invites.revoke(c.get('app'), id(c.req.param('id')))),
      }),
    )
}

const SignupBody = z.object({
  code: z.string().trim().min(4).max(64),
  /** Optional when the invite names the address. */
  local_part: localPartSchema.optional(),
  password: passwordSchema,
  display_name: z.string().trim().min(1).max(200).nullable().optional(),
})

/** Failed signups per client before it has to wait (guessing codes). */
const MAX_FAILURES = 10
const FAILURE_WINDOW_MS = 15 * 60_000

/** The client address as Traefik saw it: the last X-Forwarded-For entry is the one it added. */
function clientIp(header: string | undefined): string {
  const last = header?.split(',').at(-1)?.trim()
  return last || 'unknown'
}

/**
 * `POST /v1/signup`: public, no API key. Opens one account with an invite code. Mounted before
 * the API key middleware.
 */
export function v1SignupRoutes(invites: InviteService, now = () => Date.now()) {
  const failures = new Map<string, number[]>()
  const recent = (ip: string) => {
    const cutoff = now() - FAILURE_WINDOW_MS
    const list = (failures.get(ip) ?? []).filter((t) => t > cutoff)
    if (list.length) failures.set(ip, list)
    else failures.delete(ip)
    return list
  }

  return new Hono<AppEnv>().post('/', async (c) => {
    const ip = clientIp(c.req.header('x-forwarded-for'))
    if (recent(ip).length >= MAX_FAILURES) {
      throw new ApiError(429, 'too_many_attempts', 'Too many failed attempts, try again later')
    }
    const body = await parseBody(c, SignupBody)
    try {
      const { account } = await invites.redeem({
        code: body.code,
        localPart: body.local_part,
        password: body.password,
        displayName: body.display_name,
      })
      return c.json({ account: serializeAccount(account) }, 201)
    } catch (err) {
      if (err instanceof ApiError && err.code === 'invalid_invite') {
        failures.set(ip, [...recent(ip), now()])
      }
      throw err
    }
  })
}
