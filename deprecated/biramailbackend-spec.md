# biramail — Backend Spec

## Kararlaştırılan Stack

| Katman | Teknoloji | Neden |
|---|---|---|
| Mail sunucu | Stalwart (Docker) | Programmatic mailbox API, SMTP+IMAP dahil, düşük kaynak |
| API | Hono (Node.js) | Edge-native, TypeScript-first, hafif |
| Veritabanı | PostgreSQL | Relational events, JOIN desteği, tek servis yeterli |
| Hosting | DigitalOcean VM ($12/ay) | Port 25 açık |
| DNS | Cloudflare | MX kaydı VM'e yönlendirilir |
| Auth | Magic link (JWT) | Şifresiz, çok cihaz desteği |
| Transactional mail | Resend | Magic link gönderimi — faz 1'de Stalwart outbound yok |

---

## Faz 1 Kapsamı

Faz 1 temel mail uygulamasıdır. İki hesap tipi desteklenir:

### Tip 1 — Guest hesap
Kullanıcı kendi IMAP/SMTP bilgilerini getirir. Electron'u Apple Mail gibi kullanır.
- Backend ile ilişkisi yoktur — auth, kayıt, API isteği olmaz
- IMAP/SMTP credentials lokal keychain'de saklanır
- Birden fazla guest hesap eklenebilir
- Forwarding, tracking, invite gibi özellikler kullanılamaz

### Tip 2 — bira.pizza hesabı
Invite code ile kayıt olunur, `@bira.pizza` adresi alınır.
- Backend ile tam entegrasyon — auth, mailbox, forwarding
- Credentials Stalwart üzerinden yönetilir, lokal keychain'e yazılmaz
- Birden fazla bira.pizza hesabı eklenemez (kullanıcı başına 1 adres)
- Tüm özellikler kullanılabilir

### Ortak davranış
- Electron'da aynı anda birden fazla hesap aktif olabilir (hem guest hem bira.pizza)
- Her hesap ayrı inbox olarak görünür
- Hesap tipi Electron'da `account.type: 'guest' | 'biramail'` ile ayrılır

Faz 1'de **olmayan** şeyler:
- Spam filtresi → Faz 2
- Alias yönetimi → Faz 3
- Tracking pixel → Faz 3

**Kural:** `alias` (kullanıcı adı) immutable'dır — kayıt sonrası değiştirilemez. `forward_to` tercihi ise mutable'dır — kullanıcı istediği zaman güncelleyebilir.

---

## Mail Akışı (Faz 1)

### Gelen mail
```
Gönderici
  → SMTP
    → Cloudflare DNS (MX kaydı mail.bira.pizza → VM :25)
      → Stalwart (mailbox'a yazılır)
        → Forward (Stalwart sieve kuralı → forward_to adresi)   [opsiyonel]
        → IMAP :993 (Electron app okur)
```

### Giden mail
```
Electron app
  → SMTP :587 (Stalwart)
    → Stalwart outbound relay (SendGrid / Brevo)
      → Alıcı
```

**Önemli:** Cloudflare Email Routing kullanılmıyor. MX kaydı doğrudan VM'i gösteriyor.

---

## Kullanıcı Kaydı Akışı

Sadece **bira.pizza hesapları** için geçerlidir. Guest hesapların kayıt akışı yoktur — Electron'da IMAP/SMTP bilgileri girilir, lokal keychain'e kaydedilir.

Kayıt invite code ile kısıtlıdır. Code olmadan `@bira.pizza` adresi alınamaz.

