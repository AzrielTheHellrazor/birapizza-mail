import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import type { Db } from '../../db/client.js'
import { mailAccounts } from '../../db/schema.js'
import { ApiError } from '../../lib/errors.js'
import { assertFeature, requireFeature } from '../../lib/features.js'
import { parseBody, parseWith } from '../../lib/validation.js'
import type { AccountService } from '../../services/accounts.js'
import { rulesSchema } from '../../services/rule-types.js'
import { withIds } from '../../services/rules.js'
import { serializeVacation, VacationService } from '../../services/vacation.js'
import type { AppEnv } from '../../types.js'

const IdParam = z.uuid()
const nullableDate = z.iso.datetime({ offset: true }).nullable()
const VacationBody = z
  .object({
    enabled: z.boolean().optional(),
    from_date: nullableDate.optional(),
    to_date: nullableDate.optional(),
    subject: z.string().trim().max(250).nullable().optional(),
    text_body: z.string().max(20_000).nullable().optional(),
    html_body: z.string().max(100_000).nullable().optional(),
  })
  .refine((b) => Object.values(b).some((v) => v !== undefined), 'nothing to update')
const RulesBody = z.object({ rules: rulesSchema })

const date = (v: string | null | undefined) =>
  v === undefined ? undefined : v === null ? null : new Date(v)

/** `/v1/accounts/:id/vacation` and `/v1/accounts/:id/rules`: per-account inbound automation. */
export function v1AccountSettingsRoutes(accounts: AccountService, db: Db) {
  const id = (raw: string | undefined) => parseWith(IdParam, raw)
  const vacation = new VacationService(db)

  return (
    new Hono<AppEnv>()
      .use(requireFeature('mailboxes'))
      .get('/:id/vacation', async (c) => {
        const account = await accounts.get(c.get('app'), id(c.req.param('id')))
        return c.json({ vacation: serializeVacation(await vacation.get(account.id)) })
      })
      .put('/:id/vacation', async (c) => {
        const account = await accounts.get(c.get('app'), id(c.req.param('id')))
        const body = await parseBody(c, VacationBody)
        try {
          const v = await vacation.set(account.id, {
            isEnabled: body.enabled,
            fromDate: date(body.from_date),
            toDate: date(body.to_date),
            subject: body.subject,
            textBody: body.text_body,
            htmlBody: body.html_body,
          })
          return c.json({ vacation: serializeVacation(v) })
        } catch (err) {
          if (err instanceof RangeError) throw new ApiError(422, 'invalid_dates', err.message)
          throw err
        }
      })
      .get('/:id/rules', async (c) => {
        const account = await accounts.get(c.get('app'), id(c.req.param('id')))
        return c.json({ rules: account.rules })
      })
      // Replaces the whole ordered list; rules without an id get one.
      .put('/:id/rules', async (c) => {
        const account = await accounts.get(c.get('app'), id(c.req.param('id')))
        const body = await parseBody(c, RulesBody)
        if (body.rules.some((r) => r.actions.some((a) => a.type === 'forward'))) {
          assertFeature(c.get('app'), 'forwarding')
        }
        const rules = withIds(body.rules)
        const ids = rules.map((r) => r.id)
        if (new Set(ids).size !== ids.length) {
          throw new ApiError(422, 'duplicate_rule_id', 'Rule ids must be unique')
        }
        const own = account.address
        if (rules.some((r) => r.actions.some((a) => a.type === 'forward' && a.to.includes(own)))) {
          throw new ApiError(
            422,
            'invalid_forwarding',
            'A rule cannot forward to the account itself',
          )
        }
        await db
          .update(mailAccounts)
          .set({ rules, updatedAt: new Date() })
          .where(eq(mailAccounts.id, account.id))
        return c.json({ rules })
      })
  )
}
