# birapizza-mail (biramail)

bira.pizza'nın kendi mail motoru: uygulamalar için çok kiracılı (multi-tenant) Mail API, masaüstü
uygulaması ve webmail için JMAP/IMAP arka ucu. Stalwart'ın ve Resend'in yerini alır. Stack:
TypeScript, Hono, PostgreSQL (Drizzle ORM), Node 22.

**Projenin amacı, özellikleri, mimarisi, mevcut durumu ve planları: [docs/PROJECT.md](docs/PROJECT.md).**
**Geliştirici dokümanları (İngilizce): [docs/](docs/README.md): [Quickstart](docs/quickstart.md), [Resend'den geçiş](docs/migrating-from-resend.md), [OpenAPI](docs/openapi.yaml).**
Bu dosya API başvurusudur. Eski masaüstü uygulaması belgeleri [deprecated/](deprecated/) altında.

## Kavramlar

- **App (kiracı):** Mail servisini kullanan her uygulama. Her app'in değişmez bir `slug`'ı ve
  `<slug>.bira.pizza` mail domaini vardır.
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
| POST | `/admin/apps` | admin | App oluştur `{ slug, name, features?, max_accounts?, daily_send_limit? }` |
| POST | `/admin/setup` | admin | Kurulum sihirbazı tek çağrıda: `{ slug, name, features?, max_accounts?, daily_send_limit?, base_addresses?, custom_domains?, webhook?, key_name? }`. App, API anahtarı (bir kez), alan adlarının DNS kayıtları, webhook gizli anahtarı ve `guide` (`.env`, kod örnekleri, MCP komutu) döner; bir adım hata verirse her şey geri alınır |
| GET | `/admin/setup/options` | admin | Sihirbazın seçenekleri (ana alan adı, özellikler, webhook olayları, varsayılanlar) |
| GET | `/admin/setup/slug?slug=` | admin | Slug geçerli ve boş mu |
| GET | `/admin/setup/address?local_part=` | admin | `@<ana alan adı>` adresi boş mu |
| GET | `/admin/apps` | admin | App'leri listele |
| GET | `/admin/apps/:id` | admin | App detayı |
| PATCH | `/admin/apps/:id` | admin | `{ name?, status?: "active" \| "suspended", daily_send_limit?, base_domain_access?, features?, max_accounts? }` |
| POST | `/admin/feedback` | admin | Şikâyet raporu (ARF, `message/rfc822`) işle |
| GET | `/admin/apps/:id/dns` | admin | App domaininin MX, SPF, DKIM, DMARC kayıtları |
| POST | `/admin/apps/:id/keys` | admin | API anahtarı oluştur `{ name }` (anahtar bir kez döner) |
| GET | `/admin/apps/:id/keys` | admin | Anahtarları listele (gizli kısım olmadan) |
| DELETE | `/admin/apps/:id/keys/:keyId` | admin | Anahtarı iptal et |
| GET | `/v1/app` | app anahtarı | Anahtarın ait olduğu app |
| POST | `/v1/accounts` | app anahtarı | Mail hesabı aç `{ local_part, domain?, display_name?, password? }`. Şifre verilmezse üretilir ve bir kez döner |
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
| POST | `/v1/emails` | app anahtarı | Mail gönder (Resend uyumlu, aşağıda) → `{ id }` |
| POST | `/v1/emails/batch` | app anahtarı | En çok 100 mail, ek ve zamanlama olmadan → `{ data: [{ id }] }` |
| GET | `/v1/emails?limit=&cursor=` | app anahtarı | Gönderilen mailler, yeniden eskiye |
| GET | `/v1/emails/:id` | app anahtarı | Mail durumu, `last_event` ve alıcı bazında durum |
| PATCH | `/v1/emails/:id` | app anahtarı | Zamanlanmış maili ertele/öne al `{ scheduled_at }` |
| POST | `/v1/emails/:id/cancel` | app anahtarı | Zamanlanmış maili iptal et |
| POST | `/v1/webhooks` | app anahtarı | Webhook ekle `{ url, events }` → `secret` bir kez döner |
| GET | `/v1/webhooks` | app anahtarı | Webhook'ları listele |
| GET/PATCH/DELETE | `/v1/webhooks/:id` | app anahtarı | Detay, `{ url?, events?, enabled? }`, sil |
| POST | `/v1/webhooks/:id/rotate-secret` | app anahtarı | Yeni imza anahtarı |
| GET | `/v1/webhooks/:id/deliveries?limit=` | app anahtarı | Son gönderimler, durum ve hata ile |
| POST | `/v1/invites` | app anahtarı | Davet kodu üret `{ note?, local_part?, max_uses?, expires_at?, send? }` → `code` bir kez döner |
| GET | `/v1/invites` | app anahtarı | Davetleri listele (kullanım sayısıyla) |
| GET/DELETE | `/v1/invites/:id` | app anahtarı | Detay, iptal et |
| POST | `/v1/signup` | yok (davet kodu) | Kodla hesap aç `{ code, local_part?, password, display_name? }` |
| POST | `/v1/domains` | app anahtarı | Kendi alan adını ekle `{ domain }` → yayınlanacak DNS kayıtları |
| GET | `/v1/domains`, `/v1/domains/:id` | app anahtarı | Alan adları, durum ve DNS kayıtları |
| POST | `/v1/domains/:id/verify` | app anahtarı | DNS'i kontrol et; TXT doğruysa alan adı açılır |
| DELETE | `/v1/domains/:id` | app anahtarı | Alan adını kaldır (üzerinde hesap yoksa) |
| GET | `/v1/templates` | app anahtarı | Hazır şablonlar ve değişkenleri |
| POST | `/v1/templates/:name/preview` | app anahtarı | Şablonu dene `{ variables, language? }` → `{ subject, html, text }` |
| POST | `/v1/magic-links` | app anahtarı | Kullanıcıya giriş linki yolla `{ email, redirect_url, from?, language?, expires_in_minutes?, metadata?, subject?, text?, html? }` |
| POST | `/v1/magic-links/verify` | app anahtarı | Linkteki token'ı tek seferlik doğrula `{ token }` → `{ email, metadata }` |

Askıya alınmış (`suspended`) bir app'in anahtarları `403` alır.

Hesap adresi `<local_part>@<slug>.bira.pizza` olur. `local_part` küçük harfe çevrilir; a-z, 0-9,
`.`, `_`, `-` içerebilir (`+` alt adresleme için ayrılmış). `postmaster`, `abuse`, `hostmaster`,
`mailer-daemon` ayrılmıştır. Şifreler scrypt ile hashlenir, en az 12 karakterdir.

Her hesap Inbox, Drafts, Sent, Junk, Trash, Archive klasörleriyle açılır. Mail modeli JMAP'e (RFC 8621)
yakındır: bir mail birden çok klasörde olabilir, `keywords` (`$seen`, `$flagged`, ...) ile işaretlenir ve
`thread_id` ile konuşmalara gruplanır. Ham mail `BLOB_DIR` altında SHA-256 adıyla bir kez saklanır.

### Özel alan adları

Her app'in birincil alan adı `<slug>.bira.pizza`'dır. App kendi alan adını da ekleyebilir:

1. `POST /v1/domains { "domain": "ornek.com" }` yayınlanacak kayıtları döner: doğrulama TXT'si
   (`_biramail.ornek.com` = `biramail-verify=<token>`), MX, SPF, alan adına özel DKIM anahtarı ve DMARC.
2. Kayıtlar girildikten sonra `POST /v1/domains/:id/verify`. Doğrulama TXT'si bulunursa alan adı
   `verified` olur; MX, SPF, DKIM ve DMARC durumu da `checks` içinde döner (bilgi amaçlı).
3. Doğrulanmış alan adında hesap açılır (`POST /v1/accounts { local_part, domain }`), o adrese gelen
   mail kabul edilir ve o adresten gönderilen mail alan adının kendi DKIM anahtarıyla imzalanır.

Aynı yerel kısım app'in her alan adında ayrı hesap olabilir (`ali@ornek.com` ve
`ali@shop.bira.pizza`). Bir alan adını birden çok app ekleyebilir ama yalnızca biri doğrulayabilir;
`bira.pizza` altındaki adlar eklenemez (servis dağıtır). App başına en fazla 20 alan adı.