1. Kullanıcı kayıt formunu doldurur: `username` + `invite_code` + `forward_to` (opsiyonel)
2. Hono API `POST /auth/register` endpoint'i — adımlar sırayla işlenir, her başarısızlık kaydedilir:

   | Adım | İşlem | Başarısızlıkta |
   |---|---|---|
   | 1 | Invite code doğrulanır (geçerli + kullanılmamış) | 400 dön, user oluşturulmaz |
   | 2 | `users` kaydı açılır — `status = 'pending'` | 500 dön |
   | 3 | Stalwart mailbox oluşturulur | `status = 'failed'`, `last_provision_error = 'mailbox_create: <hata>'` |
   | 4 | `forward_to` girilmişse `forward_to_pending` yazılır, doğrulama maili gönderilir | `status = 'failed'`, `last_provision_error = 'forward_verify_send: <hata>'` |
   | 5 | Invite code `used_by` + `used_at` ile işaretlenir | `status = 'failed'`, `last_provision_error = 'invite_mark: <hata>'` |
   | 6 | `status = 'active'` yazılır | — |

3. Kullanıcı doğrulama linkine tıklar → `forward_to` aktif hale gelir, sieve kuralı yazılır
4. Kayıt sonrası kullanıcı magic link ile giriş yapar

**`status` kuralları:**
- `pending` veya `failed` kullanıcılar magic link isteyemez — 403 döner
- `failed` kullanıcı için admin yeniden provision tetikleyebilir (`POST /admin/reprovision/:userId`)
- Adım 1 başarısız olursa `users` kaydı hiç açılmaz — kısmi kayıt oluşmaz
- Adım 5 (invite code işaretleme) başarısız olursa kullanıcı `active` yapılmaz; invite code tekrar kullanılabilir durumda kalır — çift kayıt riski yoktur

**Kısıtlar:**
- Kullanıcı başına 1 adres
- `username` (alias) immutable — kayıt sonrası değiştirilemez
- `forward_to` mutable — kullanıcı Electron'dan istediği zaman güncelleyebilir
- `forward_to` değişikliği iki aşamalıdır: yeni adres doğrulanana kadar eski forwarding aktif kalır
- `forward_to` opsiyonel — girilmezse forward yapılmaz, mail sadece Stalwart'ta durur
- Her invite code tek kullanımlık
- Invite code olmadan kayıt mümkün değil
- `status = pending | active | failed` — sadece `active` kullanıcılar sistemi kullanabilir

---

## Auth: Magic Link

### Kimlik Modeli

Auth sadece **bira.pizza hesapları** için geçerlidir. Guest hesaplar backend'e hiç bağlanmaz.

Kanonik kimlik `user_id`'dir. bira.pizza kullanıcısı iki farklı identifier ile login başlatabilir:

| Identifier | Tür | Notlar |
|---|---|---|
| `username@bira.pizza` | Primary, immutable | Her zaman geçerli |
| `forward_to` adresi | Secondary, mutable | Sadece `forward_to` set edilmişse geçerli |

Backend her iki identifier'ı da kabul eder, ikisini de `user_id`'ye çözer. `forward_to` değiştiğinde eski adres artık login identifier olarak kullanılamaz.

### JWT Payload

`email` yerine `primary_address` ve `mailbox_id` kullanılır. Bu sayede JWT, Electron'un IMAP/SMTP için ihtiyaç duyduğu her şeyi taşır ve kimlik belirsizliği kalkmış olur.

```json
{
  "sub": "user_id (UUID)",
  "primary_address": "username@bira.pizza",
  "mailbox_id": "mailbox UUID",
  "iat": 1700000000,
  "exp": 1700086400
}
```

### Magic Link Akışı

```
1. Kullanıcı identifier girer (alias@bira.pizza veya forward_to adresi)
2. POST /auth/magic-link
   → identifier türü tespit edilir (bira.pizza domain → alias, değilse forward_to lookup)
   → user_id bulunur, token üretilir, DB'ye yazılır
   → delivery_target belirlenir:
       alias girilmişse  → alias@bira.pizza adresine gönderilir
       forward_to girilmişse → forward_to adresine gönderilir
3. Resend API → link gönderilir
4. Kullanıcı linke tıklar → GET /auth/verify?token=...
5. Token doğrulanır, consumed_by_ip kaydedilir
6. JWT üretilir → Electron'a döner
7. Electron JWT'yi keychain'e kaydeder
```

