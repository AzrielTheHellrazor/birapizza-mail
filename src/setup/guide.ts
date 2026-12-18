import { t } from '../i18n/index.js'
import { brandName, DOCS_URL, PRODUCT, SDK_CLASS, SDK_PACKAGE } from '../lib/brand.js'

/**
 * What a new app's developer needs right after setup: the `.env` lines, ready-to-run code that
 * sends a first email, and how to connect an AI client to the MCP server with the app's key.
 */
export interface IntegrationGuide {
  api_url: string
  from: string
  env: string
  snippets: { typescript: string; fetch: string; curl: string }
  mcp: { url: string; claude_code: string }
  docs_url: string
}

export function integrationGuide(input: {
  apiUrl: string
  slug: string
  /** Default sender for the examples. */
  from: string
  /** The plain key, or a placeholder when it is no longer known. */
  key: string
}): IntegrationGuide {
  const api = input.apiUrl.replace(/\/+$/, '')
  const body = {
    from: input.from,
    to: 'you@example.com',
    subject: t('Hello'),
    html: `<p>${t('{brand} works.').replace('{brand}', brandName())}</p>`,
  }
  const typescript = [
    `import { ${SDK_CLASS} } from '${SDK_PACKAGE}'`,
    '',
    `const mail = new ${SDK_CLASS}(process.env.BIRAMAIL_API_KEY!, {`,
    '  baseUrl: process.env.BIRAMAIL_BASE_URL,',
    '})',
    '',
    `const { data, error } = await mail.emails.send(${JSON.stringify(body, null, 2)})`,
  ].join('\n')
  // The snippet's own template literals are meant literally.
  const fetchSnippet = [
    // biome-ignore lint/suspicious/noTemplateCurlyInString: generated code
    'const res = await fetch(`${process.env.BIRAMAIL_BASE_URL}/v1/emails`, {',
    "  method: 'POST',",
    '  headers: {',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: generated code
    '    authorization: `Bearer ${process.env.BIRAMAIL_API_KEY}`,',
    "    'content-type': 'application/json',",
    '  },',
    `  body: JSON.stringify(${JSON.stringify(body, null, 2).replace(/\n/g, '\n  ')}),`,
    '})',
    'const { id } = await res.json()',
  ].join('\n')
  const curl = [
    `curl -X POST ${api}/v1/emails \\`,
    `  -H "Authorization: Bearer ${input.key}" \\`,
    '  -H "Content-Type: application/json" \\',
    `  -d '${JSON.stringify(body)}'`,
  ].join('\n')
  const mcpUrl = `${api}/mcp`
  return {
    api_url: api,
    from: input.from,
    env: `BIRAMAIL_API_KEY=${input.key}\nBIRAMAIL_BASE_URL=${api}`,
    snippets: { typescript, fetch: fetchSnippet, curl },
    mcp: {
      url: mcpUrl,
      claude_code: `claude mcp add --transport http ${PRODUCT}-${input.slug} ${mcpUrl} --header "Authorization: Bearer ${input.key}"`,
    },
    docs_url: DOCS_URL,
  }
}
