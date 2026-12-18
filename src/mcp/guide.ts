import { baseDomain } from '../lib/base-domain.js'
import { brandName, PRODUCT, SDK_CLASS, SDK_PACKAGE } from '../lib/brand.js'

/** URI of the developer guide resource. */
export const GUIDE_URI = `${PRODUCT}://guide`

/** Developer guide served as an MCP resource (`biramail://guide`). Kept short on purpose. */
export function developerGuide(apiUrl: string): string {
  const name = brandName()
  const base = baseDomain() ?? 'example.com'
  return `# ${name} developer guide

${name} is the mail service of ${base}. Each app has its own domain (\`<slug>.${base}\`),
an API key (\`bm_...\`) and optional features: mailboxes, JMAP/IMAP access, forwarding, invite codes,
magic links, templates, webhooks and own domains.

## Connect

\`\`\`
BIRAMAIL_API_KEY=bm_...
BIRAMAIL_BASE_URL=${apiUrl}
\`\`\`

Every request: \`Authorization: Bearer $BIRAMAIL_API_KEY\`. Errors are
\`{ "error": { "code", "message", "details"? } }\`; \`403 feature_disabled\` means the app has that
feature switched off.

## Send

\`POST /v1/emails\` is Resend compatible: \`{ from, to, subject, html?, text?, cc?, bcc?, reply_to?,
attachments?, tags?, headers?, scheduled_at? }\` -> \`{ id }\`. Send an \`Idempotency-Key\` header to
retry safely. \`POST /v1/emails/batch\` takes up to 100. \`GET /v1/emails/:id\` gives the status per
recipient. \`from\` must be on the app's domain (any local part), an own verified domain, or a
claimed \`@${base}\` address.

Built-in templates instead of html/text: \`{ "template": { "name": "verification_code",
"variables": { "code": "123456" }, "language": "tr" } }\`. List them with \`GET /v1/templates\`
(verify_email, verification_code, password_reset, magic_link, invite, notice).

## TypeScript

\`\`\`ts
import { ${SDK_CLASS} } from '${SDK_PACKAGE}'
const mail = new ${SDK_CLASS}(process.env.BIRAMAIL_API_KEY!, { baseUrl: process.env.BIRAMAIL_BASE_URL })
const { data, error } = await mail.emails.send({ from, to, subject, html })
\`\`\`

Without the SDK any HTTP client works (\`fetch\` with the bearer header).

## Receive

- Mailboxes: \`POST /v1/accounts { local_part }\` opens \`<local_part>@<app domain>\`; read mail with
  \`GET /v1/accounts/:id/messages\`, or JMAP (\`/jmap\`) and IMAP with the account's password.
- Webhooks: \`POST /v1/webhooks { url, events }\` returns a secret; events are signed (Standard
  Webhooks). Verify with \`verifyWebhook(rawBody, headers, secret)\` from the SDK. Events:
  email.sent, email.delivered, email.bounced, email.complained, email.received and more.

## Modules

- Magic links: \`POST /v1/magic-links { email, redirect_url }\` mails a one-time link
  (\`?token=...\`); \`POST /v1/magic-links/verify { token }\` tells you whose it was.
- Invite codes: \`POST /v1/invites\` -> code; people redeem it at \`POST /v1/signup\`.
- Own domains: \`POST /v1/domains { domain }\` -> DNS records; \`POST /v1/domains/:id/verify\`.
- @${base} addresses (when allowed): \`POST /v1/addresses { local_part }\`.

## Limits

Each app has a daily send limit (rolling 24 h) and may have an account limit. High bounce or
complaint rates pause sending automatically.
`
}

/** Prompt text that walks an assistant through adding mail to a project. */
export function setupPrompt(): string {
  return `Add ${brandName()} email sending to this project.

1. Read the ${GUIDE_URI} resource.
2. If no app exists yet for this project, check a slug with check_slug, then call setup_app with
   only the features the project needs. Keep the returned API key: it is shown once.
3. Put BIRAMAIL_API_KEY and BIRAMAIL_BASE_URL into the project's env file (never commit it) and
   the example env file without the secret.
4. Add a small mail module in the project's language that sends through POST /v1/emails (or the
   ${SDK_PACKAGE} SDK for TypeScript), using a built-in template where one fits.
5. If the project needs to react to delivery or inbound mail, create a webhook and verify its
   signatures.
6. Send one test email to the developer and report the email id and status.`
}
