import { z } from 'zod'
import type { App } from '../db/schema.js'
import { baseDomain } from '../lib/base-domain.js'
import { ApiError, conflict } from '../lib/errors.js'
import {
  APP_FEATURES,
  type AppFeature,
  type AppFeatures,
  appFeatures,
  featurePatchSchema,
} from '../lib/features.js'
import { localPartSchema } from '../lib/local-part.js'
import { appSlugSchema } from '../lib/slug.js'
import { integrationGuide } from '../setup/guide.js'
import { WEBHOOK_EVENTS } from '../webhooks/events.js'
import { type AppService, serializeApp, serializeKey } from './apps.js'
import { type BaseAddressService, serializeBaseAddress } from './base-addresses.js'
import { type DomainService, serializeDomain } from './domains.js'
import { serializeWebhook, type WebhookService } from './webhooks.js'

export const DEFAULT_DAILY_SEND_LIMIT = 200

/** One request that runs the whole setup wizard (panel, console and MCP `setup_app`). */
export const setupInputSchema = z.object({
  slug: appSlugSchema,
  name: z.string().trim().min(1).max(100),
  features: featurePatchSchema.optional(),
  /** null = no limit (or the ceiling, when there is one). */
  max_accounts: z.number().int().min(0).max(1_000_000).nullable().optional(),
  daily_send_limit: z.number().int().min(0).max(1_000_000).optional(),
  /** Send addresses to hold on the base domain (`noreply` -> `noreply@bira.pizza`). */
  base_addresses: z.array(localPartSchema).max(20).optional(),
  /** The app's own domains; each comes back with the DNS records to publish. */
  custom_domains: z.array(z.string().trim().toLowerCase().min(4).max(253)).max(5).optional(),
  webhook: z
    .object({
      url: z.url({ protocol: /^https?$/ }).max(2000),
      events: z.array(z.enum(WEBHOOK_EVENTS)).min(1),
    })
    .optional(),
  key_name: z.string().trim().min(1).max(100).optional(),
})
export type SetupInput = z.infer<typeof setupInputSchema>

/**
 * Ceilings a setup must stay within (a guest pass). Without ceilings (the admin) anything goes.
 */
export interface SetupCeilings {
  /** Features the app may turn on; the rest are forced off. */
  features: AppFeatures
  maxDailySendLimit: number
  /** null = no ceiling. */
  maxAccounts: number | null
  baseDomainAccess: boolean
}

const overCeiling = (message: string, field: string) =>
  new ApiError(422, 'over_limit', message, [{ path: field, message }])

/** Checks the wanted values against the ceilings and fills in defaults. */
export function resolveSetupValues(input: SetupInput, ceilings?: SetupCeilings) {
  const wanted = { ...appFeatures({ features: {} }), ...stripUndefined(input.features ?? {}) }
  const features = { ...wanted } as AppFeatures
  if (ceilings) {
    for (const f of APP_FEATURES) {
      if (!ceilings.features[f]) {
        if (input.features?.[f] === true) {
          throw overCeiling(`The "${f}" feature is not allowed by your pass`, `features.${f}`)
        }
        features[f] = false
      }
    }
  }
  if ((input.custom_domains?.length ?? 0) > 0 && !features.custom_domains) {
    throw new ApiError(422, 'feature_disabled', 'custom_domains needs the custom_domains feature')
  }
  if (input.webhook && !features.webhooks) {
    throw new ApiError(422, 'feature_disabled', 'A webhook needs the webhooks feature')
  }
  const wantsBase = (input.base_addresses?.length ?? 0) > 0
  if (wantsBase && ceilings && !ceilings.baseDomainAccess) {
    throw overCeiling(`@${baseDomain()} addresses are not allowed by your pass`, 'base_addresses')
  }

  let dailySendLimit = input.daily_send_limit
  let maxAccounts = input.max_accounts ?? null
  if (ceilings) {
    if (dailySendLimit !== undefined && dailySendLimit > ceilings.maxDailySendLimit) {
      throw overCeiling(
        `daily_send_limit may be at most ${ceilings.maxDailySendLimit}`,
        'daily_send_limit',
      )
    }
    dailySendLimit ??= Math.min(DEFAULT_DAILY_SEND_LIMIT, ceilings.maxDailySendLimit)
    if (ceilings.maxAccounts !== null) {
      if (maxAccounts !== null && maxAccounts > ceilings.maxAccounts) {
        throw overCeiling(`max_accounts may be at most ${ceilings.maxAccounts}`, 'max_accounts')
      }
      maxAccounts ??= ceilings.maxAccounts
    }
  }
  return { features, dailySendLimit, maxAccounts, baseDomainAccess: wantsBase }
}

function stripUndefined(o: Partial<Record<AppFeature, boolean | undefined>>) {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined))
}

/**
 * Creates an app with everything it needs in one go: features and limits, base domain
 * addresses, custom domains (with their DNS records), an optional webhook and an API key.
 * A failure undoes the whole setup.
 */
export class SetupService {
  constructor(
    private readonly deps: {
      apps: AppService
      domains: DomainService
      addresses: BaseAddressService
      webhooks: WebhookService
      apiUrl: string
    },
  ) {}

  async setupApp(
    input: SetupInput,
    opts: { ceilings?: SetupCeilings; onCreated?: (app: App) => Promise<void> } = {},
  ) {
    const values = resolveSetupValues(input, opts.ceilings)
    const { apps, domains, addresses, webhooks } = this.deps
    if (!(await apps.slugAvailable(input.slug))) {
      throw conflict(`An app with slug "${input.slug}" already exists`)
    }
    const app = await apps.create({
      slug: input.slug,
      name: input.name,
      features: values.features,
      maxAccounts: values.maxAccounts,
      dailySendLimit: values.dailySendLimit,
      baseDomainAccess: values.baseDomainAccess,
    })
    try {
      await opts.onCreated?.(app)
      const held = []
      for (const local of new Set(input.base_addresses ?? [])) {
        held.push(await addresses.claim(app, local))
      }
      const added = []
      for (const d of new Set(input.custom_domains ?? [])) {
        const row = await domains.add(app, d)
        added.push({ domain: serializeDomain(row), records: await domains.records(app, row) })
      }
      const hook = input.webhook ? await webhooks.create(app, input.webhook) : null
      const { key, record } = await apps.createKey(app.id, input.key_name ?? 'default')
      const from = held[0] ? `${held[0].localPart}@${baseDomain()}` : `noreply@${app.mailDomain}`
      const fresh = await apps.get(app.id)
      return {
        app: serializeApp(fresh),
        api_key: { ...serializeKey(record), key },
        addresses: held.map(serializeBaseAddress),
        domains: added,
        webhook: hook ? { ...serializeWebhook(hook.webhook), secret: hook.secret } : null,
        guide: integrationGuide({ apiUrl: this.deps.apiUrl, slug: app.slug, from, key }),
      }
    } catch (err) {
      await apps.deleteEmpty(app.id)
      throw err
    }
  }
}
