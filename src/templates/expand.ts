import { z } from 'zod'
import { LANGUAGES, type Language, render, TemplateError } from './index.js'

const TemplateRef = z.object({
  name: z.string().min(1).max(64),
  variables: z.record(z.string(), z.unknown()).optional(),
  language: z.enum(LANGUAGES).optional(),
})

/**
 * Turns `{ template: { name, variables, language } }` in a send request into `subject`, `html` and
 * `text` before the normal validation runs. A `subject` given in the request wins.
 */
export function expandTemplate(raw: unknown, appName: string, ctx: z.RefinementCtx): unknown {
  if (typeof raw !== 'object' || raw === null || !('template' in raw)) return raw
  const { template, ...rest } = raw as Record<string, unknown>
  const ref = TemplateRef.safeParse(template)
  if (!ref.success) {
    for (const i of ref.error.issues) {
      ctx.addIssue({ code: 'custom', message: i.message, path: ['template', ...i.path] })
    }
    return z.NEVER
  }
  if (rest.html !== undefined || rest.text !== undefined) {
    ctx.addIssue({
      code: 'custom',
      message: 'Use either template or html/text',
      path: ['template'],
    })
    return z.NEVER
  }
  try {
    const out = render(ref.data.name, ref.data.variables, {
      language: ref.data.language as Language | undefined,
      appName,
    })
    return { ...rest, subject: rest.subject ?? out.subject, html: out.html, text: out.text }
  } catch (err) {
    if (!(err instanceof TemplateError)) throw err
    for (const i of err.issues) {
      ctx.addIssue({ code: 'custom', message: i.message, path: i.path.split('.') })
    }
    return z.NEVER
  }
}

/** `schema` with templates expanded first; for arrays, each entry. */
export function withTemplates<T extends z.ZodType>(schema: T, appName: string, array = false) {
  return z
    .unknown()
    .transform((raw, ctx) =>
      array && Array.isArray(raw)
        ? raw.map((item) => expandTemplate(item, appName, ctx))
        : expandTemplate(raw, appName, ctx),
    )
    .pipe(schema)
}
