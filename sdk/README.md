# @birapizza/mail

biramail API'si için TypeScript istemcisi. Gönderme kısmı Resend SDK'sı ile aynı şekildedir; çoğu
uygulamada `new Resend(key)` yerine `new BiraMail(key)` yazmak yeterlidir.

```ts
import { BiraMail, verifyWebhook } from '@birapizza/mail'

const mail = new BiraMail(process.env.BIRAMAIL_API_KEY!, { baseUrl: process.env.BIRAMAIL_BASE_URL })

const { data, error } = await mail.emails.send(
  { from: 'Shop <hello@shop.mail.bira.pizza>', to: 'ayse@example.com', subject: 'Merhaba', html: '<p>Merhaba</p>' },
  { idempotencyKey: `welcome-${userId}` },
)

await mail.batch.send([{ from, to, subject, text }])
await mail.emails.get(id)          // durum, last_event, alıcı bazında sonuç
await mail.emails.cancel(id)       // zamanlanmış mailler
await mail.accounts.create({ localPart: 'ali' })
await mail.webhooks.create({ url: 'https://app/hook', events: ['email.delivered', 'email.bounced'] })

// Webhook alıcısında (ham gövde ile):
const event = verifyWebhook(rawBody, req.headers, process.env.BIRAMAIL_WEBHOOK_SECRET!)
```

Hiçbir çağrı API hatası için exception fırlatmaz: sonuç her zaman `{ data, error }` biçimindedir.
`verifyWebhook` geçersiz imzada hata fırlatır.

Derleme: repo kökünde `npm run build:sdk` (çıktı `sdk/dist`).

## Lisans

MIT. Ayrıntı: [LICENSE](LICENSE). Servisin kendisi AGPL-3.0-only lisanslıdır.