### Identifier Çözümleme Kuralları

```typescript
async function resolveIdentifier(input: string): Promise<User | null> {
  if (input.endsWith('@bira.pizza')) {
    // Primary path: alias lookup
    const username = input.replace('@bira.pizza', '')
    return db.users.findOne({ username })
  } else {
    // Secondary path: forward_to lookup
    // forward_to null olan kullanıcılar bu yoldan bulunamaz
    return db.users.findOne({ forward_to: input })
  }
}
```

**Güvenlik notu:** Her iki path da aynı sürede yanıt vermelidir (timing attack önlemi). Kullanıcı bulunamasa bile 200 dön, "link gönderildi" de — enumeration'ı engeller.

### Resend Entegrasyonu

```typescript
import { Resend } from 'resend'

const resend = new Resend(process.env.RESEND_API_KEY)

await resend.emails.send({
  from: 'noreply@bira.pizza',
  to: deliveryTarget,   // alias adresi veya forward_to — akışta belirlenir
  subject: 'biramail — giriş linkin',
  html: `<a href="https://api.bira.pizza/auth/verify?token=${token}">Giriş yap</a>`
})
```

**Domain doğrulaması:** Resend dashboard'dan `bira.pizza` eklenir, Cloudflare'e üretilen DKIM + SPF kayıtları girilir. Tek seferlik, ~5 dakika.

**Çok cihaz:** Her cihaz kendi JWT'sini alır. Token tek kullanımlık, JWT 24 saat geçerli. Refresh token ile oturum uzatılır.

## Forward Güncelleme Akışı

`forward_to` değişikliği iki aşamalıdır. Doğrulanana kadar eski adres aktif kalmaya devam eder.

### Aşama 1 — Güncelleme isteği (`PATCH /me/forward`)

```
1. Kullanıcı yeni forward_to adresini gönderir
2. Hono:
   - users.forward_to_pending = yeni adres (DB'ye yazılır)
   - users.forward_to değişmez — eski sieve kuralı aktif kalır
   - magic_link_tokens'a purpose='verify_forward' ile token eklenir
   - Resend → doğrulama maili yeni adrese gönderilir
3. Kullanıcıya "adresinize doğrulama maili gönderdik" yanıtı döner
```

### Aşama 2 — Doğrulama (`GET /me/forward/verify?token=...`)

```
1. Kullanıcı doğrulama linkine tıklar
2. Hono:
   - Token doğrulanır (geçerli + süresi dolmamış + purpose='verify_forward')
   - users.forward_to = forward_to_pending
   - users.forward_to_pending = null
   - Stalwart sieve kuralı güncellenir (eski kural silinir, yeni kural yazılır)
   - Token used_at işaretlenir
3. Kullanıcıya "forward adresi güncellendi" yanıtı döner
```

### Edge case'ler

| Durum | Davranış |
|---|---|
| Kullanıcı ikinci kez PATCH yaparsa (doğrulama beklerken) | `forward_to_pending` üzerine yazılır, yeni token üretilir, eski token iptal edilir |
| Token süresi dolarsa (24 saat) | `forward_to_pending` temizlenir, kullanıcı tekrar PATCH yapmalı |
| forward_to_pending doğrulanana kadar login | Eski `forward_to` identifier olarak geçerli, pending adres geçerli değil |
| forward_to silinmek istenirse | PATCH body'de `forward_to: null` → pending'e null yaz, doğrulama gerekmez, direkt silinir |

---
## PostgreSQL Şeması

Şema yalnızca **bira.pizza hesaplarını** kapsar. Guest hesaplar backend'e kaydedilmez.