### Özellikler ve limitler (`features`, `max_accounts`)

Her app'in açıp kapatılabilen özellikleri var. Gönderim (`/v1/emails`) her zaman açıktır.

| Özellik | Kapsadığı yer |
|---|---|
| `mailboxes` | `/v1/accounts` (mesajlar dahil) ve hesaplara gelen posta (kapalıysa MX `550 Mailbox disabled`) |
| `mail_access` | Hesapların JMAP, IMAP ve SMTP submission girişleri |
| `forwarding` | Hesap yönlendirmesi (`PATCH /v1/accounts/:id { forwarding }`) ve gelen postanın yönlendirilmesi |
| `invites` | `/v1/invites` ve `/v1/signup` |
| `magic_links` | `/v1/magic-links` |
| `templates` | `/v1/templates` ve `/v1/emails` içindeki `template` |
| `webhooks` | `/v1/webhooks` |
| `custom_domains` | `/v1/domains` |

Kapalı bir özelliğe yapılan çağrı `403 { "error": { "code": "feature_disabled", "details": {
"feature": "..." } } }` döner. `PATCH /admin/apps/:id { "features": { "webhooks": false } }` yalnız
verilen anahtarları değiştirir; hiç ayarlanmamış özellik açık sayılır (eski app'ler hepsi açık
başlar). `max_accounts` app'in en fazla kaç hesabı olabileceğidir (`null` = sınırsız); dolunca
`POST /v1/accounts` `403 account_limit_reached` döner. Panelde app sayfasındaki "Özellikler ve
limitler" kutusundan düzenlenir.

### Ana alan adı (`MAIL_BASE_DOMAIN`, `BASE_DOMAIN_APP`)

Her app `<slug>.<MAIL_BASE_DOMAIN>` alır (`MAIL_BASE_DOMAIN=bira.pizza` ile `shop.bira.pizza`).
`BASE_DOMAIN_APP` ile seçilen app (örn. `bira`) ana alan adını doğrudan kullanır (`batu@bira.pizza`).
Yönetici başka bir app'e `PATCH /admin/apps/:id { "base_domain_access": true }` (panelde
"@bira.pizza adreslerine izin ver") ile izin verirse o app de `POST /v1/accounts { local_part,
"domain": "bira.pizza" }` ile `@bira.pizza` hesabı açabilir ve bu adreslerden gönderebilir. Adresler
tektir, aynı ad iki app'te açılamaz. İzin kaldırılırsa o hesaplara mail teslim edilmez.

İzinli bir app `@bira.pizza`'dan yalnız **elindeki** adreslerle gönderebilir: o adreste bir hesabı
olmalı ya da adresi `POST /v1/addresses { local_part }` ile gönderim adresi olarak ayırmış olmalı
(`noreply@bira.pizza` gibi, posta kutusu açmadan). Bir adres tek app'e aittir: başka app onu ayıramaz,
o adresle hesap açamaz ve ondan gönderemez. `GET /v1/addresses/availability?local_part=` adresin boş
olup olmadığını söyler, `GET /v1/addresses` app'in adreslerini listeler, `DELETE /v1/addresses/:id`
bırakır. `BASE_DOMAIN_APP` (ana alan adının sahibi) her adresten gönderebilir.

Ana alan adı ve bütün `<slug>.<MAIL_BASE_DOMAIN>` alan adları ana alan adının DKIM anahtarıyla
(`d=bira.pizza`) imzalanır; DMARC'ın gevşek hizalaması bunu kabul eder. Bu yüzden yeni bir app için
DNS kaydı gerekmez, bir kerelik joker kayıtlar yeter: `*.bira.pizza MX 10 mail.bira.pizza` ve
`*.bira.pizza TXT "v=spf1 mx ~all"` (`GET /admin/apps/:id/dns` içinde `wildcard`). Joker kayıtlar
yalnızca kendi kaydı olmayan adlara uygulanır; `webmail` gibi mevcut adlar slug olarak saklıdır.

`MAIL_BASE_DOMAIN` ya da `BASE_DOMAIN_APP` değişirse servis açılışta app'leri yeni alan adlarına,
eski birincil alan adındaki hesapları da yeni adreslerine taşır; eski ad için takma ad kalmaz. Yeni
adresi başka bir hesap kullanıyorsa o hesap yerinde kalır ve loglanır.

### Davet kodları

App, API anahtarıyla davet kodu üretir (`XXXX-XXXX-XXXX`, karışan harfler yok; küçük harf, boşluk ve
`O`/`I`/`L` yazım hataları tolere edilir). Kodu alan kişi API anahtarı olmadan `POST /v1/signup` ile
kendi adresini ve şifresini seçip bir hesap açar. Kod yalnızca hash olarak saklanır.

- `max_uses` (varsayılan 1) aşılamaz, eşzamanlı kayıtlarda da. Adres doluysa ya da kayıt başka bir
  nedenle olmazsa kullanım geri verilir.
- `local_part` verilirse davet sadece o adresi açar; `expires_at` sonrası ve iptal edilen kodlar `403
  invalid_invite` alır. Askıdaki app'lerin kodları da çalışmaz.
- Aynı istemciden 15 dakikada 10 geçersiz kod denemesinden sonra `429` (istemci IP'si Traefik'in
  eklediği son `X-Forwarded-For` değeri).

### Hazır şablonlar

`POST /v1/emails` (ve `/batch`) `html`/`text` yerine bir şablon alabilir:

```json
{
  "from": "no-reply@shop.bira.pizza",
  "to": "ayse@example.com",
  "template": { "name": "verification_code", "variables": { "code": "482913", "expires_in_minutes": 10 }, "language": "tr" }
}
```

