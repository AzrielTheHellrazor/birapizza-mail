# Migrating from Resend

biramail's sending API was built to be a drop-in replacement for Resend's: the same endpoint
shapes, field names, batch rules, idempotency keys and webhook signatures. For most apps the
migration is a change of base URL and API key.

In this guide `https://api.example.com` is your biramail server and `shop.example.com` is your
app's mail domain.

## Overview

| | Resend | biramail |
|---|---|---|
| Base URL | `https://api.resend.com` | `https://api.example.com/v1` |
| API key | `re_...` | `bm_...` (one app per key) |
| Send | `POST /emails` | `POST /v1/emails` (same body) |
| Batch | `POST /emails/batch` (100) | `POST /v1/emails/batch` (100) |
| Get / list | `GET /emails/:id`, `GET /emails` | `GET /v1/emails/:id`, `GET /v1/emails` |
| Reschedule / cancel | `PATCH /emails/:id`, `POST /emails/:id/cancel` | same under `/v1` |
| Idempotency | `Idempotency-Key` header, 24 h | same |
| Webhook signatures | Svix | Standard Webhooks, with `svix-*` headers too |
| Error body | `{ statusCode, name, message }` | `{ error: { code, message, details } }` |

## Option A: keep the Resend SDK

The official Node.js SDK (`resend`) reads its base URL from `RESEND_BASE_URL`. Point it at your
server's `/v1` prefix and pass a biramail key:

```sh
RESEND_BASE_URL=https://api.example.com/v1
RESEND_API_KEY=bm_...
```

```ts
import { Resend } from 'resend'

const resend = new Resend(process.env.RESEND_API_KEY)

const { data, error } = await resend.emails.send(
  {
    from: 'Shop <hello@shop.example.com>',
    to: ['customer@example.org'],
    subject: 'Your order',
    html: '<p>Thanks!</p>',
    replyTo: 'support@shop.example.com',
    tags: [{ name: 'category', value: 'order' }],
  },
  { idempotencyKey: 'order-42' },
)
```

These calls were tested with `resend` 6.x against biramail: `emails.send` (with attachments,
`replyTo`, `tags`, `scheduledAt` and `idempotencyKey`), `batch.send`, `emails.get`,
`emails.list`, `emails.update`, `emails.cancel` and `webhooks.verify`. `react` emails work as
well, since the SDK renders them to HTML before sending.

**Error handling differs.** On an error the SDK hands back biramail's error body as is, so
`error` is `{ error: { code, message, details } }` instead of `{ name, message }`. A plain
`if (error)` check still works. If you read `error.name` or `error.message`, read
`error.error.code` and `error.error.message` instead, or switch to option B.

Other SDK areas (domains, audiences, contacts, broadcasts, API keys, webhook management) talk
to Resend-only endpoints. Don't use them against biramail; see [What's different](#whats-different).

## Option B: the biramail SDK

The [`biramail`](../sdk/README.md) SDK keeps Resend's shapes (`emails.send`,
`batch.send`, `{ data, error }`) and adds biramail's features: templates, accounts, invites,
magic links, domains, webhooks and `verifyWebhook`. Errors come back as
`{ statusCode, name, message, details }` like Resend's. In most code the switch is:

```diff
- import { Resend } from 'resend'
- const resend = new Resend(process.env.RESEND_API_KEY)
+ import { Biramail } from 'biramail'
+ const resend = new Biramail(process.env.BIRAMAIL_API_KEY!, { baseUrl: process.env.BIRAMAIL_BASE_URL })
```

The SDK isn't on npm yet: build it with `npm run build:sdk` and depend on the `sdk/` folder.

## Option C: plain HTTP

If you call Resend's REST API directly (any language), change the URL and key. The JSON body is
the same:

```diff
- POST https://api.resend.com/emails
- Authorization: Bearer re_...
+ POST https://api.example.com/v1/emails
+ Authorization: Bearer bm_...
```

## Migration checklist

