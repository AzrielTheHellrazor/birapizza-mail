# biramail — Proje Notları

## Konsept
- macOS desktop mail uygulaması
- Kullanıcılar `@bira.pizza` adresi alabilir
- İsteğe bağlı yönlendirme modu (kendi Gmail'ine forward)
- Pixel tracking ile mail açılma takibi

---

## Tech Stack

| Katman | Teknoloji |
|---|---|
| Desktop | Electron + React + TypeScript |
| Mail sunucu | Stalwart (Docker, VM üzerinde) |
| API + Tracking | Hono — aynı VM'de çalışır |
| DB | MongoDB Atlas |
| DNS | Cloudflare (bira.pizza) |

### Neden Electron?
UI özgürlüğü (title bar dahil tam kontrol) + Node.js ekosistemi (imapflow, nodemailer). Rust bilmediği için Tauri elendi.

### Neden Stalwart?
Programmatic mailbox yönetimi için kendi mail sunucusu şart. Cloudflare Email Routing statik — API ile yeni adres açılamıyor.

---

## Altyapı & Maliyet

```
VM (Stalwart + Hono API)
├── :25   → SMTP (gelen)
├── :587  → SMTP (gönderme)
├── :993  → IMAP
└── :3000 → Tracking API + kullanıcı yönetimi

Cloudflare
├── mail.bira.pizza → VM
└── t.bira.pizza    → Tracking endpoint
```

| Dönem | Maliyet |
|---|---|
| Şimdi → Mayıs | $12/ay (DigitalOcean VM) |
| Mayıs sonrası | $0/ay (Azure Student kredisi) |

MongoDB Atlas ve Heroku kredileri var — Heroku bu projede gerekmiyor, başka projeye sakla.

---

## Tracking Pixel

```typescript
app.get('/t/:id', async (c) => {
  await db.collection('events').insertOne({
    trackingId: c.req.param('id'),
    openedAt: new Date(),
    ip: c.req.header('x-forwarded-for')
  })
  return c.body(TRANSPARENT_GIF, 200, { 'Content-Type': 'image/gif' })
})
```

Mail gönderirken HTML body'ye eklenir:
```html
<img src="https://t.bira.pizza/t/{{trackingId}}" width="1" height="1" style="display:none"/>
```

---

## Zorluk Değerlendirmesi

| Kısım | Zorluk |
|---|---|
| Tracking pixel | ✅ Kolay |
| Kullanıcı kayıt API | ✅ Kolay (Stalwart API wrapper) |
| Yönlendirme modu | ⚠️ Orta |
| Stalwart + DNS kurulumu | ⚠️ Orta (SPF, DKIM, DMARC) |
| Electron + IMAP sync | ⚠️ Orta |
| Spam/deliverability yönetimi | ❗ Operasyonel risk |

En riskli kısım: Stalwart DNS kurulumu — yanlış config → maillerin spam'e düşer.

---

## Sonraki Adımlar
1. Electron iskelet + title bar customize
2. Stalwart Docker kurulumu + DNS config
3. Hono API — kullanıcı kayıt + tracking endpoint
4. Electron'da IMAP bağlantısı (imapflow)
