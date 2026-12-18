# biramail: proje genel bakışı

Son güncelleme: 18 Aralık 2026. Bu belge projenin amacını, özelliklerini, mimarisini, mevcut durumunu
ve planlarını tek yerde toplar. API'nin ayrıntılı başvurusu [tr/reference.md](tr/reference.md)'de, sunucu ve
dağıtım ayrıntıları [deploy/README.md](../deploy/README.md)'de, SDK [sdk/README.md](../sdk/README.md)'de.

## Amaç

biramail, bira.pizza'nın kendi mail motorudur. Hedef, sunucuda bugün çalışan iki dış bağımlılığı
tamamen değiştirmek:

- **Stalwart** (gelen mail, IMAP/JMAP, hesaplar): biramail bir Stalwart sarmalayıcısı değildir,
  Stalwart'a hiç bağlanmaz. Hesaplar, saklama, SMTP (gelen ve giden), JMAP ve IMAP baştan bu
  serviste yazıldı. Stalwart'tan veri taşınmaz; yeni servis temiz başlar.
- **Resend** (giden mail rölesi): giden mail doğrudan alıcı MX'lerine bizim IP'lerimizden gider ve
  gönderme API'si Resend ile uyumludur, böylece uygulamalar küçük bir değişiklikle geçebilir.

Servisin dört kullanım alanı var:

1. **Çok kiracılı Mail API:** Batu'nun diğer uygulamaları (aynı sunucuda ya da başka yerde) API
   anahtarıyla kendi alanlarında hesap açar, mail gönderir ve alır. Her uygulama (app) kendi
   kapsülünde kalır.
2. **Masaüstü mail uygulamasının arka ucu:** JMAP (ve standart istemciler için IMAP + SMTP
   submission). Masaüstü uygulaması ayrı bir projedir (`birapizza-mail-app`, Tauri/Rust); bu
   repoda yalnızca sunucu tarafı var.
3. **Webmail'in arka ucu:** şimdilik [Bulwark](https://github.com/bulwarkmail/webmail) bizim JMAP'e
   bağlanır (test edildi). Kendi webmail ileride ayrı repoda (`birapizza-mail-web`).
4. **Uygulama modülleri:** davet kodu, magic link, yönlendirme, hazır şablonlar gibi uygulamaların
   sık ihtiyaç duyduğu parçalar.

Kullanıcılar Batu ve arkadaşlarıdır. Güvenlik hedefi kiracı izolasyonudur; dışarıya açık SaaS,
faturalama ve yabancı müşteri güvenliği kapsam dışıdır.

Lisans: servis [AGPL-3.0-only](../LICENSE), SDK (`sdk/`) [MIT](../sdk/LICENSE).

## Temel kavramlar

| Kavram | Açıklama |
| --- | --- |
| App (kiracı) | Servisi kullanan uygulama. Değişmez bir `slug`'ı ve `<slug>.mail.bira.pizza` mail alan adı var. |
| Özel alan adı | App kendi alan adını ekleyip TXT ile doğrulayabilir (ör. `bira.pizza`, app `bira`). |
| API anahtarı | `bm_...` biçiminde, tek bir app'e bağlı. Yalnızca SHA-256 özeti saklanır. |
| Hesap | App'in alan adlarından birinde mail kutusu (`ali@shop.mail.bira.pizza`). Şifre scrypt ile. |
| Admin token | `ADMIN_TOKEN`: `/admin` uçları ve yönetim paneli için operatör erişimi. |

## Özellikler

Faz numaraları proje boyunca kullanılan numaralardır. F1-F10 ve F8b/F8c `dev` dalında bitti ve
Release 3 ile canlıda.