1. **Create an app** for each Resend project or environment and save its API key. See the
   [Quickstart](quickstart.md#1-create-an-app-and-an-api-key).
2. **Choose the sending domain.**
   - Fastest: send from the app's own domain (`@shop.example.com`). It works right away with no
     DNS changes on your side.
   - Your own domain: `POST /v1/domains { "domain": "yourbrand.com" }` returns the records to
     publish (verification TXT, MX, SPF, DKIM, DMARC). Publish them, then call
     `POST /v1/domains/:id/verify`. Remove Resend's records (its DKIM key and the `send`
     sub-domain's MX/SPF) once traffic has moved.
3. **Switch the client** with option A, B or C above.
4. **Move webhooks.** Create endpoints with `POST /v1/webhooks` (or in the console). Event
   names are the same. Store the new `whsec_...` secret: signatures keep verifying with your
   existing Svix or `resend.webhooks.verify` code, only the secret changes.
5. **Update error handling** if you read Resend error names (see the table below).
6. **Ramp up gradually.** biramail delivers from your own server's IP. A new IP needs warm-up,
   so move traffic in steps (the server's `WARMUP_*` settings cap volume per day) instead of
   switching everything at once.
7. **Check the daily limit.** Each app has a `daily_send_limit` counted in recipients (default
   200). Ask the operator to raise it before moving large volumes.

## Webhooks

The body is the same shape as Resend's: `{ "type", "created_at", "data" }`. For delivery events
`data` has `email_id`, `from`, `to`, `subject`, `tags`, `created_at`, plus `recipient` (the
recipient this event is about) and, where useful, `detail` (for example the bounce response).

Each request carries `webhook-id`, `webhook-timestamp` and `webhook-signature`, and the same
values as `svix-id`, `svix-timestamp` and `svix-signature`. All of these work unchanged:

```ts
// Resend SDK
resend.webhooks.verify({ payload: rawBody, headers: { id, timestamp, signature }, webhookSecret })

// svix
new Webhook(secret).verify(rawBody, headers)

// biramail SDK
verifyWebhook(rawBody, headers, secret)
```

| Event | Notes |
|---|---|
| `email.sent`, `email.delivered`, `email.delivery_delayed`, `email.bounced`, `email.complained`, `email.opened`, `email.clicked`, `email.scheduled`, `email.suppressed` | Same meaning as Resend's |
| `email.canceled` | A scheduled email was canceled |
| `email.expired` | A recipient wasn't reached within the email's `ttl` |
| `email.received` | Mail arrived in one of the app's mailboxes |
| `account.quota_warning` | A mailbox passed 90% of its quota |

Resend's `email.failed` has no separate event: a send that can't be accepted fails at the API
call, and a delivery that fails permanently is `email.bounced`.

Failed deliveries are retried 9 times over about 16 hours (5 s, 30 s, 2 min, 10 min, 30 min,
1 h, 2 h, 4 h, 8 h). Redirects are not followed.

## Error codes

| Resend | biramail | Status |
|---|---|---|
| `missing_api_key`, `invalid_api_key` | `unauthorized` | 401 |
| `validation_error` | `validation_error` (fields in `details`) | 422 |
| `invalid_from_address` | `invalid_sender` | 422 |
| `daily_quota_exceeded` | `daily_limit_reached` | 429 |
| `invalid_idempotency_key` | `validation_error` | 422 |
| `invalid_idempotent_request` | `invalid_idempotent_request` (same key, different body) | 422 |
| `concurrent_idempotent_requests` | `concurrent_idempotent_request` (first request still running) | 409 |
| `not_found` | `not_found` | 404 |

biramail-only codes you may see: `feature_disabled` (403, the operator turned a feature off),
`not_scheduled` (409, rescheduling or canceling an email that already started).

## What's different

**Supported with differences**

- `scheduled_at` must be an ISO 8601 date-time with offset, at most 30 days ahead. Natural
  language like `"in 1 min"` is rejected.
- Attachments need `content` (base64). Remote `path` URLs are not fetched, and `content_id`
  (inline images) is ignored.
- `template` takes a built-in template `name` (`verification_code`, `magic_link`, `notice`,
  ...) instead of a Resend template `id`. See `GET /v1/templates`.
- Batch sends are always all-or-nothing; Resend's permissive batch validation mode doesn't exist.
- `GET /v1/emails` pages with `next_cursor` / `cursor` instead of `has_more`.
- `last_event` can also be `queued`, `deferred`, `canceled` or `expired`, and `GET /v1/emails/:id`
  adds per-recipient status under `recipients`.
- Domains: `/v1/domains` takes `{ "domain" }` and verifies by TXT record. Its shape differs from
  Resend's domains API.

**Not available (yet)**

- Audiences, contacts, segments, topics and broadcasts. A newsletter/mailing-list feature is
  planned. For now, `unsubscribe: true` on a send adds one-click List-Unsubscribe headers.
- API key management through the app API. Keys are created by the operator (console or
  `POST /admin/apps/:id/keys`).
- Resend's SMTP relay with an API key as password. biramail's SMTP submission (587/465) signs in
  with a mailbox's address and password and sends only as that address. Create an account with
  `POST /v1/accounts` for SMTP-only apps.

**Extra in biramail**

Real mailboxes (IMAP, POP3, JMAP, SMTP submission), receiving mail and `email.received`, built-in
templates in Turkish and English, magic links, invite codes, forwarding, auto-reply and filter
rules, delivery `ttl`, opt-in open/click tracking, per-app suppression lists, an MCP server for AI
assistants, and full control over your data.

## Reference

- [Quickstart](quickstart.md)
- [OpenAPI spec](openapi.yaml)
- [Main README](../README.md)
- [Turkish feature reference](tr/reference.md)