```sql
-- Invite code'lar
CREATE TABLE invite_codes (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code         TEXT UNIQUE NOT NULL,
  created_by   UUID,                              -- admin user_id, null = sistem
  used_by      UUID REFERENCES users(id),        -- null = henüz kullanılmamış
  used_at      TIMESTAMPTZ,
  created_at   TIMESTAMPTZ DEFAULT now()
);

-- Kullanıcılar
CREATE TABLE users (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  username              TEXT UNIQUE NOT NULL,      -- "ali" → ali@bira.pizza — immutable
  status                TEXT NOT NULL DEFAULT 'pending',
                                                   -- 'pending'  : kayıt başladı, provision tamamlanmadı
                                                   -- 'active'   : tüm adımlar başarılı
                                                   -- 'failed'   : provision başarısız, müdahale gerekli
  forward_to            TEXT,                      -- aktif ve doğrulanmış hedef adres — mutable
  forward_to_pending    TEXT,                      -- doğrulama bekleyen yeni adres
  last_provision_error  TEXT,                      -- son başarısız adım ve hata mesajı, null = hata yok
  invite_code           TEXT REFERENCES invite_codes(code),
  created_at            TIMESTAMPTZ DEFAULT now()
);

-- Mailbox'lar
CREATE TABLE mailboxes (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      UUID REFERENCES users(id),
  address      TEXT UNIQUE NOT NULL,             -- ali@bira.pizza
  stalwart_id  TEXT,                             -- Stalwart internal ID
  created_at   TIMESTAMPTZ DEFAULT now()
);

-- Magic link tokenları
CREATE TABLE magic_link_tokens (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           UUID REFERENCES users(id),
  token             TEXT UNIQUE NOT NULL,
  purpose           TEXT NOT NULL DEFAULT 'login',  -- 'login' | 'verify_forward'
  delivery_target   TEXT NOT NULL,                  -- token'ın gönderildiği adres
  requested_by_ip   TEXT,                           -- istek yapan IP
  requested_ua      TEXT,                           -- istek yapan User-Agent
  consumed_by_ip    TEXT,                           -- linke tıklayan IP
  expires_at        TIMESTAMPTZ NOT NULL,
  used_at           TIMESTAMPTZ,                    -- null = henüz kullanılmamış
  created_at        TIMESTAMPTZ DEFAULT now()
);

-- Refresh tokenlar (çok cihaz için)
CREATE TABLE refresh_tokens (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      UUID REFERENCES users(id),
  token        TEXT UNIQUE NOT NULL,
  device_hint  TEXT,                             -- "MacBook Pro", "iPhone" gibi
  expires_at   TIMESTAMPTZ NOT NULL,
  created_at   TIMESTAMPTZ DEFAULT now()
);

-- Faz 3 için hazır: tracking_events
-- CREATE TABLE tracking_events (
--   id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
--   tracking_id  TEXT NOT NULL,
--   user_id      UUID REFERENCES users(id),
--   opened_at    TIMESTAMPTZ DEFAULT now(),
--   ip           TEXT,
--   user_agent   TEXT
-- );
```

---

## Rate Limiting

Hono middleware katmanında uygulanır. Storage olarak PostgreSQL kullanılır — ekstra Redis gerektirmez. `pg-rate-limiter` veya sliding window mantığıyla elle yazılmış basit bir middleware yeterlidir.

### Limit Tablosu

| Endpoint | Kapsam | Limit | Pencere | Aşıldığında |
|---|---|---|---|---|
| `POST /auth/register` | IP başına | 5 istek | 1 saat | 429, 1 saat ban |
| `POST /auth/register` | invite_code başına | 3 istek | 1 saat | 429, code geçersiz sayılmaz |
| `POST /auth/magic-link` | IP başına | 5 istek | 15 dakika | 429 |
| `POST /auth/magic-link` | identifier başına | 3 istek | 15 dakika | 429 — enumeration'a karşı yine 200 dön |
| `GET /auth/verify` | IP başına | 10 istek | 15 dakika | 429 |
| `GET /auth/verify` | başarısız deneme / IP | 5 başarısız | 15 dakika | 429, token iptal |
| `POST /auth/refresh` | user başına | 20 istek | 1 saat | 429 |
| `PATCH /me/forward` | user başına | 5 istek | 1 saat | 429 |
| `GET /me/forward/verify` | IP başına | 10 istek | 15 dakika | 429, başarısız denemede token iptal |
| `GET /me` | user başına | 60 istek | 1 dakika | 429 |
| Tüm API (fallback) | IP başına | 200 istek | 1 dakika | 429 |