| Şablon | Değişkenler |
|---|---|
| `verify_email` | `link`, `expires_in_minutes?` |
| `verification_code` | `code` (4-10 harf/rakam), `expires_in_minutes?` |
| `password_reset` | `link`, `expires_in_minutes?` |
| `magic_link` | `link`, `expires_in_minutes?` |
| `invite` | `code`, `signup_url?`, `inviter?` |
| `notice` | `title`, `message`, `action_url?`, `action_label?` |

Dil `tr` (varsayılan) veya `en`. Konu şablondan gelir, istekte `subject` verilirse o kullanılır. Başlıkta
app'in adı görünür. Değişkenler HTML'de kaçışlanır, linkler yalnızca http(s) olabilir. Magic link
maili `magic_link` şablonunu kullanır; `POST /v1/invites` içinde
`send: { email, signup_url?, inviter?, language?, from? }` verilirse kod `invite` şablonuyla mail
atılır (gönderilemezse davet kaydedilmez). Bu iki mail sır taşıdığı için Sent klasörüne kopyalanmaz.

### Magic link (uygulamaların kullanıcıları için)

Uygulama kendi kullanıcısına şifresiz giriş linki yollatır; token üretimi, saklama, süre ve tek
kullanım servisin işidir:

1. `POST /v1/magic-links { email, redirect_url }`. Servis 256 bitlik bir token üretir, sadece hash'ini
   saklar ve `redirect_url?token=...` linkini `no-reply@<uygulama alan adı>` adresinden (ya da `from`)
   `magic_link` şablonuyla mailler (`language: "en"` İngilizce); `subject`/`text`/`html` ile kendi
   metnini verebilirsin, linkin yeri `{{link}}`. Mail hiçbir klasöre kopyalanmaz.
2. Kullanıcı linke tıklar, uygulama token'ı alıp `POST /v1/magic-links/verify { token }` çağırır.
   Cevap `email` ve oluştururken verilen `metadata` olur; token tekrar kullanılamaz.

- Varsayılan süre 15 dakika, en fazla 60 (`expires_in_minutes`). Bilinmeyen, kullanılmış, süresi
  dolmuş ve başka app'e ait token'lar aynı `401 invalid_token` cevabını alır.
- `redirect_url` https olmalı (yalnızca localhost için http).
- Aynı adrese 15 dakikada en fazla 5 link (`429`). Mailler normal gönderim limitinden ve suppression
  listesinden geçer; `email_id` ile `GET /v1/emails/:id` teslim durumunu verir.

## Gönderme API'si (Resend yerine)

`POST /v1/emails` gövdesi Resend ile aynı alan adlarını kullanır:

```json
{
  "from": "Shop <hello@shop.bira.pizza>",
  "to": ["ayse@example.com"],
  "cc": [], "bcc": [], "reply_to": "destek@shop.bira.pizza",
  "subject": "Siparişiniz",
  "html": "<p>Merhaba</p>", "text": "Merhaba",
  "headers": { "X-Order": "42" },
  "attachments": [{ "filename": "fatura.pdf", "content": "<base64>", "content_type": "application/pdf" }],
  "tags": [{ "name": "category", "value": "order" }],
  "scheduled_at": "2026-12-16T09:00:00+03:00"
}
```

- `from` app domaininde olmalı. Gönderen bir hesapsa (`/v1/accounts`) mailin kopyası o hesabın Sent
  klasörüne okunmuş olarak konur.
- to + cc + bcc en çok 50 alıcı. `html` veya `text`ten en az biri gerekli. Bcc başlığı maile yazılmaz.
- `scheduled_at` en çok 30 gün sonrası olabilir; geçmiş bir zaman "hemen gönder" demektir. Zamanlanmış
  mail, teslimat başlamadan `PATCH` ile kaydırılabilir veya `/cancel` ile iptal edilebilir.
- `Idempotency-Key` başlığı (1-256 karakter, 24 saat saklanır): aynı anahtar ve aynı gövdeyle tekrar
  gelen istek ilk yanıtı döndürür (`Idempotent-Replayed: true`), ikinci kez göndermez. Aynı anahtar başka
  gövdeyle `422`, ilk istek sürerken `409` alır. Başarısız istek anahtarı serbest bırakır.
- Günlük gönderim limiti alıcı sayısıyla ölçülür (500 alıcılı tek mail 500 sayılır); aşılırsa
  `429 daily_limit_reached`; batch'te limit tüm liste için baştan
  kontrol edilir ve liste ya tamamen kabul edilir ya hiç.
- `last_event`: `queued`, `scheduled`, `delivered`, `deferred`, `bounced`, `suppressed`, `canceled`.

## Webhook'lar

Olaylar: `email.sent`, `email.scheduled`, `email.delivered`, `email.delivery_delayed`,
`email.bounced`, `email.suppressed`, `email.canceled`, `email.complained`, `email.received` (gelen mail bir hesaba
kaydedildiğinde). Gövde `{ "type", "created_at", "data": { ... } }` biçimindedir.

İmza [Standard Webhooks](https://www.standardwebhooks.com) şemasıdır (Resend'in kullandığı Svix ile
aynı): `webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64 HMAC-SHA256>` başlıkları ve
aynı değerlerle `svix-*` başlıkları gönderilir, bu yüzden mevcut Resend/Svix doğrulama kodu değişmeden
çalışır. İmzalanan metin `<id>.<timestamp>.<gövde>`, anahtar `whsec_` sonrası base64 çözülmüş
secret'tır.

2xx dışındaki yanıtlar ve 10 saniyelik zaman aşımı yeniden denenir (5 sn, 30 sn, 2 dk, 10 dk, 30 dk,
1 sa, 2 sa, 4 sa, 8 sa); sonra gönderim `failed` olur. Yönlendirmeler izlenmez.

## SDK

`sdk/` altında TypeScript istemcisi (`@birapizza/mail`): gönderme, batch, durum, hesaplar,
webhook yönetimi ve `verifyWebhook`. Ayrıntılar: [sdk/README.md](sdk/README.md).

## JMAP (masaüstü uygulaması ve webmail)

Servis JMAP sunar (RFC 8620 çekirdek, RFC 8621 mail). İstemci `https://api.mail.bira.pizza/.well-known/jmap`
adresinden session'ı bulur (`/jmap/session`'a yönlendirir). Giriş, hesabın mail adresi ve şifresiyle HTTP
Basic'tir; her kullanıcı yalnızca kendi hesabını görür. Aynı adres için 15 dakikada 10 yanlış şifreden sonra
adres kilitlenir (`429`). Başarılı girişler 5 dakika bellekte tutulur (her istekte scrypt çalışmasın diye);
şifre değişince bu kayıt geçersiz olur.

