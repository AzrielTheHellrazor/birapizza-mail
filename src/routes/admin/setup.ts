import { Hono } from 'hono'
import { z } from 'zod'
import { baseDomain } from '../../lib/base-domain.js'
import { APP_FEATURES } from '../../lib/features.js'
import { localPartSchema } from '../../lib/local-part.js'
import { appSlugSchema } from '../../lib/slug.js'
import { parseBody, parseWith } from '../../lib/validation.js'
import type { AppService } from '../../services/apps.js'
import type { BaseAddressService } from '../../services/base-addresses.js'
import {
  DEFAULT_DAILY_SEND_LIMIT,
  type SetupService,
  setupInputSchema,
} from '../../services/setup.js'
import type { AppEnv } from '../../types.js'
import { WEBHOOK_EVENTS } from '../../webhooks/events.js'

const AddressQuery = z.object({ local_part: localPartSchema })
const SlugQuery = z.object({ slug: z.string().max(64) })

/** `/admin/setup`: the app setup wizard as one call, plus what the wizard's form needs. */
export function adminSetupRoutes(
  setup: SetupService,
  apps: AppService,
  addresses: BaseAddressService,
) {
  return new Hono<AppEnv>()
    .get('/options', (c) =>
      c.json({
        base_domain: baseDomain() ?? null,
        features: APP_FEATURES,
        webhook_events: WEBHOOK_EVENTS,
        defaults: { daily_send_limit: DEFAULT_DAILY_SEND_LIMIT, max_accounts: null },
        ceilings: null,
      }),
    )
    .get('/slug', async (c) => {
      const { slug } = parseWith(SlugQuery, c.req.query())
      const parsed = appSlugSchema.safeParse(slug)
      if (!parsed.success) {
        return c.json({
          slug,
          valid: false,
          available: false,
          message: parsed.error.issues[0]?.message,
        })
      }
      const sub = baseDomain() ? `${slug}.${baseDomain()}` : null
      return c.json({
        slug,
        valid: true,
        available: await apps.slugAvailable(slug),
        mail_domain: sub,
      })
    })
    .get('/address', async (c) => {
      const q = parseWith(AddressQuery, c.req.query())
      return c.json(await addresses.availability(null, q.local_part))
    })
    .post('/', async (c) => c.json(await setup.setupApp(await parseBody(c, setupInputSchema)), 201))
}