### SMTP Giden Mail Limiti

Stalwart seviyesinde uygulanır, Hono'da değil.

| Kapsam | Limit | Pencere | Notlar |
|---|---|---|---|
| Kullanıcı başına | 50 mail | 1 saat | Stalwart `rate-limit` config |
| Kullanıcı başına | 200 mail | 1 gün | Stalwart `rate-limit` config |
| Aynı alıcıya | 10 mail | 1 saat | Relay kara listeye alınmayı önler |

### Uygulama Notları

**Identifier başına limit (magic-link):** Kullanıcı bulunamasa bile sayaç artar. Yoksa "geçersiz identifier gir, limiti devre dışı bırak" açığı oluşur.

**`GET /auth/verify` başarısız sayacı:** Başarılı doğrulamada sayaç sıfırlanır. 5 başarısız denemede ilgili token iptal edilir (`used_at` şimdiki zamana set edilir), kullanıcı yeni magic link istemek zorunda kalır.

**429 response body:**
```json
{
  "error": "rate_limit_exceeded",
  "retry_after": 847
}
```
`retry_after` saniye cinsindendir — Electron UI bu değeri okuyup kullanıcıya gösterebilir.

**Global fallback:** Tüm endpoint'leri kapsayan IP başına 200 istek/dakika limiti, yukarıdaki spesifik limitlerden bağımsız çalışır. İkisi AND mantığıyla işler.

**DB tablosu:**
```sql
CREATE TABLE rate_limit_buckets (
  key        TEXT NOT NULL,        -- "register:ip:1.2.3.4" gibi bileşik anahtar
  count      INTEGER DEFAULT 1,
  window_start TIMESTAMPTZ DEFAULT now(),
  PRIMARY KEY (key)
);

CREATE INDEX ON rate_limit_buckets (window_start);
-- Eski bucket'ları temizlemek için periyodik job: DELETE WHERE window_start < now() - interval '2 hours'
```

---

## Hono API Endpoint'leri

### Admin
| Method | Path | Açıklama |
|---|---|---|
| POST | `/admin/reprovision/:userId` | `failed` kullanıcıyı yeniden provision et |

### Auth
| Method | Path | Açıklama |
|---|---|---|
| POST | `/auth/register` | Invite code doğrula + kayıt + Stalwart mailbox oluştur |
| POST | `/auth/magic-link` | Token üret, mail gönder |
| GET | `/auth/verify` | Token doğrula, JWT döndür |
| POST | `/auth/refresh` | JWT yenile |
| DELETE | `/auth/logout` | Refresh token iptal et |

### Kullanıcı
| Method | Path | Açıklama |
|---|---|---|
| GET | `/me` | Profil bilgisi |
| PATCH | `/me/forward` | Yeni `forward_to` isteği başlat (doğrulama maili gönderilir) |
| GET | `/me/forward/verify` | Doğrulama tokenını onayla, forward aktif et |
| DELETE | `/me/forward` | Aktif forwarding'i kaldır (doğrulama gerekmez) |

### Faz 2 için ayrılan (şimdi boş)
| Method | Path | Açıklama |
|---|---|---|
| GET | `/spam/status/:messageId` | Spam skoru sorgula — faz 2 |
| PATCH | `/spam/report` | Kullanıcı spam işaretle — faz 2 |

### Faz 3 için ayrılan (şimdi boş)
| Method | Path | Açıklama |
|---|---|---|
| GET | `/t/:id` | Tracking pixel — faz 3 |
| POST | `/mail/alias` | Alias yönetimi — faz 3 |