Şu an desteklenenler: `Core/echo`, `Mailbox/get`, `Mailbox/query`, `Thread/get`, `Email/get` (gövde yapısı,
`textBody`/`htmlBody`/`attachments`, `bodyValues`, `header:*` biçimleri) ve `Email/query` (klasör, tarih,
boyut, keyword, thread keyword, ek, gönderen/alıcı/konu araması; `collapseThreads`, sayfalama). Blob indirme:
`/jmap/download/{accountId}/{blobId}/{name}?accept={type}`. Bir parçanın blobId'si `<mesaj blobId>_<parça no>`
biçimindedir.

**Değişiklik takibi:** `Mailbox/changes`, `Email/changes` ve `Thread/changes` desteklenir. Değişiklikler
veritabanı tetikleyicileriyle `jmap_changes` tablosuna yazılır, yani MX, API, JMAP ve Sent kopyası dahil her
yazma yolu kapsanır. Bir tipin state'i o hesaptaki en yüksek `modseq`'tir. Aynı hesabın yazmaları
transaction kilidiyle sıraya girer, böylece geç commit olan bir değişiklik atlanmaz. Sadece okunmamış ve
toplam sayıları değişen klasörler `updatedProperties` ile bildirilir. `/queryChanges` desteklenmez
(`cannotCalculateChanges`); istemci sorguyu yeniden çalıştırır.

**Yazma:** `Mailbox/set` (oluştur, yeniden adlandır, taşı, sil; `mailboxHasChild`, `mailboxHasEmail`,
`onDestroyRemoveEmails`; Inbox silinemez ve rolünü kaybetmez), `Email/set` (keyword ve klasör yamaları,
silme, taslak oluşturma: adresler, konu, başlıklar, `textBody`/`htmlBody` + `bodyValues`, yüklenmiş blob'dan
ekler), `Email/import` ve blob yükleme (`POST /jmap/upload/{accountId}`). Bir hesap yalnızca kendi
mesajlarının ve kendi yüklediği blob'ları kullanabilir. Aynı istekte `#creationId` referansları çalışır.

