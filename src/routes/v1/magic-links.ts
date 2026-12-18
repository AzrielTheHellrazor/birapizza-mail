import { Hono } from 'hono'
import { z } from 'zod'
import { requireFeature } from '../../lib/features.js'
import { parseBody } from '../../lib/validation.js'
import {
  LINK_PLACEHOLDER,
  MAX_TTL_MIN,
  type MagicLinkService,
  serializeMagicLink,
} from '../../services/magic-links.js'
import type { AppEnv } from '../../types.js'

const isLocalhost = (u: URL) => ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)

const redirectUrl = z
  .url()
  .max(2000)
  .refine((v) => {
    const u = new URL(v)
    return u.protocol === 'https:' || (u.protocol === 'http:' && isLocalhost(u))
  }, 'redirect_url must be https (http only for localhost)')
  .refine((v) => !new URL(v).searchParams.has('token'), 'redirect_url must not contain token')

const withLink = (v: string | undefined) => v === undefined || v.includes(LINK_PLACEHOLDER)

const CreateBody = z
  .object({
    email: z.email().max(320),
    /** Where the link points; the service appends `token=...`. */
    redirect_url: redirectUrl,
    /** Sender, an address of the app's domain. Default `no-reply@<domain>`. */
    from: z.string().min(3).max(320).optional(),
    language: z.enum(['tr', 'en']).default('tr'),
    expires_in_minutes: z.number().int().min(1).max(MAX_TTL_MIN).optional(),
    metadata: z
      .record(z.string(), z.unknown())
      .refine((m) => JSON.stringify(m).length <= 4096, 'metadata must be at most 4 KB')
      .optional(),
    subject: z.string().min(1).max(998).optional(),
    text: z.string().max(100_000).optional(),
    html: z.string().max(500_000).optional(),
  })
  .refine((b) => withLink(b.text) && withLink(b.html), {
    message: `text and html must contain ${LINK_PLACEHOLDER}`,
    path: ['text'],
  })

const VerifyBody = z.object({ token: z.string().min(16).max(200) })

/** `/v1/magic-links`: passwordless sign-in for the calling app's users. */
export function v1MagicLinkRoutes(links: MagicLinkService) {
  return new Hono<AppEnv>()
    .use(requireFeature('magic_links'))
    .post('/', async (c) => {
      const b = await parseBody(c, CreateBody)
      const link = await links.create(c.get('app'), {
        email: b.email,
        redirectUrl: b.redirect_url,
        from: b.from,
        language: b.language,
        expiresInMinutes: b.expires_in_minutes,
        metadata: b.metadata,
        subject: b.subject,
        text: b.text,
        html: b.html,
      })
      return c.json({ magic_link: serializeMagicLink(link) }, 201)
    })
    .post('/verify', async (c) => {
      const { token } = await parseBody(c, VerifyBody)
      return c.json({ magic_link: serializeMagicLink(await links.verify(c.get('app'), token)) })
    })
}