---

## Stalwart Entegrasyonu

Stalwart'ın HTTP Management API'si kullanılır. Hono bu API'ye wrapper olarak çalışır.

### Kayıtta yapılanlar (Hono → Stalwart API)
```typescript
// 1. Mailbox oluştur
POST http://localhost:8080/api/principal
{
  "type": "individual",
  "name": "ali",
  "emails": ["ali@bira.pizza"],
  "secrets": ["<rastgele SMTP/IMAP şifresi>"]
}

// 2. forward_to doğrulandıktan sonra sieve kuralı yazılır (kayıtta veya verify adımında)
// if envelope :is "to" "ali@bira.pizza" { redirect "ali@gmail.com"; keep; }
// keep; → mail hem forward edilir hem Stalwart'ta kalır
// forward_to_pending doğrulanana kadar sieve kuralı değişmez — eski forward aktif kalır
// forward_to doğrulandığında: eski kural silinir, yeni kural yazılır
// forward_to silindiğinde: kural tamamen kaldırılır
```

### Giden mail (Faz 1)
Stalwart outbound SMTP relay üzerinden gönderir. Electron SMTP olarak Stalwart'a `:587` ile bağlanır, Stalwart SendGrid veya Brevo relay'i kullanır.

```
Electron → Stalwart :587 (SMTP AUTH) → Relay → Alıcı
```

---

## Electron ↔ Backend İletişim

### bira.pizza hesabı
| İşlem | Protokol | Notlar |
|---|---|---|
| Giriş / auth | REST (Hono) | Magic link akışı |
| Mail okuma | IMAP (:993) | Stalwart — imapflow kütüphanesi |
| Mail gönderme | SMTP (:587) | Stalwart üzerinden, relay ile |
| Profil bilgisi | REST (Hono) | JWT ile |

### Guest hesabı
| İşlem | Protokol | Notlar |
|---|---|---|
| Giriş / auth | — | Yok — backend'e bağlanmaz |
| Mail okuma | IMAP (kullanıcının sunucusu) | imapflow, credentials lokal keychain'den |
| Mail gönderme | SMTP (kullanıcının sunucusu) | Credentials lokal keychain'den |
| Profil bilgisi | — | Lokal config dosyasından |

---

## Sonraki Adımlar (Sıralı)

1. **VM kurulumu** — Docker, Stalwart, port açma (25, 587, 993, 3000)
2. **DNS** — MX kaydı `mail.bira.pizza → VM`, SPF, DKIM, DMARC + Resend domain doğrulaması
3. **Resend** — API key, `bira.pizza` domain onayı
4. **Stalwart outbound relay** — SendGrid veya Brevo SMTP relay konfigürasyonu
5. **PostgreSQL** — Şema migration'ları
6. **Hono API iskeleti** — Invite code doğrulama + register + magic link akışı
7. **Stalwart API wrapper** — Mailbox oluşturma
8. **Electron IMAP/SMTP bağlantısı** — imapflow ile inbox sync, gönderme
9. **Test** — Invite code ile kayıt, mail al, mail gönder

---

## Faz Yol Haritası

### Faz 2 — Spam Filtresi + Logging
Faz 1 üstüne eklenir, mevcut hiçbir şey değişmez.

**Spam Filtresi:**
- **Stalwart sieve entegrasyonu:** Gelen mail Stalwart sieve pipeline'ında bir filtre hook'una girer
- **Rspamd** (önerilen) veya SpamAssassin — Stalwart'ın milter protokolüyle entegre edilir
- Spam skoru yüksek mailler `Junk` klasörüne düşer, inbox'a gelmez
- Kullanıcı Electron'dan spam işaretleyebilir → Rspamd'a öğretilir (Bayes)
- Yeni endpoint'ler: `GET /spam/status/:messageId`, `PATCH /spam/report`
- Yeni DB tablosu: `spam_reports (id, user_id, message_id, reported_at)`

