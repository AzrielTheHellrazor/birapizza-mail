import { z } from 'zod'

/**
 * Inbound filter rules (decision Y3): our own JSON model, conditions -> actions, evaluated in
 * order on every non-junk message an account receives. Kept free of database imports so the
 * schema can use the type.
 */

export const RULE_FIELDS = ['from', 'to', 'cc', 'subject', 'list_id', 'header', 'size'] as const
export const RULE_OPS = [
  'contains',
  'not_contains',
  'equals',
  'not_equals',
  'starts_with',
  'ends_with',
  'exists',
  'gt',
  'lt',
] as const

const conditionSchema = z
  .object({
    field: z.enum(RULE_FIELDS),
    /** Header name for field "header". */
    header: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9-]{1,100}$/)
      .optional(),
    op: z.enum(RULE_OPS),
    /** Text (compared case-insensitively) or, for size, bytes. Not used by "exists". */
    value: z.union([z.string().max(500), z.number().int().min(0)]).optional(),
  })
  .refine((c) => c.field !== 'header' || c.header, 'header is required for field "header"')
  .refine(
    (c) => (c.field === 'size') === (c.op === 'gt' || c.op === 'lt'),
    'size uses gt/lt, the other fields the text operators',
  )
  .refine(
    (c) => c.op === 'exists' || c.value !== undefined,
    'value is required except for "exists"',
  )

const actionSchema = z.discriminatedUnion('type', [
  /** Into a mailbox, by name or path ("Faturalar", "Projeler/2026") or JMAP id. */
  z.object({ type: z.literal('move'), mailbox: z.string().trim().min(1).max(255) }),
  z.object({ type: z.literal('mark_read') }),
  z.object({ type: z.literal('flag') }),
  z.object({
    type: z.literal('add_keyword'),
    keyword: z
      .string()
      .regex(/^[A-Za-z0-9_$.-]{1,64}$/)
      .refine((k) => !k.startsWith('$') || ['$important', '$junk', '$notjunk'].includes(k), {
        message: 'system keywords cannot be set',
      }),
  }),
  z.object({ type: z.literal('junk') }),
  /** Not stored at all. */
  z.object({ type: z.literal('discard') }),
  /** A copy to these addresses (needs the forwarding feature). */
  z.object({ type: z.literal('forward'), to: z.array(z.email().max(320)).min(1).max(5) }),
])

export const ruleSchema = z.object({
  id: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .optional(),
  name: z.string().trim().max(200).optional(),
  enabled: z.boolean().default(true),
  /** all: every condition must match; any: one is enough. No conditions matches every mail. */
  match: z.enum(['all', 'any']).default('all'),
  conditions: z.array(conditionSchema).max(10).default([]),
  actions: z.array(actionSchema).min(1).max(5),
  /** Later rules are skipped once this one matched. */
  stop: z.boolean().default(false),
})

export const MAX_RULES = 100
export const rulesSchema = z.array(ruleSchema).max(MAX_RULES)

export type RuleInput = z.input<typeof ruleSchema>
export type MailRule = z.output<typeof ruleSchema> & { id: string }
export type RuleCondition = MailRule['conditions'][number]
export type RuleAction = MailRule['actions'][number]
