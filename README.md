# birapizza-mail (biramail)

bira.pizza uygulamaları için çok kiracılı (multi-tenant) mail servisi. Stalwart'ı kademeli olarak
değiştirecek olan servis. Stack: TypeScript, Hono, PostgreSQL (Drizzle ORM), Node 22.

Yol haritası ve kararlar: proje takip belgesi (biramail: proje takibi).

## Kavramlar

- **App (kiracı):** Mail servisini kullanan her uygulama. Her app'in değişmez bir `slug`'ı ve
  `<slug>.mail.bira.pizza` mail domaini vardır.
- **API anahtarı:** Bir app'e bağlıdır ve yalnızca o app'in kaynaklarını görür. Biçim:
  `bm_<8 karakter>_<40 karakter>`. Düz anahtar yalnızca oluşturulurken bir kez döner; veritabanında
  yalnızca SHA-256 özeti tutulur.
- **Admin token:** `/admin` uçları için `ADMIN_TOKEN` ortam değişkeni (operatör erişimi).

## API

Tüm istekler `Authorization: Bearer <token>` ile. Hatalar her zaman
`{ "error": { "code", "message", "details?" } }` biçimindedir.

| Method | Yol | Yetki | Açıklama |
|---|---|---|---|
| GET | `/health` | yok | Canlılık |
| GET | `/health/ready` | yok | Veritabanı erişilebilir mi |
| POST | `/admin/apps` | admin | App oluştur `{ slug, name }` |
| GET | `/admin/apps` | admin | App'leri listele |
| GET | `/admin/apps/:id` | admin | App detayı |
| PATCH | `/admin/apps/:id` | admin | `{ name?, status?: "active" \| "suspended", daily_send_limit? }` |
| GET | `/admin/apps/:id/dns` | admin | App domaininin MX, SPF, DKIM, DMARC kayıtları |
| POST | `/admin/apps/:id/keys` | admin | API anahtarı oluştur `{ name }` (anahtar bir kez döner) |
| GET | `/admin/apps/:id/keys` | admin | Anahtarları listele (gizli kısım olmadan) |
| DELETE | `/admin/apps/:id/keys/:keyId` | admin | Anahtarı iptal et |
| GET | `/v1/app` | app anahtarı | Anahtarın ait olduğu app |
| POST | `/v1/accounts` | app anahtarı | Mail hesabı aç `{ local_part, display_name?, password? }`. Şifre verilmezse üretilir ve bir kez döner |
| GET | `/v1/accounts?limit=&cursor=` | app anahtarı | Hesapları listele (adrese göre sıralı, `next_cursor` ile sayfalı) |
| GET | `/v1/accounts/:id` | app anahtarı | Hesap detayı |
| PATCH | `/v1/accounts/:id` | app anahtarı | `{ display_name?, password? }` |
| DELETE | `/v1/accounts/:id` | app anahtarı | Hesabı sil (klasörleri ve mailleriyle) |
| GET | `/v1/accounts/:id/mailboxes` | app anahtarı | Klasörler, toplam ve okunmamış sayılarıyla |
| GET | `/v1/accounts/:id/messages?mailbox=&limit=&cursor=` | app anahtarı | Mailler, yeniden eskiye. `mailbox` id veya rol (`inbox`, `sent`, ...) |
| POST | `/v1/accounts/:id/messages?mailbox=&keywords=` | app anahtarı | Ham maili (`message/rfc822`) içe aktar |
| GET | `/v1/accounts/:id/messages/:mid` | app anahtarı | Mail, metin/HTML gövde ve ek listesiyle |
| GET | `/v1/accounts/:id/messages/:mid/raw` | app anahtarı | Ham mail (`message/rfc822`) |
| PATCH | `/v1/accounts/:id/messages/:mid` | app anahtarı | `{ keywords?, mailbox_ids? }` (okundu, yıldız, taşıma) |
| DELETE | `/v1/accounts/:id/messages/:mid` | app anahtarı | Maili kalıcı sil |

Askıya alınmış (`suspended`) bir app'in anahtarları `403` alır.

Hesap adresi `<local_part>@<slug>.mail.bira.pizza` olur. `local_part` küçük harfe çevrilir; a-z, 0-9,
`.`, `_`, `-` içerebilir (`+` alt adresleme için ayrılmış). `postmaster`, `abuse`, `hostmaster`,
`mailer-daemon` ayrılmıştır. Şifreler scrypt ile hashlenir, en az 12 karakterdir.

