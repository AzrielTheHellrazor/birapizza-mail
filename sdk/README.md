# biramail

TypeScript client for a [biramail](https://github.com/batuyilmazer/birapizza-mail) server, the
self-hosted multi-tenant mail service. Sending works like the Resend SDK: in most apps,
replacing `new Resend(key)` with `new Biramail(key, { baseUrl })` is all it takes.

```sh
npm install biramail
```

```ts
import { Biramail, verifyWebhook } from 'biramail'

const mail = new Biramail(process.env.BIRAMAIL_API_KEY!, {
  baseUrl: process.env.BIRAMAIL_BASE_URL, // e.g. https://api.example.com
})

const { data, error } = await mail.emails.send(
  { from: 'Shop <hello@shop.example.com>', to: 'jane@example.org', subject: 'Hello', html: '<p>Hello</p>' },
  { idempotencyKey: `welcome-${userId}` },
)

await mail.batch.send([{ from, to, subject, text }])
await mail.emails.get(id)          // status, last_event, per-recipient result
await mail.emails.cancel(id)       // scheduled emails
await mail.accounts.create({ localPart: 'ali' })
await mail.webhooks.create({ url: 'https://app.example.com/hook', events: ['email.delivered', 'email.bounced'] })

// In your webhook receiver (with the raw body):
const event = verifyWebhook(rawBody, req.headers, process.env.BIRAMAIL_WEBHOOK_SECRET!)
```

`baseUrl` (or `BIRAMAIL_BASE_URL`) is required: it is the API URL of your own server.

No call throws for API errors: the result is always `{ data, error }`. `verifyWebhook` throws on
an invalid signature.

The old names `BiraMail` and `@birapizza/mail` still work in existing code; `BiraMail` is an alias
of `Biramail`.

Build: `npm run build:sdk` in the repository root (output in `sdk/dist`).

## License

MIT, see [LICENSE](LICENSE). The service itself is AGPL-3.0-only.