**Logging:**

Structured logging — her log satırı JSON, her alanı sorgulanabilir. Hono middleware olarak eklenir, Stalwart log'ları ayrıca toplanır.

Log seviyeleri: `info` (normal akış) · `warn` (rate limit, başarısız auth) · `error` (sistem hatası, Stalwart erişilemiyor)

Loglanacak olaylar ve içerikleri:

| Olay | Seviye | Alanlar |
|---|---|---|
| Kayıt başarılı | info | `user_id`, `ip`, `invite_code` |
| Kayıt başarısız (geçersiz code) | warn | `ip`, `invite_code`, `reason` |
| Provision adımı başarısız | error | `user_id`, `step`, `error_message` |
| Reprovision tetiklendi | info | `user_id`, `admin_id` |
| Magic link istendi | info | `user_id` (bulunduysa), `delivery_target`, `ip`, `ua` |
| Magic link doğrulandı | info | `user_id`, `ip`, `ua` |
| Magic link başarısız (geçersiz/süresi dolmuş) | warn | `ip`, `token_prefix` (ilk 8 karakter) |
| Rate limit aşıldı | warn | `endpoint`, `scope`, `key`, `ip` |
| Giden mail gönderildi | info | `user_id`, `recipient_domain` (tam adres değil), `size_bytes` |
| Forward doğrulama isteği | info | `user_id`, `ip`, `ua` |
| Forward doğrulandı | info | `user_id`, `ip` |
| Forward doğrulama başarısız | warn | `user_id`, `ip`, `reason` |
| JWT refresh | info | `user_id`, `device_hint`, `ip` |
| Stalwart API hatası | error | `operation`, `status_code`, `message` |
| Genel API hatası (5xx) | error | `endpoint`, `method`, `error_message`, `stack` |

**Gizlilik kuralları:**
- Alıcı adresleri tam loglanmaz — sadece domain (`@gmail.com`)
- Token değerleri loglanmaz — sadece ilk 8 karakter prefix
- `forward_to` değeri loglanmaz — kullanıcı verisi
- IP adresleri loglanır ama ayrı bir veri sınıfı olarak işaretlenir

**Depolama:**

Faz 2'de log'lar VM'de dosyaya yazılır (`/var/log/biramail/app.log`), logrotate ile günlük rotate edilir, 30 gün saklanır. Faz ilerledikçe Loki + Grafana veya Axiom gibi bir log aggregator'a taşınabilir.

```typescript
// Hono logger middleware örneği
app.use('*', async (c, next) => {
  const start = Date.now()
  await next()
  logger.info({
    method: c.req.method,
    path: c.req.path,
    status: c.res.status,
    duration_ms: Date.now() - start,
    ip: c.req.header('x-forwarded-for') ?? c.env.ip,
  })
})
```

**Faz 2 yeni DB tablosu (spam + audit):**
```sql
CREATE TABLE audit_logs (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event       TEXT NOT NULL,         -- 'magic_link_requested', 'register_failed' vb.
  level       TEXT NOT NULL,         -- 'info' | 'warn' | 'error'
  user_id     UUID,                  -- null = kimliksiz istek
  ip          TEXT,
  metadata    JSONB,                 -- olay'a özgü ek alanlar
  created_at  TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX ON audit_logs (event, created_at);
CREATE INDEX ON audit_logs (user_id, created_at);
```

Auth ve rate limit olayları hem dosyaya hem `audit_logs` tablosuna yazılır — sorgulama için. Diğer olaylar sadece dosyaya.

### Faz 3 — Alias & Tracking
- Email alias yönetimi (Stalwart sieve kuralları, kullanıcı başına çoklu adres)
- `tracking_events` tablosu aktif edilir
- `/t/:id` tracking pixel endpoint yazılır
- Electron'a alias yönetim ekranı eklenir