**Gönderme (`urn:ietf:params:jmap:submission`):** her hesabın tek bir `Identity`'si vardır (adresi sabit, adı
hesabın görünen adı). `EmailSubmission/set` bir Email'i giden kuyruğa koyar: From tam olarak hesabın adresi
olmalı (`forbiddenFrom`), zarf göndericisi değiştirilemez (`forbiddenMailFrom`), en fazla 50 alıcı, Bcc
başlığı gönderilmeden önce silinir, app'in günlük limiti `forbiddenToSend` döndürür. `onSuccessUpdateEmail`
ve `onSuccessDestroyEmail` (taslağı Sent'e taşımak için) aynı yanıtta örtük bir `Email/set` olarak çalışır.
`deliveryStatus` giden kuyruktaki alıcı durumlarından gelir; teslim olunca `EmailSubmission/changes` bunu
bildirir. Gönderim geri alınamaz (`undoStatus` hep `final`), zamanlanmış gönderim yoktur.

**Anlık bildirim:** `GET /jmap/eventsource?types=*&closeafter=no&ping=30` bağlantı açılınca mevcut state'leri,
sonra her değişikliği `event: state` (StateChange) olarak gönderir. Değişiklik günlüğü Postgres `NOTIFY` ile
haber verir; servis ilk push istemcisi gelince tek bir `LISTEN` bağlantısı açar. `ping` en az 10, en çok 300
saniyedir; hesap başına en fazla 10 açık bağlantı.

Henüz yok: gövde içinde tam metin arama (`body` filtresi şimdilik yalnızca önizlemede arar).

## Gelen mail (SMTP)

Servis `SMTP_INBOUND_PORT` (varsayılan 2525, üretimde host'un 25'i buraya yönlendirilir) üzerinde MX olarak
mail kabul eder. Yalnızca aktif app'lerin var olan hesaplarına gelen mail alınır, alt adresler
(`ali+haber@...`) `ali@...` hesabına gider. Bilinmeyen kullanıcı `550 5.1.1`, başka domain
`550 5.7.1` (relay yok), askıdaki app `550 5.2.1`, büyük mail `552` alır. Mail, `Return-Path`,
`Delivered-To` ve `Received` başlıkları eklenerek alıcının Inbox'ına yazılır. Bu dinleyicide AUTH
yoktur; `SMTP_TLS_KEY_FILE`/`SMTP_TLS_CERT_FILE` verilirse STARTTLS açılır. Aynı anahtar/sertifika çifti submission ve IMAP için de kullanılır; servis dosyaları saatte bir kontrol eder ve yenilenen sertifikayı yeniden başlatmadan yükler (bozuk dosyada eskisiyle devam eder).

**Yönetici adresleri (`OPERATOR_MAILBOX`):** `postmaster`, `abuse`, `hostmaster` ve `mailer-daemon`
(RFC 2142) her domain için saklıdır, bu adlarla hesap açılamaz. `OPERATOR_MAILBOX` bir yerel hesaba
ayarlanırsa (örn. `batu@bira.pizza`) servisin sunduğu bütün domainlerdeki bu adreslere gelen mail o hesaba
teslim edilir. Ayarlı değilse ya da hesap yoksa bu adresler bilinmeyen kullanıcı gibi `550 5.1.1` alır.

**Doğrulama (`SMTP_INBOUND_AUTH`, varsayılan açık):** her mail için SPF, DKIM, ARC ve DMARC kontrol
edilir (mailauth) ve sonuç `Authentication-Results` ile `Received-SPF` başlıkları olarak eklenir. Gönderenin
sahte olarak eklediği, bizim host adımızı taşıyan `Authentication-Results` başlıkları silinir. DMARC `fail`
olduğunda domainin politikası uygulanır: `p=reject` mail `550 5.7.1` ile reddedilir (geçerli bir ARC zinciri
varsa, yani bir forwarder ya da liste hizalamayı bozduysa Junk'a düşer), `p=quarantine` Junk klasörüne,
`p=none` Inbox'a gider. DNS geçici hatası (`temperror`) maili hiçbir zaman reddetmez; SPF ya da DKIM
hatası tek başına teslimatı değiştirmez, karar spam filtresine kalır.

**Bağlantı sınırı:** bir IPv4 adresi ya da IPv6 /64 en fazla `SMTP_INBOUND_MAX_CONN_PER_IP` (10) açık
bağlantı ve dakikada `SMTP_INBOUND_CONN_PER_MINUTE` (60) yeni bağlantı açabilir; fazlası
`421 4.7.0` alır ve sonra tekrar dener. Docker'da çalışırken kaynak IP'nin korunması gerekir (userland
proxy değil, iptables DNAT ya da host network), yoksa tüm mail aynı IP'den geliyor görünür.

**Spam filtresi (Rspamd, `RSPAMD_URL`):** doğrulamadan geçen her mail, zarf bilgileriyle (IP, HELO,
MAIL FROM, RCPT) Rspamd'nin `/checkv2` uç noktasına gönderilir. Rspamd'nin önerdiği eylem uygulanır:
`no action` Inbox, `add header`/`rewrite subject` Junk, `greylist`/`soft reject` `451 4.7.1` (gönderen
tekrar dener), `reject` `550 5.7.1`. Sonuç `X-Spam`, `X-Spam-Score`, `X-Rspamd-Action` ve
`X-Rspamd-Symbols` başlıklarıyla yazılır; gönderenin koyduğu aynı adlı başlıklar silinir. Rspamd
cevap vermezse ya da hata verirse (`RSPAMD_TIMEOUT_MS`, 15 sn) mail taranmadan kabul edilir.
Üretimde Rspamd ve Redis aynı compose yığınında yan konteyner olarak çalışır, dışarıya port açmaz;
greylisting kapalıdır. Rspamd DNS sorgularını kendi yanındaki özyinelemeli resolver'a (unbound)
sorar, çünkü DNS kara listeleri (Spamhaus, DNSWL, URIBL) büyük paylaşımlı resolver'lardan gelen
sorguları reddeder. Compose `.env`'inde `SPAMHAUS_DQS_KEY` varsa Spamhaus kuralları DQS üzerinden
çalışır (ücretsiz anahtar, ZRD ve AuthBL dahil).

### Yönlendirme

Bir hesaba dış adresler tanımlanınca gelen her mailin bir kopyası o adreslere gider:

```http
PATCH /v1/accounts/:id
{ "forwarding": { "to": ["ali@gmail.com"], "keep_copy": true } }
```

`keep_copy: false` ise mail hesapta tutulmaz (yönlendirme kuyruğa alınamazsa, örneğin günlük limit
dolduysa, mail yine hesaba konur). `"forwarding": null` kapatır. Hesap başına en fazla
`FORWARD_MAX_TARGETS` (5) adres.

- Mail değiştirilmeden, yalnızca bizim iz başlıklarımızla gider; göndericinin DKIM imzası bozulmaz,
  üstüne uygulama alan adının DKIM imzası eklenir. Gönderim normal giden kuyruktan geçer: günlük
  limit, ısınma temposu ve suppression listesi geçerlidir.
- Zarf göndericisi SRS ile yeniden yazılır (`SRS0=hash=tt=domain=local@<uygulama alan adı>`), böylece
  sonraki sunucuda SPF geçer. Anahtar `SRS_SECRET` (yoksa `ADMIN_TOKEN`'dan türetilir), adresler 21
  gün geçerlidir. Geçerli SRS adresine gelen geri dönüşler kabul edilip atılır, sahte olanlar `550`.
- Junk'a düşen mail, boş göndericili mail (bounce) ve bu hesaptan zaten geçmiş mail (`Delivered-To`
  döngüsü) ya da 25'ten fazla `Received` başlığı olan mail yönlendirilmez.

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
  `email_events` tablosuna yazılır ve webhook'lara iletilir.
- **DNS:** `GET /admin/apps/:id/dns` app domaininin MX, SPF, DKIM ve DMARC kayıtlarını verir; DKIM
  anahtarı ilk çağrıda üretilir.

Birden çok süreç güvenle çalışabilir: alıcılar `FOR UPDATE SKIP LOCKED` ve süreli kilitle alınır.

### Mail istemcileri için gönderim (SMTP submission)

Thunderbird, Apple Mail gibi istemciler hesabın adresi ve şifresiyle giriş yapıp mail gönderir:
`SUBMISSION_PORT` (587, STARTTLS) ve `SUBMISSIONS_PORT` (465, doğrudan TLS). İkisi de varsayılan
olarak kapalıdır ve `SMTP_TLS_KEY_FILE`/`SMTP_TLS_CERT_FILE` ister; şifreler yalnızca TLS üzerinden
kabul edilir. Hesap yalnızca kendi adresiyle gönderebilir (MAIL FROM ve From başlığı). Eksik `Date` ve
`Message-ID` eklenir, `Bcc` başlığı silinir, Received başlığında istemcinin IP'si yazmaz. Mail, gönderme
API'si ile aynı kuyruğa girer: DKIM, limitler, spam taraması ve engel listesi aynen geçerlidir.
Sent kopyasını istemci kendisi IMAP ile kaydeder. 10 hatalı şifreden sonra adres 15 dakika kilitlenir.

### Şikâyetler (FBL)

Microsoft JMRP, Yahoo CFL gibi döngülerin gönderdiği ARF raporları (RFC 5965) iki yoldan işlenir:
bizim MX'imize gelen herhangi bir mail ARF ise otomatik, ya da `POST /admin/feedback` ile elle.
Rapor, orijinal `Message-ID` ile bizim gönderdiğimiz maile eşlenir; şikâyet eden alıcı app'in
suppression listesine (`complaint`) girer ve `email.complained` webhook'u kuyruğa alınır. Alıcıyı
gizleyen raporlarda (Yahoo) mail tek alıcılıysa o alıcı kullanılır, değilse yalnızca olay kaydedilir.

### IP ısınması ve sağlayıcı temposu

Değerler Batu'nun onayladığı ısınma planından (15 Aralık 2026) gelir ve env ile değişir:

| Ayar | Varsayılan | Etki |
|---|---|---|
| `WARMUP_START` | boş | Isınmanın 1. günü (`YYYY-MM-DD`). Boşsa günlük ve saatlik tavan yok |
| `WARMUP_SCHEDULE` | `1:50,2:100,...,35:25000` | Günlük tavan basamakları (tüm teslim denemeleri, 24 saatlik kayan pencere) |
| `OUTBOUND_PROVIDER_HOURLY_FRACTION` | `0.1` | Gmail, Microsoft ve Yahoo'ya saatte en çok günlük tavanın bu kadarı |
| `OUTBOUND_PROVIDER_CONNECTIONS` | `2` | Sağlayıcı başına eş zamanlı SMTP oturumu |
| `OUTBOUND_IPV4_ONLY` | `true` | Yalnızca IPv4 ile bağlan (itibar tek adreste birikir) |

Tavan dolunca mail düşürülmez, kuyrukta bekler; bu bekleme deneme sayılmaz (deneme sayısı ve olay kaydı artmaz).
Bir sağlayıcı `421` veya `4.7.x` (Gmail 4.7.28, Microsoft S3150) dönerse o sağlayıcıya
gönderim 15 dakika durur, tekrarında süre iki katına çıkar (en çok 4 saat); başarılı bir teslim
duraklamayı sıfırlar. Gmail, Microsoft ve Yahoo dışındaki alıcılarda duraklama yalnızca o alıcı
alan adına uygulanır.

### Giden spam koruması

Tek gönderim IP'sinin karalisteye girmemesi için (Batu'nun kararları, 15 Aralık 2026):

- **Engel cevapları:** alıcı sunucu itibar nedeniyle reddederse (`5.7.x` + "blocked/listed/spam",
  Spamhaus, Microsoft S3140, 5.7.511 ...) o sağlayıcıya/alan adına gönderim en uzun süre (4 saat)
  durur, ntfy uyarısı gider. Adres suppression'a alınmaz (suç alıcıda değil).
- **Soft bounce:** bir adrese 30 günde 3 kez kalıcı olmayan sebeple teslim edilemezse
  (süre doldu, kutu dolu ...) adres `soft_bounce` olarak suppression'a girer.
- **Otomatik durdurma:** 5 dakikada bir her app'in son 24 saati incelenir. En az
  `GUARD_MIN_SAMPLE` (20) denemede bounce oranı `GUARD_MAX_BOUNCE_RATE` (%5) veya şikâyet oranı
  `GUARD_MAX_COMPLAINT_RATE` (%0.1) aşılırsa app'in gönderimi durur: kuyruktaki mail bekler, yeni
  mail `403 sending_paused` alır, acil ntfy uyarısı gider. Karaliste kaynaklı bounce'lar sayılmaz.
  Yalnızca admin açar: `POST /admin/apps/:id/resume` (elle durdurmak: `POST /admin/apps/:id/pause`
  `{ "reason": "..." }`). Açıldıktan sonra eski olaylar tekrar sayılmaz.
- **Ani hacim artışı:** bir app/hesap son 1 saatte normal saatlik hacminin `GUARD_SPIKE_FACTOR`
  (10) katını ve en az `GUARD_SPIKE_MIN` (100) alıcıyı aşarsa yalnızca uyarı gider, gönderim durmaz.
- **Giden içerik taraması:** `RSPAMD_URL` varsa her giden mail kuyruğa girmeden Rspamd'den geçer
  (kimlikli gönderici olarak). Puanı `OUTBOUND_SPAM_REJECT_SCORE` (10) veya üstü ise ya da Rspamd
  `reject` derse mail gönderilmez, API `422 rejected_as_spam` döner. Rspamd erişilemezse mail
  taranmadan gider. Kapatmak için `OUTBOUND_SPAM_SCAN=false`.
- **Karaliste izleme:** `OUTBOUND_IPS` doluysa saatte bir (`BLOCKLIST_CHECK_MINUTES`) Barracuda,
  SpamCop, PSBL, Mailspike, UCEPROTECT-1 ve `SPAMHAUS_DQS_KEY` varsa Spamhaus ZEN (IP) + DBL
  (`BLOCKLIST_DOMAINS`, varsayılan `MAIL_BASE_DOMAIN`) sorgulanır. Listede çıkarsa acil uyarı gider.
  Spamhaus, Hetzner DNS'inden gelen anahtarsız sorguları reddettiği için DQS anahtarı gerekir.
- **Günlük limit** alıcı sayısıyla ölçülür.
- **Uyarılar:** `NTFY_URL` + `NTFY_TOPIC` (+ korumalı topic için `NTFY_TOKEN`) ile ntfy'a gider;
  her zaman `alert` mesajıyla loglanır. Aynı uyarı en fazla saatte bir (bazıları 6 saatte bir) tekrarlanır.

### Abonelikten çıkma (List-Unsubscribe)

`POST /v1/emails` gövdesinde `"unsubscribe": true` (SDK: `unsubscribe: true`) bülten tarzı maile
RFC 8058 tek tıkla çıkma başlıklarını ekler (DKIM imzası bunları kapsar). Tek alıcı gerekir. Bağlantı
`<PUBLIC_API_URL>/unsubscribe/<token>` (varsayılan `https://api.<MAIL_BASE_DOMAIN>`); mail
istemcisinin POST'u veya sayfadaki onay butonu alıcıyı app'in suppression listesine (`unsubscribe`)
ekler. Token imzalıdır, tablo tutulmaz.

Servis kendi mail motorudur: Stalwart'a bağlanmaz. Hesaplar, şifreler ve mailler bu servisin
veritabanında ve blob deposunda tutulur.

## IMAP (mail istemcileri)

Thunderbird, Apple Mail, iOS Mail gibi istemciler hesabın adresi ve şifresiyle bağlanır: `IMAP_PORT`
(143, STARTTLS) ve `IMAPS_PORT` (993, doğrudan TLS). İkisi de varsayılan olarak kapalıdır ve
`SMTP_TLS_*` ister; şifre TLS olmadan kabul edilmez. Gönderim için SMTP submission (587/465) kullanılır.

Desteklenenler: IMAP4rev1, LITERAL+, SASL-IR, AUTH=PLAIN, IDLE (anlık bildirim, JMAP push ile aynı
kaynak), UIDPLUS, MOVE, NAMESPACE, ID, UNSELECT, CHILDREN, SPECIAL-USE. Klasör ayırıcı `/`.

- Klasörler JMAP mailbox'larıyla aynıdır; özel klasörler (Sent, Drafts, Junk, Trash, Archive)
  SPECIAL-USE ile işaretlenir ve silinemez.
- UID'leri veritabanı trigger'ı verir, böylece MX'ten, API'den ya da JMAP'ten gelen her mesaj numara alır.
- Bayraklar JMAP keyword'leridir (`\Seen` = `$seen` vb.). Bir mesaj birden çok klasörde olabilir ve
  bayrakları ortaktır. COPY, mesajı hedef klasöre de ekler; hedefte zaten varsa yeni bir kopya oluşturur.
- EXPUNGE, mesajı yalnızca o klasörden çıkarır; hiçbir klasörde kalmayan mesaj silinir.
- SEARCH: bayraklar, tarih, boyut, adres, konu, başlık, gövde/metin, UID, NOT/OR.

## MCP sunucusu (`/mcp`)

`https://api.mail.bira.pizza/mcp` yapay zekâ istemcileri için uzak bir MCP sunucusudur (Streamable
HTTP, oturumsuz, resmi TypeScript SDK v2). Bearer anahtar kimliği ve araçları belirler:

| Anahtar | Kapsam | Araçlar (örnek) |
| --- | --- | --- |
| `ADMIN_TOKEN` | admin | `setup_app`, `list_apps`, `update_app`, anahtar/alan adı/adres/webhook, `search_logs`, `overview`, `outbound_queue`, `pause_sending`, `create_pass`, `update_pass` |
| `bmg_...` (konsolun MCP sayfasında misafirin ürettiği) | misafir | yöneticinin uygulama araçları, yalnız kendi uygulamaları ve davet tavanlarıyla, `my_pass` |
| `bm_...` (uygulama API anahtarı) | uygulama | `send_email`, `get_email`, `list_templates`, hesaplar, mesajlar, alan adları, webhook'lar, magic link, davet kodu, adresler |

Her araç servisin kendi HTTP API'sini o kimlikle çağırır; MCP yeni bir yetki getirmez. Silme ve iptal
araçları `destructiveHint` ile işaretlidir. Kaynak `biramail://guide` kısa geliştirici rehberi,
`add_email_to_project` yönlendirmesi bir projeye mail eklemeyi adım adım anlatır.

```bash
claude mcp add --transport http biramail https://api.mail.bira.pizza/mcp --header "Authorization: Bearer <anahtar>"
```

### OAuth (claude.ai, Claude Desktop ve mobil)

Anahtarsız bağlanmak için servis kendi OAuth 2.1 yetkilendirme sunucusudur. claude.ai'de Ayarlar >
Bağlayıcılar > Özel bağlayıcı ekle, adres `https://api.mail.bira.pizza/mcp`. Claude Code'da
`claude mcp add --transport http biramail https://api.mail.bira.pizza/mcp` ve `/mcp` içinden
Authenticate.

- Keşif: `/mcp` anahtarsız istekte `401` + `WWW-Authenticate: Bearer resource_metadata=...`;
  `/.well-known/oauth-protected-resource[/mcp]` (RFC 9728) ve
  `/.well-known/oauth-authorization-server` (RFC 8414).
- İstemci kaydı: DCR (`POST /oauth/register`, yalnız public client, saatte IP başına 30) ya da
  Client ID Metadata Document (https `client_id`, belge çekilir ve 24 saat önbelleğe alınır).
  Loopback dönüş adresleri (`localhost`, `127.0.0.1`) port fark etmeksizin eşleşir.
- `GET /oauth/authorize` aynı siteden bir yönlendirmeyle `/console/oauth` izin sayfasına geçer
  (konsol çerezleri `SameSite=Strict`). Giriş yoksa konsol girişi açılır ve geri döner. Kullanıcı
  erişimi seçer: her şey (yönetici ya da misafirin kendi uygulamaları) veya tek uygulama.
- `POST /oauth/token`: `authorization_code` (S256 PKCE zorunlu, kod 5 dk ve tek kullanımlık; ikinci
  kullanım bağlantıyı iptal eder) ve `refresh_token` (her yenilemede ikisi de döner, eskisi
  geçersizleşir). Erişim anahtarı `bmo_...` 1 saat, yenileme 30 gün. `POST /oauth/revoke` (RFC 7009).
- Bağlantılar konsolun MCP sayfasında listelenir ve kesilebilir (`/admin/oauth/grants`,
  `/console/api/oauth/grants`). Misafirin daveti askıya alınınca anahtarları da çalışmaz.

## Geliştirici davetleri (pass) ve misafirler

Admin, panelin "Geliştirici davetleri" ekranından (`/admin/passes`) davet üretir: en fazla uygulama
sayısı, izin verilen özellikler, uygulama başına günlük limit ve hesap tavanı, `@<ana alan adı>`
adres izni, son geçerlilik tarihi ve not. Kod (`BIRA-XXXX-XXXX-XXXX-XXXX`) yalnız oluştururken bir
kez gösterilir, veritabanında özeti tutulur.

Misafir `/console/login`'de kodu ve e-postasını girer; kod o e-postaya bağlanır ve bir daha kodla
girilemez. Sonraki girişlerde e-postasına giriş bağlantısı gider (`BASE_DOMAIN_APP` uygulamasının magic
link'i, 15 dakika geçerli, tek kullanımlık). Bu bağlantılar için giden posta açık olmalı.

Misafir panelde yalnız kendi uygulamalarını görür (`/console/api/*`): kurulum sihirbazı, API
anahtarları, hesaplar, alan adları, webhook'lar, adresler ve kendi uygulamalarının logları. Her değer
davetin tavanı içinde seçilir, aşan istek `422 over_limit` döner; uygulama sayısı dolunca
`403 app_limit_reached`.

Davet düzenlenince tavanın üstündeki uygulama değerleri tavana çekilir. Davet askıya alınır, iptal
edilir ya da süresi dolarsa (10 dakikada bir kontrol) uygulamaları askıya alınır (anahtarlar 403,
gönderim durur, veri kalır) ve misafir oturumu biter. Davet yeniden açılınca yalnız davet yüzünden
askıya alınan uygulamalar açılır.

## Mail özellikleri (Aralık 2026)

### İstemci kurulumu ve MTA-STS

Mail istemcileri sunucu ayarlarını kendileri bulur: Thunderbird `GET /mail/config-v1.1.xml` (ve
`/.well-known/autoconfig/...`), Outlook `POST /autodiscover/autodiscover.xml`, Apple cihazlar
`GET /mobileconfig?email=ali@bira.pizza` profili. Alan adının MTA-STS politikası
`https://mta-sts.<alan>/.well-known/mta-sts.txt` adresinden sunulur (`MTA_STS_MODE`
`none|testing|enforce`, varsayılan `testing`); TLS raporları `tls-reports@<ana alan>` ve
`POST /tlsrpt` ile alınıp loglanır. Alan adı DNS listesine isteğe bağlı SRV ve
`_smtp._tls` kayıtları eklendi. Giden tarafta işçi karşı alan adının MTA-STS politikasına uyar
(`OUTBOUND_MTA_STS`, `enforce` politikada yalnız eşleşen MX ve zorunlu TLS).

### POP3

`POP3_PORT` / `POP3S_PORT` (STLS, USER/PASS, AUTH PLAIN, UIDL, TOP, DELE). POP3 yalnız Gelen
kutusunu görür; QUIT ile silinenler kutudan kaldırılır.

### IMAP eklentileri

CONDSTORE/QRESYNC (MODSEQ, CHANGEDSINCE, VANISHED), ESEARCH, SEARCHRES, SORT, SORT=DISPLAY,
LIST-EXTENDED, LIST-STATUS, STATUS=SIZE, CREATE-SPECIAL-USE, QUOTA (aşağıda).

### Plus addressing ve catch-all

`ali+fatura@` adresi `ali@` hesabına gelir, `$plus:fatura` etiketi alır ve üst düzeyde `fatura`
adlı bir klasör varsa oraya düşer; hesap bu adresle gönderebilir. Hesap başına açık
(`PATCH /v1/accounts/:id {"plus_addressing": false}` ile kapanır).

Catch-all `catch_all` özellik bayrağının arkasındadır (varsayılan kapalı): `PUT /v1/catch-all
{"domain", "account_id"}`, `GET /v1/catch-all`, `DELETE /v1/catch-all/:domain`. Bilinmeyen
adreslere gelen mail o hesaba `$catchall` etiketiyle düşer, daha düşük spam puanında Junk'a gider.
`bira.pizza` kökünde yalnız `bira` uygulaması catch-all kurabilir.

### Teslim TTL'i

`POST /v1/emails` `ttl` (saniye ya da `30s`, `15m`, `2h`, `1d`; 30 saniye ile 5 gün arası).
Süresinde teslim edilemeyen alıcılar kuyruktan düşer, durum `expired`, webhook `email.expired`;
mesaja `Expires:` başlığı eklenir. Şablon varsayılanları: doğrulama kodu 10 dk, şifre sıfırlama
30 dk, magic link 15 dk (ya da `expires_in_minutes`). Gelen kutulardan hiçbir şey silinmez.

### Kotalar

Hesap kotası: hesabın kendi değeri, yoksa uygulama varsayılanı (`default_quota_bytes`), yoksa
1 GB; isteğe bağlı uygulama toplamı (`max_storage_bytes`). Kotaları yalnız admin değiştirir:
`PATCH /admin/apps/:id` ve `PUT /admin/apps/:id/accounts/:accountId/quota {"quota_bytes"}`
(panelde de var). `GET /v1/accounts/:id` kullanımı `quota` altında döner. Dolu kutuya gelen mail
`452 4.2.2` ile geçici reddedilir (gönderen yeniden dener); IMAP APPEND `OVERQUOTA`, JMAP
`overQuota`, REST içe aktarma `507`. %90'da kutuya bir uyarı maili ve `account.quota_warning`
webhook'u gider (%80'in altına inince yeniden kurulur). IMAP `QUOTA`/`GETQUOTAROOT` ve JMAP
`urn:ietf:params:jmap:quota` (`Quota/get`, `changes`, `query`) desteklenir.

### Zamanlanmış gönderim ve geri alma

REST API'de `scheduled_at` + yeniden zamanlama/iptal zaten vardı. Mail istemcileri için:

- JMAP: `maxDelayedSend` 30 gün; `EmailSubmission` zarfında `mailFrom.parameters`
  `HOLDFOR`/`HOLDUNTIL` gönderimi bekletir (`undoStatus: pending`). `undoStatus: canceled` ile
  güncelleme gönderimi iptal eder; teslimat başladıysa `cannotUnsend`.
- Gönderimi geri alma süresi: `PATCH /v1/accounts/:id {"send_delay_seconds": 0-300}`. Açıkken her
  JMAP gönderimi bu kadar bekler ve bu sürede geri alınabilir.
- SMTP submission `FUTURERELEASE` (RFC 4865) ilan eder: `MAIL FROM:<…> HOLDFOR=3600` ya da
  `HOLDUNTIL=2026-12-24T09:00:00Z`.

### Otomatik yanıt ve kurallar

İzin yanıtı: `GET/PUT /v1/accounts/:id/vacation` (`enabled`, `from_date`, `to_date`, `subject`,
`text_body`, `html_body`) ve JMAP `VacationResponse`. RFC 3834 korumaları: liste, bülten, robot,
otomatik yanıt, Junk ve kişiye yazılmamış (Bcc) maillere yanıt yok; aynı gönderene 7 günde bir.

Filtre kuralları: `GET/PUT /v1/accounts/:id/rules` (PUT tüm sıralı listeyi yazar). Kural:
`conditions` (`from`, `to`, `cc`, `subject`, `list_id`, `header`, `size`; `contains`,
`not_contains`, `equals`, `not_equals`, `starts_with`, `ends_with`, `exists`, `gt`, `lt`),
`match: all|any`, `actions` (`move`, `mark_read`, `flag`, `add_keyword`, `junk`, `discard`,
`forward`), `stop`. Kurallar Junk olmayan gelen maillere uygulanır; `forward` için `forwarding`
özelliği gerekir.

```json
[{ "name": "faturalar",
   "conditions": [{ "field": "from", "op": "ends_with", "value": "@banka.com.tr" }],
   "actions": [{ "type": "move", "mailbox": "Faturalar" }, { "type": "mark_read" }] }]
```

### Açılma ve tıklama takibi

Varsayılan kapalı. Gönderim başına `tracking: {"opens": true, "clicks": true}` ya da uygulama
varsayılanı (`PATCH /admin/apps/:id {"tracking": {...}}`). Yalnız HTML gövdede: linkler
`/t/c/<imzalı token>` üzerinden yönlenir, `/t/o/<token>` piksel eklenir (`mailto:`,
`data-no-track` ve abonelikten çıkma linkleri değişmez). Olaylar `opened`/`clicked`, webhook'lar
`email.opened`/`email.clicked` (`machine: true` tarayıcı/güvenlik tarayıcısı şüphesi). Kod ya da
giriş linki taşıyan mailler (doğrulama, şifre sıfırlama, magic link, davet) hiçbir zaman izlenmez.

## Admin paneli ve loglar

Panel: `https://api.mail.bira.pizza/console` (eski `/admin/ui` buraya yönlenir). Admin ve misafirler
aynı paneli kullanır, ekranlar role göre değişir. Admin girişi `ADMIN_TOKEN` ile yapılır. Tarayıcıya 12 saatlik,
HttpOnly ve SameSite=Strict bir oturum çerezi verilir; token'ın kendisi çerezde tutulmaz. Token
değişince tüm oturumlar düşer. Aynı IP'den 15 dakikada 10 hatalı denemeden sonra giriş kilitlenir.

Sayfalar: genel bakış, uygulamalar (askıya alma, gönderimi duraklatma, günlük limit, API anahtarları,
DNS kayıtları), hesaplar, giden kuyruk (her alıcının durumu ve karşı sunucunun son yanıtı), engel
listesi (kaldırılabilir) ve loglar.

Loglar: servisin info ve üstü tüm olayları (`request`, `smtp …`, `outbound …`, `webhook …`) stdout'a
ek olarak `log_events` tablosuna yazılır. Yazma toplu yapılır ve isteği hiç bekletmez; veritabanı
hatasında olaylar düşer ve bu durum stdout'a yazılır. Sağlık kontrolleri ve admin okumaları
loglanmaz, admin yazmaları (POST/PATCH/DELETE) iz için loglanır. `LOG_RETENTION_DAYS` (varsayılan
30) günden eski kayıtlar saatlik silinir; `LOG_STORE=false` tabloya yazmayı kapatır.

| Uç | Açıklama |
| --- | --- |
| `GET /admin/logs` | Filtreler: `level` (en düşük), `category` (`http,smtp_in,outbound,webhook,jmap,system`), `app_id`, `account_id`, `q` (mesaj veya alanlarda metin), `since`, `until`. Sayfalama `before=<next_before>`, canlı takip `after=<son id>`. |
| `GET /admin/logs/stats?hours=24` | Seviye ve kategoriye göre sayılar |
| `GET /admin/overview` | Panelin özet sayıları |
| `GET /admin/accounts` | Tüm uygulamaların hesapları (`app_id`, `q`) |
| `GET /admin/outbound` | Giden alıcılar (`app_id`, `status`, `q`, `before`) |
| `GET /admin/suppressions`, `DELETE /admin/suppressions/:appId/:address` | Engel listesi |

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

## Lisans

Servis [GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0-only) ile lisanslıdır.
SDK (`sdk/`) ise [MIT](sdk/LICENSE) lisanslıdır; SDK'yı kullanan uygulamalar kendi lisanslarını özgürce seçebilir.

AGPL'in 13. maddesi gereği, servisi değiştirip ağ üzerinden başkalarına sunuyorsanız
kullanıcılarına değiştirilmiş sürümün kaynak koduna erişim imkânı vermeniz gerekir.
Bu servisin kaynak kodu: <https://github.com/batuyilmazer/birapizza-mail>
