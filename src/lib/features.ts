import { createMiddleware } from 'hono/factory'
import { z } from 'zod'
import type { App } from '../db/schema.js'
import type { AppEnv } from '../types.js'
import { ApiError } from './errors.js'

/**
 * Optional parts of the service an app may use. Sending mail (`/v1/emails`) is always on.
 *
 * - `mailboxes`: accounts (`/v1/accounts`) and inbound mail delivered to them
 * - `mail_access`: JMAP, IMAP and SMTP submission logins of the app's accounts
 * - `forwarding`: per-account forwarding of inbound mail
 * - `invites`: invite codes and `/v1/signup`
 * - `magic_links`: `/v1/magic-links`
 * - `templates`: built-in templates (`/v1/templates`, `template` in `/v1/emails`)
 * - `webhooks`: `/v1/webhooks`
 * - `custom_domains`: the app's own domains (`/v1/domains`)
 * - `catch_all`: catch-all accounts for the app's domains (`/v1/catch-all`); off by default
 */
export const APP_FEATURES = [
  'mailboxes',
  'mail_access',
  'forwarding',
  'invites',
  'magic_links',
  'templates',
  'webhooks',
  'custom_domains',
  'catch_all',
] as const

/** Features that stay off until they are turned on explicitly. */
const DEFAULT_OFF: ReadonlySet<string> = new Set(['catch_all'])

export type AppFeature = (typeof APP_FEATURES)[number]
export type AppFeatures = Record<AppFeature, boolean>

/** Partial feature map as accepted by the admin API (missing keys keep their value). */
export const featurePatchSchema = z
  .object({
    mailboxes: z.boolean().optional(),
    mail_access: z.boolean().optional(),
    forwarding: z.boolean().optional(),
    invites: z.boolean().optional(),
    magic_links: z.boolean().optional(),
    templates: z.boolean().optional(),
    webhooks: z.boolean().optional(),
    custom_domains: z.boolean().optional(),
    catch_all: z.boolean().optional(),
  } satisfies Record<AppFeature, z.ZodOptional<z.ZodBoolean>>)
  .strict()

/**
 * The app's effective features. The column only stores explicit choices; a feature that is not
 * stored is on (so apps created before a feature existed keep working), except the DEFAULT_OFF
 * ones.
 */
export function appFeatures(app: Pick<App, 'features'>): AppFeatures {
  const stored = (app.features ?? {}) as Partial<Record<string, unknown>>
  return Object.fromEntries(
    APP_FEATURES.map((f) => [
      f,
      stored[f] === undefined ? !DEFAULT_OFF.has(f) : stored[f] !== false,
    ]),
  ) as AppFeatures
}

export function hasFeature(app: Pick<App, 'features'>, feature: AppFeature): boolean {
  return appFeatures(app)[feature]
}

export const featureDisabled = (feature: AppFeature) =>
  new ApiError(403, 'feature_disabled', `The "${feature}" feature is disabled for this app`, {
    feature,
  })

export function assertFeature(app: Pick<App, 'features'>, feature: AppFeature): void {
  if (!hasFeature(app, feature)) throw featureDisabled(feature)
}

/** Answers 403 `feature_disabled` when the request's app has the feature turned off. */
export function requireFeature(feature: AppFeature) {
  return createMiddleware<AppEnv>(async (c, next) => {
    assertFeature(c.get('app'), feature)
    await next()
  })
}
