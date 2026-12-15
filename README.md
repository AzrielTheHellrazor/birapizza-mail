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
| PATCH | `/admin/apps/:id` | admin | `{ name?, status?: "active" \| "suspended" }` |
| POST | `/admin/apps/:id/keys` | admin | API anahtarı oluştur `{ name }` (anahtar bir kez döner) |
| GET | `/admin/apps/:id/keys` | admin | Anahtarları listele (gizli kısım olmadan) |
| DELETE | `/admin/apps/:id/keys/:keyId` | admin | Anahtarı iptal et |
| GET | `/v1/app` | app anahtarı | Anahtarın ait olduğu app |
| POST | `/v1/accounts` | app anahtarı | Mail hesabı aç `{ local_part, display_name?, password? }`. Şifre verilmezse üretilir ve bir kez döner |
| GET | `/v1/accounts?limit=&cursor=` | app anahtarı | Hesapları listele (adrese göre sıralı, `next_cursor` ile sayfalı) |
| GET | `/v1/accounts/:id` | app anahtarı | Hesap detayı |
| PATCH | `/v1/accounts/:id` | app anahtarı | `{ display_name?, password? }` |
| DELETE | `/v1/accounts/:id` | app anahtarı | Hesabı sil |

Askıya alınmış (`suspended`) bir app'in anahtarları `403` alır.

Hesap adresi `<local_part>@<slug>.mail.bira.pizza` olur. `local_part` küçük harfe çevrilir; a-z, 0-9,
`.`, `_`, `-` içerebilir (`+` alt adresleme için ayrılmış). `postmaster`, `abuse`, `hostmaster`,
`mailer-daemon` ayrılmıştır. Şifreler scrypt ile hashlenir, en az 12 karakterdir.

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