| Faz | Kapsam |
| --- | --- |
| F1 | Hono + TypeScript iskeleti, app (kiracı) modeli, API anahtarları, admin API |
| F2 | Mail hesapları (`/v1/accounts`), scrypt şifreler |
| F3 | Saklama: JMAP'e yakın klasör/mesaj modeli, keyword'ler, thread'ler, SHA-256 adresli blob deposu |
| F4 | Gelen SMTP (MX): SPF, DKIM, ARC, DMARC kontrolü (mailauth), IP başına bağlantı sınırı, Rspamd spam filtresi |
| F5 | Giden hat: kalıcı kuyruk, alan adı başına DKIM, doğrudan MX teslimatı, yeniden deneme, bounce/DSN, suppression, IP ısınma temposu |
| F6 | Resend uyumlu `POST /v1/emails`, batch, zamanlama, idempotency, imzalı webhook'lar (Standard Webhooks/Svix), TypeScript SDK (`@birapizza/mail`) |
| F7 | JMAP: okuma, değişiklik takibi, yazma, gönderim (`EmailSubmission`), EventSource ile anlık bildirim |
| F8 | Modüller: yönlendirme (SRS ile), davet kodları + `/v1/signup`, uygulama kullanıcıları için magic link |
| F8b | Özel alan adları: TXT doğrulama, alan adı başına DKIM |
| F8c | Hazır şablonlar: `verify_email`, `verification_code`, `password_reset`, `magic_link`, `invite`, `notice` (TR/EN) |
| F9 | Kendi IMAP sunucumuz (143/993, IDLE, UIDPLUS, MOVE, SPECIAL-USE ...) ve SMTP submission (587/465) |
| F10 | Loglama (`log_events`, filtrelenebilir) ve servis içindeki yönetim paneli (`/admin/ui`): uygulamalar, anahtarlar, DNS, hesaplar, alan adları, webhook'lar, giden kuyruk, engel listesi, loglar |
| Koruma | Giden spam koruması: Rspamd ile giden tarama, bounce/şikâyet oranında otomatik durdurma, engel cevaplarında sağlayıcı duraklatma, ani hacim uyarısı, saatlik karaliste izleme (Spamhaus DQS dahil), tek tıkla List-Unsubscribe |
| Diğer | FBL/ARF şikâyet işleme, RFC 2142 yönetici adreslerini (`postmaster@`, `abuse@` ...) `OPERATOR_MAILBOX`'a yönlendirme |
| Protokoller | İstemci otomatik kurulumu (autoconfig, autodiscover, .mobileconfig), MTA-STS ve TLS-RPT (gelen ve giden), POP3, IMAP CONDSTORE/QRESYNC, ESEARCH, SORT, LIST-EXTENDED/STATUS (#52-#55) |
| Adresler | Plus addressing (hesap başına açık) ve `catch_all` bayrağı arkasında catch-all (#56) |
| TTL | Gönderim API'sinde teslim TTL'i, `email.expired`, `Expires:` başlığı, şablon varsayılanları (#57) |
| F11 kotalar | Hesap kotası (varsayılan 1 GB, admin ayarlar), uygulama toplamı, `452 4.2.2`, %90 uyarısı, IMAP QUOTA, JMAP Quota (#58) |
| Zamanlama | JMAP gecikmeli gönderim ve geri alma, hesap başına geri alma süresi, SMTP FUTURERELEASE (#59) |
| Otomasyon | İzin yanıtı (JMAP VacationResponse, RFC 3834) ve JSON filtre kuralları (#60) |
| Takip | İsteğe bağlı açılma/tıklama takibi, `email.opened`/`email.clicked`, giriş mailleri hiç izlenmez (#61) |

## Mimari

```
                 Internet
   SMTP 25 / 465 / 587, IMAP 143 / 993        HTTPS 443
                    │                              │
                    │                          Traefik (Let's Encrypt)
                    ▼                              ▼
  ┌──────────────────────── biramail (Node 22, tek süreç) ───────────────────────┐
  │  smtp/inbound  smtp/submission  imap/server   Hono HTTP: /v1, /admin, /jmap  │
  │        │              │             │                   │                    │
  │        └──── store (mesaj, klasör, blob) ◄──────────────┘                    │
  │                         │                                                    │
  │  outbound/queue + worker (DKIM, MX, throttle, guard)   webhooks/dispatcher   │
  │  forwarding (SRS)   templates   alerts   logs/sink                           │
  └───────────┬──────────────────────────┬───────────────────────┬───────────────┘
              ▼                          ▼                       ▼
        PostgreSQL 16              blob volume             Rspamd + Redis
        (Drizzle, migration       (biramail-data)          (yan konteyner, port açmaz)
         açılışta uygulanır)
```

- **Stack:** Node 22, TypeScript (strict), Hono 5, Drizzle ORM + PostgreSQL (postgres.js), zod 4,
  Vitest, Biome. Protokol ayrıştırma için olgun kütüphaneler: smtp-server, mailparser, mailauth,
  nodemailer (MIME üretimi ve SMTP istemci bağlantısı), libmime.
- **Kod düzeni (`src/`):** `routes/` (v1, admin, jmap, unsubscribe), `services/` (iş mantığı),
  `store/` (mesaj ve blob), `smtp/`, `imap/`, `jmap/`, `outbound/`, `forwarding/`, `webhooks/`,
  `templates/`, `logs/`, `alerts/`, `admin/` (panel), `db/` (şema ve migration).
- **Değişiklik takibi:** veritabanı tetikleyicileri her yazmayı `jmap_changes`'e yazar ve IMAP
  UID'lerini verir; böylece MX, API, JMAP ve IMAP aynı veriyi tutarlı görür. Anlık bildirim
  Postgres `NOTIFY` ile.
- **Çoklu süreç:** giden kuyruk `FOR UPDATE SKIP LOCKED` ve süreli kilitle çalışır.
- **Testler:** gerçek PostgreSQL üzerinde Vitest (`TEST_DATABASE_URL`), CI'da postgres:16.

## Altyapı ve dağıtım

- **Sunucu:** `devserver` (Hetzner, Ubuntu, 4 vCPU). Çıkış IP'leri `178.105.247.37` ve
  `2a01:4f8:c015:18db::1`, ikisinin de PTR'ı `mail.bira.pizza`. Hetzner giden 25'i açtı.
- **DNS:** Cloudflare (`bira.pizza`). API adresi `https://api.mail.bira.pizza`.
- **Dallar:** geliştirme `dev`'de, özellik PR'ları `dev`'e. `main` canlıdır: `main`'e giden her
  şey otomatik deploy olur ve `main` yalnızca Batu'nun onayladığı bir release PR'ı ile ilerler
  (`release/<tarih>-<n>` dalı `dev`'den kesilir).
- **CI/CD:** `ci.yml` (lint, typecheck, test) PR'larda ve `dev`'de; `deploy.yml` `main`'de: CI →
  GHCR imajı → SSH ile `deploy.sh` → sağlık kontrolü, başarısızsa önceki imaja otomatik dönüş.
- **Sunucuda:** `/server/services/biramail` altında Compose projesi (app, kendi PostgreSQL 16'sı,
  Rspamd + kendi DNS resolver'ı unbound, Redis). Mail portları MX geçişine kadar yalnızca `127.0.0.1:12xxx` üzerinde.
- **Yedek:** her gece Postgres + blob anlık görüntüsü `/server/backups/biramail`'e, pazar günleri
  geri yükleme denemesi, 5 dakikada bir watchdog. Sunucu dışı kopya (Cloudflare R2) henüz yok.
- **Commit kuralları:** commit'ler Batu Yılmazer kimliğiyle ve proje imza anahtarıyla imzalı
  (`sh /mnt/project-files/.secrets/signing/setup.sh`), Claude satırı yok. Migration'lar bir sürüm
  geriye uyumlu kalmalı (deploy geri dönebilsin diye).

## Mevcut durum (18 Aralık 2026)

- **Release 5 canlıda** (18 Aralık ~11:10Z, PR #51): kurulum sihirbazı, geliştirici davetleri,
  `/console`, MCP `/mcp` + OAuth. Panel: `https://api.mail.bira.pizza/console`.
- **`dev`'de, sonraki sürümü bekleyen (18 Aralık):** yeni mail özellikleri #52-#61 (yukarıdaki
  tabloda Protokoller'den Takip'e). Migration'lar 0023-0029, hepsi ekleme türünde.
  Sunucuda sürümle birlikte (Batu onayıyla) yapılacaklar: istemci keşfi ve MTA-STS için DNS
  (`autoconfig`, `autodiscover`, `mta-sts` A/AAAA, `_mta-sts` ve `_smtp._tls` TXT) ve `.env`
  `DISCOVERY_RULE`; isteğe bağlı POP3 portları. Ayrıntı `deploy/README.md`.
- **MX hâlâ Stalwart'ta.** Servisin gelen SMTP'si ve IMAP/submission portları sunucuda kapalı;
  giden teslimat da geçişe kadar kapalı. Geçiş planı:
  [MX geçiş planı](https://claude.ai/artifact/5XBHwXDcvbYSZxaA3yzhs5) (her adım Batu onayıyla).
- **bira.pizza servisin üzerinde:** app `bira`, alan adı doğrulandı; `batu@`, `claude@` ve
  `dmarc@` (→ `batu@`) hesapları açık. `postmaster@`/`abuse@` geçişte `OPERATOR_MAILBOX=batu@bira.pizza`
  ile `batu@`'ya gidecek.
- **İtibar:** ısınma planı onaylı (1. gün 50 → 35. gün 25.000), Google Postmaster doğrulandı,
  Spamhaus DQS anahtarı sunucuda ve iki IP de temiz. Takip:
  [IP itibarı ve ısınma planı](https://claude.ai/artifact/R99CZsxGUk7UirRCPK1MY7).
- **Uyarılar:** kod ntfy'ı destekliyor, ama Batu ntfy'ı kurmamaya karar verdi; uyarı kanalı henüz
  seçilmedi, şimdilik uyarılar yalnızca loglanıyor.

## Planlar ve yapılacaklar

Sıra kabaca yukarıdan aşağıya. Açık kararlar her zaman Batu'ya sorulur.

**Sıradaki işler:**

- **MX geçişi:** Stalwart'tan bizim servise (onaylı adımlarla). Geçişte doğrulanacaklar: Rspamd
  konteyneri sunucuda açılıyor mu, Docker gelen SMTP'de gönderenin gerçek IP'sini koruyor mu (SPF ve
  IP sınırları buna bağlı).
- **Release 6:** #52-#61'i içeren release PR'ı ve yukarıdaki DNS/sunucu adımları (Batu onayıyla).
- **Geliştirici dokümantasyonu:** OpenAPI şeması, 5 dakikalık başlangıç rehberi, Resend'den geçiş
  rehberi.
- **Operasyon:** R2'ye sunucu dışı yedek (Batu R2'yi açınca `bira-mail-backups` bucket'ı ve yalnızca
  yazma yetkili anahtar), izleme ve uyarı kanalı seçimi.
- **F12 mail aboneliği (sonraki bir sürüm):** Resend Audiences benzeri: uygulama başına listeler ve
  kişiler, çift onaylı abonelik, tercih sayfası, suppression'a bağlı List-Unsubscribe, toplu gönderim.

**Daha sonra:** masaüstü uygulaması için token tabanlı giriş, gövdede tam metin arama,
`jmap_changes` ve `imap_expunged` budama, blob çöp toplama, yönlendirmede ARC imzası, DANE farkında
giden TLS, uygulama başına özel takip alan adı, Sieve içe/dışa aktarma, JMAP Blob/WebSocket
eklentileri, Stalwart kapatıldıktan sonra eski volume'ların silinmesi.

## Proje belgeleri

| Belge | Durum |
| --- | --- |
| Bu belge (`docs/PROJECT.md`) | Güncel genel bakış |
| [tr/reference.md](tr/reference.md) | Güncel API başvurusu (Türkçe) |
| [README](../README.md) | İngilizce tanıtım ve kurulum |
| [deploy/README.md](../deploy/README.md) | Güncel dağıtım ve geçiş adımları |
| [MX geçiş planı](https://claude.ai/artifact/5XBHwXDcvbYSZxaA3yzhs5) | Güncel |
| [Yeni mail özellikleri planı](https://claude.ai/artifact/KAZ3E9Qixx2LfuQfpoKXfb) | Kararlar Y1-Y7; #52-#61 ile uygulandı |
| [IP itibarı ve ısınma planı](https://claude.ai/artifact/R99CZsxGUk7UirRCPK1MY7) | Güncel |
| [Proje takibi](https://claude.ai/artifact/KdoT4Gr8zXJevgGb5nPFTT), [Stalwart kurulumu](https://claude.ai/artifact/1QuwwHG95uhVWBcLJ6qztE) | Eski (15 Aralık), yalnızca geçmiş için |
| [`deprecated/`](../deprecated/) | Eski masaüstü uygulaması ve Stalwart tabanlı backend tasarımı, yalnızca geçmiş için |
