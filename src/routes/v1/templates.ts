import { Hono } from 'hono'
import { z } from 'zod'
import { ApiError } from '../../lib/errors.js'
import { requireFeature } from '../../lib/features.js'
import { parseBody } from '../../lib/validation.js'
import { describeTemplates, LANGUAGES, render, TemplateError } from '../../templates/index.js'
import type { AppEnv } from '../../types.js'

const PreviewBody = z.object({
  variables: z.record(z.string(), z.unknown()).default({}),
  language: z.enum(LANGUAGES).optional(),
})

/** `/v1/templates`: the built-in templates, usable in `POST /v1/emails` as `template`. */
export function v1TemplateRoutes() {
  return new Hono<AppEnv>()
    .use(requireFeature('templates'))
    .get('/', (c) => c.json({ templates: describeTemplates() }))
    .post('/:name/preview', async (c) => {
      const body = await parseBody(c, PreviewBody)
      try {
        return c.json(
          render(c.req.param('name'), body.variables, {
            language: body.language,
            appName: c.get('app').name,
          }),
        )
      } catch (err) {
        if (err instanceof TemplateError) {
          throw new ApiError(422, 'validation_error', err.message, err.issues)
        }
        throw err
      }
    })
}