Her hesap Inbox, Drafts, Sent, Junk, Trash, Archive klasörleriyle açılır. Mail modeli JMAP'e (RFC 8621)
yakındır: bir mail birden çok klasörde olabilir, `keywords` (`$seen`, `$flagged`, ...) ile işaretlenir ve
`thread_id` ile konuşmalara gruplanır. Ham mail `BLOB_DIR` altında SHA-256 adıyla bir kez saklanır.

## Gelen mail (SMTP)

Servis `SMTP_INBOUND_PORT` (varsayılan 2525, üretimde host'un 25'i buraya yönlendirilir) üzerinde MX olarak
mail kabul eder. Yalnızca aktif app'lerin var olan hesaplarına gelen mail alınır, alt adresler
(`ali+haber@...`) `ali@...` hesabına gider. Bilinmeyen kullanıcı `550 5.1.1`, başka domain
`550 5.7.1` (relay yok), askıdaki app `550 5.2.1`, büyük mail `552` alır. Mail, `Return-Path`,
`Delivered-To` ve `Received` başlıkları eklenerek alıcının Inbox'ına yazılır. Bu dinleyicide AUTH
yoktur; `SMTP_TLS_KEY_FILE`/`SMTP_TLS_CERT_FILE` verilirse STARTTLS açılır.

Henüz yok: SPF/DKIM/DMARC doğrulama, spam filtresi ve bağlantı hız sınırı.

## Giden mail (Resend ve Stalwart relay'inin yerine)

Giden mailler kuyruğa alınır (`outbound_messages`, alıcı başına `outbound_recipients`), app domaininin
DKIM anahtarıyla (RSA 2048, `rsa-sha256`, relaxed/relaxed) imzalanır ve alıcı domaininin MX
sunucularına port 25'ten doğrudan teslim edilir (fırsatçı STARTTLS). Her mesaj ve hedef domain için tek
SMTP oturumu açılır.

- **Yeniden deneme:** 4xx ve bağlantı hataları 1 dk, 5 dk, 15 dk, 30 dk, 1 sa, 2 sa, 4 sa, sonra 8 saatte
  bir denenir; 5 gün sonunda `expired` olarak bounce edilir.
- **Bounce:** 5xx kalıcıdır. Adres kaynaklı hatalar (5.1.x) adresi app'in suppression listesine ekler;
  sonraki gönderimlerde bu adres `suppressed` olur. Gönderen bir hesapsa Inbox'ına RFC 3464 DSN düşer.
- **Isınma ve kötüye kullanım:** her app'in 24 saatlik `daily_send_limit` sınırı var (varsayılan 200,
  `PATCH /admin/apps/:id` ile değişir). Gönderen adres yalnızca app'in kendi domaininden olabilir.
- **Olaylar:** her alıcı için `queued`, `deferred`, `delivered`, `bounced`, `suppressed` olayları
  `email_events` tablosuna yazılır (webhook'lar bir sonraki adımda).
- **DNS:** `GET /admin/apps/:id/dns` app domaininin MX, SPF, DKIM ve DMARC kayıtlarını verir; DKIM
  anahtarı ilk çağrıda üretilir.

Birden çok süreç güvenle çalışabilir: alıcılar `FOR UPDATE SKIP LOCKED` ve süreli kilitle alınır.

Servis kendi mail motorudur: Stalwart'a bağlanmaz. Hesaplar, şifreler ve (sonraki adımlarda) mailler
bu servisin veritabanında tutulur.

## Geliştirme

```sh
cp .env.example .env          # DATABASE_URL ve ADMIN_TOKEN'ı doldur
npm install
npm run dev                   # açılışta migration'ları uygular
```

Testler gerçek bir PostgreSQL kullanır (`TEST_DATABASE_URL`, varsayılan
`postgres://biramail:biramail@localhost:5432/biramail_test`):

```sh
npm run lint && npm run typecheck && npm test
```

Şema değişikliği: `src/db/schema.ts`'i düzenle, `npm run db:generate` ile migration üret ve commit'le.
Servis açılışta bekleyen migration'ları kendisi uygular (`npm run db:migrate` ile elle de çalıştırılabilir).
