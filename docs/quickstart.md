# Quickstart

Send your first email through biramail in about five minutes.

Throughout this guide:

- `https://api.example.com` is your biramail server's API URL. Use `http://localhost:3000` for a
  local development server.
- `example.com` is the server's base mail domain (`MAIL_BASE_DOMAIN`). Every app gets its own
  sub-domain, so an app with the slug `shop` sends from `@shop.example.com`.

You need a running biramail server. See the installation section of the main
[README](../README.md) to set one up.

## 1. Create an app and an API key

An **app** is a tenant: it has its own mail domain, API keys, mailboxes, webhooks and limits, and
can't see other apps. Create one in any of these ways:

**The console.** Open `https://api.example.com/console`, sign in with the server's `ADMIN_TOKEN`
and run the setup wizard ("new app"). At the end it shows the API key, a ready `.env` block, code
snippets and the MCP command.

**The admin API.** One call does the whole wizard:

```sh
curl -X POST https://api.example.com/admin/setup \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "slug": "shop", "name": "Shop" }'
```

**An AI assistant.** Connect an MCP client to `https://api.example.com/mcp` (see
[MCP](../README.md#mcp-sunucusu-mcp)) and ask it to set up an app. It calls the `setup_app` tool.

Each way returns an API key like `bm_OymdD9ke_zs7oWOw...`. It is shown **only once**, so store it
now, for example in your app's `.env`:

```sh
BIRAMAIL_API_KEY=bm_...
BIRAMAIL_BASE_URL=https://api.example.com
```

Check that the key works:

```sh
curl https://api.example.com/v1/app -H "Authorization: Bearer $BIRAMAIL_API_KEY"
```

The response includes `mail_domain` (for example `shop.example.com`): you can send from any
address on it.

## 2. Send an email

### curl

```sh
curl -X POST https://api.example.com/v1/emails \
  -H "Authorization: Bearer $BIRAMAIL_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "from": "Shop <hello@shop.example.com>",
    "to": ["you@example.org"],
    "subject": "Hello from biramail",
    "html": "<p>It works!</p>"
  }'
```

```json
{ "id": "6b89f0f4-5061-4d63-b90c-375c5391bb39" }
```

### Node.js (fetch)

```ts
const res = await fetch(`${process.env.BIRAMAIL_BASE_URL}/v1/emails`, {
  method: 'POST',
  headers: {
    authorization: `Bearer ${process.env.BIRAMAIL_API_KEY}`,
    'content-type': 'application/json',
  },
  body: JSON.stringify({
    from: 'Shop <hello@shop.example.com>',
    to: 'you@example.org',
    subject: 'Hello from biramail',
    html: '<p>It works!</p>',
  }),
})
const { id } = await res.json()
```

### Node.js (SDK)

The TypeScript SDK lives in [`sdk/`](../sdk/README.md) (MIT licensed). It isn't published to npm
yet: build it with `npm run build:sdk` and depend on the `sdk/` folder, or copy it into your
project.

```ts
import { BiraMail } from '@birapizza/mail'

const mail = new BiraMail(process.env.BIRAMAIL_API_KEY!, {
  baseUrl: process.env.BIRAMAIL_BASE_URL,
})

const { data, error } = await mail.emails.send({
  from: 'Shop <hello@shop.example.com>',
  to: 'you@example.org',
  subject: 'Hello from biramail',
  html: '<p>It works!</p>',
})
```

Calls never throw on API errors. They return `{ data, error }`, like the Resend SDK.

The official **Resend SDK works too**: set `RESEND_BASE_URL=https://api.example.com/v1`. See
[Migrating from Resend](migrating-from-resend.md).

### Python

```python
import os, requests

res = requests.post(
    f"{os.environ['BIRAMAIL_BASE_URL']}/v1/emails",
    headers={"Authorization": f"Bearer {os.environ['BIRAMAIL_API_KEY']}"},
    json={
        "from": "Shop <hello@shop.example.com>",
        "to": ["you@example.org"],
        "subject": "Hello from biramail",
        "html": "<p>It works!</p>",
    },
)
res.raise_for_status()
print(res.json()["id"])
```

## 3. Check delivery

```sh
curl https://api.example.com/v1/emails/<id> -H "Authorization: Bearer $BIRAMAIL_API_KEY"
```

`last_event` is the latest delivery event (`queued`, `scheduled`, `delivered`, `deferred`,
`bounced`, `suppressed`, `canceled`, `expired`, ...). `recipients` shows each recipient's status,
attempt count and the receiving server's last SMTP response.

Temporary failures are retried for up to 5 days. Addresses that hard-bounce or complain go on the
app's suppression list and later sends to them are `suppressed`.

## 4. Get events with webhooks

Instead of polling, let biramail call you:

```sh
curl -X POST https://api.example.com/v1/webhooks \
  -H "Authorization: Bearer $BIRAMAIL_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{ "url": "https://yourapp.example.org/hooks/mail", "events": ["email.delivered", "email.bounced", "email.received"] }'
```

The response contains a `secret` (`whsec_...`), shown only once. Each request to your endpoint is
signed per [Standard Webhooks](https://www.standardwebhooks.com), the same scheme Resend uses via
Svix, so any Standard Webhooks or Svix verifier works. With the SDK:

```ts
import { verifyWebhook } from '@birapizza/mail'

// Use the raw body, exactly as received.
const event = verifyWebhook(rawBody, req.headers, process.env.BIRAMAIL_WEBHOOK_SECRET!)
if (event.type === 'email.bounced') {
  console.log('bounced:', event.data.recipient)
}
```

The body is `{ "type", "created_at", "data" }`. Non-2xx answers and timeouts (10 s) are retried
with backoff for about 16 hours.

Events: `email.sent`, `email.scheduled`, `email.delivered`, `email.delivery_delayed`,
`email.bounced`, `email.suppressed`, `email.canceled`, `email.expired`, `email.complained`,
`email.opened`, `email.clicked`, `email.received`, `account.quota_warning`.

## 5. Make sends safe to retry

Add an `Idempotency-Key` header (1-256 characters). A retry with the same key and body returns
the first response instead of sending twice, for 24 hours:

```sh
curl -X POST https://api.example.com/v1/emails \
  -H "Authorization: Bearer $BIRAMAIL_API_KEY" \
  -H "Idempotency-Key: welcome-user-42" \
  -H "Content-Type: application/json" \
  -d '{ "from": "hello@shop.example.com", "to": "you@example.org", "subject": "Welcome", "text": "Hi!" }'
```

## Errors

Every error has the same shape:

```json
{ "error": { "code": "validation_error", "message": "Request is invalid", "details": [{ "path": "scheduled_at", "message": "Invalid ISO datetime" }] } }
```

Common codes:

| Status | Code | Meaning |
|---|---|---|
| 401 | `unauthorized` | Missing or wrong API key |
| 403 | `feature_disabled` | The operator turned this feature off for your app (`details.feature`) |
| 403 | `forbidden` | The app is suspended |
| 422 | `validation_error` | A field is invalid; see `details` |
| 422 | `invalid_sender` | `from` is not on one of your app's domains |
| 429 | `daily_limit_reached` | The app's daily send limit (counted in recipients) is used up |

## Next steps

- **Built-in templates**: send a verification code, magic link, password reset or notice without
  writing HTML: `"template": { "name": "verification_code", "variables": { "code": "482913" } }`.
  `GET /v1/templates` lists them.
- **Magic links**: passwordless sign-in for your users with `POST /v1/magic-links` and
  `POST /v1/magic-links/verify`.
- **Mailboxes**: `POST /v1/accounts` opens a real mailbox that receives mail and works with IMAP,
  POP3, JMAP and SMTP submission.
- **Custom domains**: `POST /v1/domains` returns the DNS records to send from your own domain.
- **Scheduling, TTL, tracking**: `scheduled_at`, `ttl` and `tracking` on `POST /v1/emails`.

The full reference is the [OpenAPI spec](openapi.yaml). Feature details are in the main
[README](../README.md).
