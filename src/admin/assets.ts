// Static files of the admin panel. Kept as strings so the build needs no asset copying.
// The script builds all DOM with textContent (never innerHTML with data), and the page is
// served with a CSP that allows only these same-origin files.

import { language, t } from '../i18n/index.js'
import { TR } from '../i18n/tr.js'
import { brandName, PRODUCT, SDK_PACKAGE } from '../lib/brand.js'

export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`)

export function loginHtml(opts: { error?: string; info?: string; next?: string } = {}): string {
  const next = opts.next ? `<input type="hidden" name="next" value="${escapeHtml(opts.next)}">` : ''
  const msg = opts.error
    ? `<p class="error">${escapeHtml(opts.error)}</p>`
    : opts.info
      ? `<p class="ok">${escapeHtml(opts.info)}</p>`
      : ''
  return `<!doctype html>
<html lang="${language()}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(brandName())} · ${t('sign in')}</title><link rel="stylesheet" href="/console/app.css"></head>
<body class="login"><div class="login-col">
<h1>${escapeHtml(brandName())}</h1>
${msg}
<form method="post" action="/console/login/email" class="card login-card">
<h2>${t('Sign in with email')}</h2>${next}
<p class="muted">${t('If you used your invite before, a sign-in link is sent to your email.')}</p>
<label>${t('Email')}<input type="email" name="email" autocomplete="email" required></label>
<button type="submit">${t('Send link')}</button>
</form>
<form method="post" action="/console/login/pass" class="card login-card">
<h2>${t('First sign-in with an invite code')}</h2>${next}
<p class="muted">${t('The code is bound to this email; later sign-ins use an email link.')}</p>
<label>${t('Invite code')}<input name="code" autocomplete="off" required placeholder="BIRA-XXXX-XXXX-XXXX-XXXX"></label>
<label>${t('Email')}<input type="email" name="email" autocomplete="email" required></label>
<button type="submit">${t('Sign in')}</button>
</form>
<details class="card login-card"><summary>${t('Administrator sign-in')}</summary>
<form method="post" action="/console/login/admin" class="login-card">${next}
<label>Admin token<input type="password" name="token" autocomplete="current-password" required></label>
<button type="submit">${t('Sign in')}</button>
</form></details>
</div></body></html>`
}

export const panelHtml = () => `<!doctype html>
<html lang="${language()}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(brandName())}</title><link rel="stylesheet" href="/console/app.css"></head>
<body data-brand="${escapeHtml(brandName())}" data-lang="${language()}" data-product="${PRODUCT}" data-sdk="${SDK_PACKAGE}">
<header>
  <strong>${escapeHtml(brandName())}</strong>
  <nav id="nav">
    <a href="#/" data-admin>${t('Overview')}</a>
    <a href="#/apps">${t('Apps')}</a>
    <a href="#/setup">${t('New app')}</a>
    <a href="#/accounts" data-admin>${t('Accounts')}</a>
    <a href="#/outbound" data-admin>${t('Outbound queue')}</a>
    <a href="#/suppressions" data-admin>${t('Suppression list')}</a>
    <a href="#/passes" data-admin>${t('Developer invites')}</a>
    <a href="#/logs">${t('Logs')}</a>
    <a href="#/mcp">MCP</a>
  </nav>
  <form method="post" action="/console/logout"><button class="link">${t('Sign out')}</button></form>
</header>
<main id="main"></main>
<div id="toast" hidden></div>
<script src="/console/app.js"></script>
</body></html>`

export const PANEL_CSS = `
:root{--bg:#f6f7f9;--fg:#1d2330;--muted:#6b7280;--line:#e3e6eb;--card:#fff;--accent:#c2410c;--ok:#15803d;--warn:#b45309;--err:#b91c1c;font:14px/1.45 system-ui,-apple-system,Segoe UI,sans-serif}
@media (prefers-color-scheme:dark){:root{--bg:#111418;--fg:#e5e7eb;--muted:#9ca3af;--line:#2a2f37;--card:#181c22}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg)}
header{display:flex;gap:1.5rem;align-items:center;padding:.6rem 1.2rem;background:var(--card);border-bottom:1px solid var(--line);position:sticky;top:0;z-index:2}
header strong{color:var(--accent)}nav{display:flex;gap:1rem;flex-wrap:wrap;flex:1}
nav a{color:var(--muted);text-decoration:none}nav a.active{color:var(--fg);font-weight:600}
main{padding:1.2rem;max-width:1400px;margin:0 auto}
h1{font-size:1.3rem;margin:.2rem 0 1rem}h2{font-size:1.05rem;margin:1.4rem 0 .6rem}
.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:1rem}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:.8rem}
.stat .v{font-size:1.6rem;font-weight:600}.stat .k{color:var(--muted);font-size:.85rem}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:8px;overflow:hidden}
th,td{text-align:left;padding:.4rem .6rem;border-bottom:1px solid var(--line);vertical-align:top}
th{font-weight:600;color:var(--muted);font-size:.8rem;text-transform:uppercase;letter-spacing:.03em}
tr.click{cursor:pointer}tr.click:hover{background:color-mix(in srgb,var(--accent) 6%,transparent)}
td.mono,.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.82rem}
td.wrap{max-width:420px;word-break:break-word}
.filters{display:flex;gap:.5rem;flex-wrap:wrap;align-items:end;margin-bottom:.8rem}
label{display:flex;flex-direction:column;gap:.2rem;font-size:.8rem;color:var(--muted)}
input,select,button{font:inherit;padding:.35rem .55rem;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--fg)}
button{cursor:pointer;background:var(--accent);color:#fff;border-color:var(--accent)}
button.secondary{background:var(--card);color:var(--fg);border-color:var(--line)}
button.danger{background:var(--err);border-color:var(--err)}
button.link{background:none;border:none;color:var(--muted);padding:0}
.badge{display:inline-block;padding:0 .45rem;border-radius:99px;font-size:.78rem;border:1px solid currentColor}
.l-info,.s-delivered,.s-active{color:var(--ok)}.l-warn,.s-queued,.s-paused{color:var(--warn)}
.l-error,.s-bounced,.s-suspended{color:var(--err)}.s-suppressed,.s-canceled,.s-expired{color:var(--muted)}
.muted{color:var(--muted)}label.row{flex-direction:row;color:var(--fg)}.error{color:var(--err)}.row{display:flex;gap:.6rem;flex-wrap:wrap;align-items:center}
pre{margin:.3rem 0 0;white-space:pre-wrap;word-break:break-word;font-size:.8rem}
.more{margin-top:.8rem}
#toast{position:fixed;bottom:1rem;right:1rem;background:var(--fg);color:var(--bg);padding:.6rem 1rem;border-radius:8px;max-width:480px}
.login{display:grid;place-items:center;min-height:100vh}.login-col{display:flex;flex-direction:column;gap:1rem;width:360px;padding:1rem}.login-card{display:flex;flex-direction:column;gap:.8rem}.login-card h2{margin:0}.ok{color:var(--ok)}
.steps{display:flex;gap:1rem;list-style:none;padding:0;margin:0 0 1rem;flex-wrap:wrap;counter-reset:s}
.steps li{color:var(--muted);counter-increment:s}.steps li::before{content:counter(s) '. '}
.steps li.active{color:var(--fg);font-weight:600}.steps li.done{color:var(--ok)}
.copy{margin:.6rem 0}.copy pre{background:var(--card);border:1px solid var(--line);border-radius:6px;padding:.6rem}
textarea{font:inherit;padding:.35rem .55rem;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--fg)}
.secret{padding:.6rem;border:1px dashed var(--warn);border-radius:6px;word-break:break-all}
`

export const PANEL_JS = `'use strict'
const $main = document.getElementById('main')
const BRAND = document.body.dataset.brand
const PRODUCT = document.body.dataset.product
const SDK_PACKAGE = document.body.dataset.sdk
const LANG = document.body.dataset.lang
const TR = ${JSON.stringify(TR)}
/** Text in the install's language; English text is the key. */
const t = (s) => (LANG === 'tr' && TR[s]) || s
const LEVELS = ['info', 'warn', 'error']
const CATEGORIES = ['http', 'smtp_in', 'outbound', 'webhook', 'jmap', 'imap', 'system']
const STATUSES = ['queued', 'delivered', 'bounced', 'suppressed', 'canceled', 'expired']
let appsCache = null
let liveTimer = null
/** 'admin' or 'guest' (a pass holder); guests call /console/api and see only their apps. */
let ROLE = 'admin'
let BASE = '/admin'
let ME = null
const isAdmin = () => ROLE === 'admin'
const GB = 1024 ** 3
/** GB text from an input to bytes; empty means the default (null). */
const gbBytes = (v) => (v === '' ? null : Math.round(Number(v) * GB))
const quotaText = (q) => (q ? fmtBytes(q.used_bytes) + ' / ' + fmtBytes(q.limit_bytes) : '')

function h(tag, attrs, ...children) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
    else if (k === 'class') el.className = v
    else el.setAttribute(k, v === true ? '' : String(v))
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue
    el.append(c instanceof Node ? c : document.createTextNode(String(c)))
  }
  return el
}

function toast(msg) {
  const t = document.getElementById('toast')
  t.textContent = msg
  t.hidden = false
  clearTimeout(toast.timer)
  toast.timer = setTimeout(() => { t.hidden = true }, 5000)
}

async function api(method, path, body, quiet) {
  const res = await fetch(BASE + path, {
    method,
    credentials: 'same-origin',
    headers: { 'x-biramail-ui': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (res.status === 401) { location.href = '/console/login'; throw new Error(t('session expired')) }
  if (res.status === 204) return null
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const e = data.error || {}
    const msg = (e.message || res.statusText) + (Array.isArray(e.details) ? ': ' + e.details.map((d) => d.path + ' ' + d.message).join(', ') : '')
    if (!quiet) toast(t('Error: ') + msg)
    throw new Error(msg)
  }
  return data
}

const fmtTime = (iso) => iso ? new Date(iso).toLocaleString('tr-TR', { hour12: false }) : ''
const fmtBytes = (n) => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : n < 1073741824 ? (n / 1048576).toFixed(1) + ' MB' : (n / 1073741824).toFixed(2) + ' GB'
const badge = (text, cls) => h('span', { class: 'badge ' + cls }, text)
const qs = (o) => { const p = new URLSearchParams(); for (const [k, v] of Object.entries(o)) if (v !== '' && v !== undefined && v !== null) p.set(k, v); const s = p.toString(); return s ? '?' + s : '' }

async function apps() {
  if (!appsCache) appsCache = (await api('GET', '/apps')).apps
  return appsCache
}
const appSlug = (id) => (appsCache || []).find((a) => a.id === id)?.slug || (id ? id.slice(0, 8) : '')

function appSelect(value, onchange) {
  const sel = h('select', { onchange }, h('option', { value: '' }, t('All apps')))
  for (const a of appsCache || []) sel.append(h('option', { value: a.id, selected: a.id === value }, a.slug))
  return sel
}

function table(headers, rows) {
  return h('table', {}, h('thead', {}, h('tr', {}, headers.map((x) => h('th', {}, x)))), h('tbody', {}, rows))
}

function stat(k, v) { return h('div', { class: 'card stat' }, h('div', { class: 'v' }, v), h('div', { class: 'k' }, k)) }

// ---------------------------------------------------------------- pages

async function pageOverview() {
  const [o, errors] = await Promise.all([api('GET', '/overview'), api('GET', '/logs?level=warn&limit=15')])
  await apps()
  const out = o.outbound_24h
  $main.replaceChildren(
    h('h1', {}, t('Overview')),
    h('div', { class: 'grid' },
      stat(t('App'), o.apps.total + (o.apps.suspended ? ' (' + o.apps.suspended + t(' suspended)') : '')),
      stat(t('Sending paused'), o.apps.sending_paused),
      stat(t('Account'), o.accounts),
      stat(t('Stored messages'), o.messages.count + ' · ' + fmtBytes(o.messages.bytes)),
      stat(t('Queued'), o.outbound_queued),
      stat(t('Delivered (24h)'), out.delivered || 0),
      stat(t('Bounced (24h)'), out.bounced || 0),
      stat(t('Suppression list'), o.suppressions),
      stat(t('Warnings / errors (24h)'), (o.logs_24h.warn || 0) + ' / ' + (o.logs_24h.error || 0)),
    ),
    h('h2', {}, t('Latest warnings and errors')),
    errors.events.length ? logTable(errors.events) : h('p', { class: 'muted' }, t('No warnings or errors in recent logs.')),
  )
}

async function pageApps() {
  appsCache = null
  const list = await apps()
  const slug = h('input', { placeholder: 'slug', required: true, pattern: '[a-z0-9-]+' })
  const name = h('input', { placeholder: t('Name'), required: true })
  $main.replaceChildren(
    h('h1', {}, t('Apps')),
    isAdmin() ? '' : passSummary(list.length),
    h('p', {}, h('a', { href: '#/setup' }, t('Set up a new app with the wizard →'))),
    isAdmin() ? h('form', { class: 'filters', onsubmit: async (e) => {
      e.preventDefault()
      const r = await api('POST', '/apps', { slug: slug.value.trim(), name: name.value.trim() })
      appsCache = null
      location.hash = '#/apps/' + r.app.id
    } }, h('label', {}, t('New app'), slug), h('label', {}, ' ', name), h('button', {}, t('Create'))) : '',
    table(['Slug', t('Name'), t('Domain'), t('Status'), t('Daily limit'), t('Created')], list.map((a) =>
      h('tr', { class: 'click', onclick: () => { location.hash = '#/apps/' + a.id } },
        h('td', {}, a.slug), h('td', {}, a.name), h('td', { class: 'mono' }, a.mail_domain),
        h('td', {}, badge(a.status, 's-' + a.status), ' ', a.sending_paused ? badge(t('sending paused'), 's-paused') : ''),
        h('td', {}, a.daily_send_limit), h('td', {}, fmtTime(a.created_at))))),
  )
}

const FEATURE_LABELS = {
  mailboxes: t('Mailboxes and inbound mail'),
  mail_access: t('JMAP / IMAP / SMTP login'),
  forwarding: t('Forwarding'),
  invites: t('Invite codes'),
  magic_links: 'Magic link',
  templates: t('Templates'),
  webhooks: 'Webhooks',
  custom_domains: t('Custom domains'),
  catch_all: 'Catch-all',
}

/** The guest's pass limits, shown on their screens. */
function passSummary(appCount) {
  const p = ME && ME.pass
  if (!p) return ''
  const on = Object.keys(FEATURE_LABELS).filter((f) => p.features[f]).map((f) => FEATURE_LABELS[f])
  return h('div', { class: 'card row' },
    h('strong', {}, t('Your invite: ')),
    h('span', {}, appCount + '/' + p.max_apps + t(' apps')),
    h('span', {}, t('daily limit cap ') + p.max_daily_send_limit),
    h('span', {}, t('account cap ') + (p.max_accounts ?? t('none'))),
    p.base_domain_access ? h('span', {}, '@' + (appsCache?.[0]?.base_domain || '') + t(' addresses allowed')) : '',
    p.expires_at ? h('span', {}, t('expires ') + fmtTime(p.expires_at)) : '',
    h('span', { class: 'muted' }, t('features: ') + (on.join(', ') || '-')))
}

/** Features a guest may switch on (all for the admin). */
const allowedFeature = (f) => isAdmin() || Boolean(ME && ME.pass && ME.pass.features[f])

function featuresForm(a, reload) {
  const boxes = Object.keys(FEATURE_LABELS).map((f) => {
    const box = h('input', { type: 'checkbox', name: f, disabled: !allowedFeature(f) })
    box.checked = a.features[f] !== false
    return box
  })
  const ceiling = !isAdmin() && ME.pass.max_accounts !== null ? ME.pass.max_accounts : null
  const max = h('input', { type: 'number', min: 0, max: ceiling ?? undefined, placeholder: ceiling === null ? t('unlimited') : t('at most ') + ceiling, value: a.max_accounts ?? '' })
  // Quotas in GB; only the admin sets them (decision Y4: default 1 GB per account).
  const gbInput = (bytes, placeholder) => h('input', { type: 'number', min: 0.001, step: 'any', placeholder, value: bytes ? bytes / GB : '' })
  const trackOpens = h('input', { type: 'checkbox', checked: a.tracking?.opens })
  const trackClicks = h('input', { type: 'checkbox', checked: a.tracking?.clicks })
  const quota = gbInput(a.default_quota_bytes, '1')
  const storage = gbInput(a.max_storage_bytes, t('unlimited'))
  return h('form', { class: 'card', onsubmit: async (e) => {
    e.preventDefault()
    const features = Object.fromEntries(boxes.filter((b) => !b.disabled).map((b) => [b.name, b.checked]))
    const patch = { features, max_accounts: max.value === '' ? null : Number(max.value) }
    if (isAdmin()) {
      patch.default_quota_bytes = gbBytes(quota.value)
      patch.max_storage_bytes = gbBytes(storage.value)
      patch.tracking = { opens: trackOpens.checked, clicks: trackClicks.checked }
    }
    await api('PATCH', '/apps/' + a.id, patch)
    toast(t('Features saved')); reload()
  } },
    h('h2', {}, t('Features and limits')),
    h('div', { class: 'row' }, ...boxes.map((b) => h('label', { class: 'row' }, b, ' ' + FEATURE_LABELS[b.name]))),
    h('div', { class: 'row' }, h('label', {}, t('Max accounts'), max),
      isAdmin() ? h('label', {}, t('Account quota (GB)'), quota) : null,
      isAdmin() ? h('label', {}, t('Total storage (GB)'), storage) : null,
      isAdmin() ? h('label', { class: 'row' }, trackOpens, t('open tracking')) : null,
      isAdmin() ? h('label', { class: 'row' }, trackClicks, t('click tracking')) : null,
      h('button', {}, t('Save'))),
  )
}

async function pageApp(id) {
  const [{ app: a }, { api_keys: keys }, { records }] = await Promise.all([
    api('GET', '/apps/' + id), api('GET', '/apps/' + id + '/keys'), api('GET', '/apps/' + id + '/dns'),
  ])
  await apps()
  const reload = () => pageApp(id)
  const limit = h('input', { type: 'number', min: 0, value: a.daily_send_limit })
  const keyName = h('input', { placeholder: t('Key name'), required: true })
  const secret = h('div')
  $main.replaceChildren(
    h('h1', {}, a.name + ' ', h('span', { class: 'muted mono' }, a.mail_domain)),
    h('div', { class: 'row card' },
      badge(a.status, 's-' + a.status),
      a.sending_paused ? badge(t('sending paused: ') + (a.sending_paused_reason || ''), 's-paused') : '',
      a.suspended_by_pass ? badge(t('invite suspended'), 's-suspended') : '',
      !isAdmin() ? '' : h('button', { class: 'secondary', onclick: async () => { await api('PATCH', '/apps/' + id, { status: a.status === 'active' ? 'suspended' : 'active' }); appsCache = null; reload() } }, a.status === 'active' ? t('Suspend') : t('Activate')),
      !isAdmin() ? '' : a.sending_paused
        ? h('button', { class: 'secondary', onclick: async () => { await api('POST', '/apps/' + id + '/resume'); reload() } }, t('Resume sending'))
        : h('button', { class: 'secondary', onclick: async () => { const reason = prompt(t('Reason for pausing?')) || undefined; await api('POST', '/apps/' + id + '/pause', { reason }); reload() } }, t('Pause sending')),
      h('form', { class: 'row', onsubmit: async (e) => { e.preventDefault(); await api('PATCH', '/apps/' + id, { daily_send_limit: Number(limit.value) }); toast(t('Limit saved')); reload() } },
        h('label', {}, t('Daily send limit'), limit), h('button', {}, t('Save'))),
      a.base_domain && a.mail_domain !== a.base_domain && (isAdmin() || ME.pass.base_domain_access)
        ? h('button', { class: 'secondary', onclick: async () => { await api('PATCH', '/apps/' + id, { base_domain_access: !a.base_domain_access }); toast(t('Saved')); reload() } },
          a.base_domain_access ? '@' + a.base_domain + t(' access: remove') : '@' + a.base_domain + t(' addresses: allow'))
        : '',
      isAdmin() ? h('a', { href: '#/accounts?app_id=' + id }, t('Accounts')) : '',
      isAdmin() ? h('a', { href: '#/outbound?app_id=' + id }, t('Outbound')) : '',
      isAdmin() && a.owner_pass_id ? h('a', { href: '#/passes/' + a.owner_pass_id }, t('Invite')) : '',
      h('a', { href: '#/logs?app_id=' + id }, t('Logs')),
    ),
    featuresForm(a, reload),
    h('h2', {}, t('API keys')),
    h('form', { class: 'filters', onsubmit: async (e) => {
      e.preventDefault()
      const r = await api('POST', '/apps/' + id + '/keys', { name: keyName.value.trim() })
      await reload()
      document.getElementById('secret').replaceChildren(h('div', { class: 'secret mono' }, t('New key (shown once): ') + r.api_key.key))
    } }, h('label', {}, t('New key'), keyName), h('button', {}, t('Create'))),
    h('div', { id: 'secret' }, secret),
    table([t('Name'), t('Prefix'), t('Last used'), t('Status'), ''], keys.map((k) => h('tr', {},
      h('td', {}, k.name), h('td', { class: 'mono' }, k.prefix), h('td', {}, fmtTime(k.last_used_at)),
      h('td', {}, k.revoked_at ? badge(t('revoked ') + fmtTime(k.revoked_at), 's-canceled') : badge(t('active'), 's-active')),
      h('td', {}, k.revoked_at ? '' : h('button', { class: 'danger', onclick: async () => { if (!confirm(k.name + t(' key will be revoked. Continue?'))) return; await api('DELETE', '/apps/' + id + '/keys/' + k.id); reload() } }, t('Revoke')))))),
    h('h2', {}, t('DNS records')),
    table([t('Type'), t('Name'), t('Value')], records.map((r) => h('tr', {},
      h('td', {}, r.type), h('td', { class: 'mono' }, r.name + (r.optional ? t(' (optional)') : '')), h('td', { class: 'mono wrap' }, (r.priority ? r.priority + ' ' : '') + r.value)))),
    ...(await appSections(id, a)),
  )
}

async function pageAccounts(params) {
  await apps()
  const f = { app_id: params.get('app_id') || '', q: params.get('q') || '' }
  const go = () => { location.hash = '#/accounts' + qs(f) }
  const q = h('input', { value: f.q, placeholder: t('search address') })
  const { accounts } = await api('GET', '/accounts' + qs(f))
  $main.replaceChildren(
    h('h1', {}, t('Accounts')),
    h('form', { class: 'filters', onsubmit: (e) => { e.preventDefault(); f.q = q.value.trim(); go() } },
      h('label', {}, t('App'), appSelect(f.app_id, (e) => { f.app_id = e.target.value; go() })),
      h('label', {}, t('Search'), q), h('button', {}, t('Filter'))),
    table([t('Address'), t('App'), t('Display name'), t('Messages'), t('Forwarding'), t('Created')], accounts.map((a) => h('tr', { class: 'click', onclick: () => { location.hash = '#/apps/' + a.app_id + '/accounts/' + a.id } },
      h('td', { class: 'mono' }, a.address), h('td', {}, a.app_slug), h('td', {}, a.display_name || ''),
      h('td', {}, a.messages),
      h('td', { class: 'mono wrap' }, a.forward_to.length ? a.forward_to.join(', ') + (a.forward_keep_copy ? '' : t(' (no copy)')) : ''),
      h('td', {}, fmtTime(a.created_at))))),
    accounts.length === 0 ? h('p', { class: 'muted' }, t('No accounts.')) : '',
  )
}

async function pageOutbound(params) {
  await apps()
  const f = { app_id: params.get('app_id') || '', status: params.get('status') || '', q: params.get('q') || '' }
  const go = () => { location.hash = '#/outbound' + qs(f) }
  const q = h('input', { value: f.q, placeholder: t('address or subject') })
  const status = h('select', { onchange: (e) => { f.status = e.target.value; go() } }, h('option', { value: '' }, t('All')), STATUSES.map((s) => h('option', { value: s, selected: s === f.status }, s)))
  const body = h('tbody')
  const more = h('button', { class: 'secondary more', hidden: true }, t('More'))
  let before = null
  const load = async () => {
    const r = await api('GET', '/outbound' + qs({ ...f, before }))
    for (const o of r.outbound) {
      body.append(h('tr', {},
        h('td', {}, fmtTime(o.created_at)), h('td', {}, o.app_slug), h('td', { class: 'mono' }, o.from),
        h('td', { class: 'mono' }, o.to), h('td', { class: 'wrap' }, o.subject || ''),
        h('td', {}, badge(o.status, 's-' + o.status), o.attempts ? h('div', { class: 'muted' }, o.attempts + t(' attempts')) : ''),
        h('td', { class: 'mono wrap' }, o.last_response || '', o.status === 'queued' ? h('div', { class: 'muted' }, t('next: ') + fmtTime(o.next_attempt_at)) : '', o.mx ? h('div', { class: 'muted' }, 'MX ' + o.mx) : '')))
    }
    before = r.next_before
    more.hidden = !before
  }
  more.onclick = load
  $main.replaceChildren(
    h('h1', {}, t('Outbound queue')),
    h('form', { class: 'filters', onsubmit: (e) => { e.preventDefault(); f.q = q.value.trim(); go() } },
      h('label', {}, t('App'), appSelect(f.app_id, (e) => { f.app_id = e.target.value; go() })),
      h('label', {}, t('Status'), status), h('label', {}, t('Search'), q), h('button', {}, t('Filter'))),
    h('table', {}, h('thead', {}, h('tr', {}, [t('Time'), t('App'), t('From'), t('To'), t('Subject'), t('Status'), t('Last response')].map((x) => h('th', {}, x)))), body),
    more,
  )
  await load()
}

async function pageSuppressions(params) {
  await apps()
  const f = { app_id: params.get('app_id') || '', q: params.get('q') || '' }
  const go = () => { location.hash = '#/suppressions' + qs(f) }
  const q = h('input', { value: f.q, placeholder: t('search address') })
  const { suppressions } = await api('GET', '/suppressions' + qs(f))
  $main.replaceChildren(
    h('h1', {}, t('Suppression list')),
    h('p', { class: 'muted' }, t('The app does not send to these addresses (hard bounce, complaint, unsubscribe).')),
    h('form', { class: 'filters', onsubmit: (e) => { e.preventDefault(); f.q = q.value.trim(); go() } },
      h('label', {}, t('App'), appSelect(f.app_id, (e) => { f.app_id = e.target.value; go() })),
      h('label', {}, t('Search'), q), h('button', {}, t('Filter'))),
    table([t('Address'), t('App'), t('Reason'), t('Detail'), t('Time'), ''], suppressions.map((s) => h('tr', {},
      h('td', { class: 'mono' }, s.address), h('td', {}, s.app_slug), h('td', {}, s.reason),
      h('td', { class: 'mono wrap' }, s.detail || ''), h('td', {}, fmtTime(s.created_at)),
      h('td', {}, h('button', { class: 'danger', onclick: async () => {
        if (!confirm(s.address + t(' will be removed from the suppression list. Continue?'))) return
        await api('DELETE', '/suppressions/' + s.app_id + '/' + encodeURIComponent(s.address))
        pageSuppressions(params)
      } }, t('Remove')))))),
    suppressions.length === 0 ? h('p', { class: 'muted' }, t('The list is empty.')) : '',
  )
}

function logRow(e) {
  const fields = Object.keys(e.fields || {}).length ? JSON.stringify(e.fields, null, 1) : ''
  const short = fields.replace(/\\s+/g, ' ').slice(0, 160)
  const detail = h('pre', { class: 'mono', hidden: true }, fields)
  return h('tr', { class: 'click', onclick: () => { detail.hidden = !detail.hidden } },
    h('td', { class: 'mono' }, fmtTime(e.time)),
    h('td', {}, badge(e.level, 'l-' + e.level)),
    h('td', {}, e.category),
    h('td', {}, e.app_id ? appSlug(e.app_id) : ''),
    h('td', { class: 'wrap' }, e.message, h('div', { class: 'muted mono' }, short), detail))
}

function logTable(events, tbody) {
  const body = tbody || h('tbody')
  for (const e of events) body.append(logRow(e))
  return tbody ? body : h('table', {}, h('thead', {}, h('tr', {}, [t('Time'), t('Level'), t('Category'), t('App'), t('Event')].map((x) => h('th', {}, x)))), body)
}

async function pageLogs(params) {
  await apps()
  const f = {
    level: params.get('level') || '', category: params.get('category') || '', app_id: params.get('app_id') || '',
    account_id: params.get('account_id') || '', q: params.get('q') || '', since: params.get('since') || '', until: params.get('until') || '',
  }
  const go = () => { location.hash = '#/logs' + qs(f) }
  const q = h('input', { value: f.q, placeholder: t('text, address, IP…') })
  const level = h('select', { onchange: (e) => { f.level = e.target.value; go() } }, h('option', { value: '' }, t('All')), LEVELS.map((l) => h('option', { value: l, selected: l === f.level }, l + '+')))
  const chosen = new Set(f.category ? f.category.split(',') : [])
  const cats = h('div', { class: 'row' }, CATEGORIES.map((c) => h('label', { class: 'row' }, h('input', { type: 'checkbox', checked: chosen.has(c), onchange: (e) => {
    if (e.target.checked) chosen.add(c); else chosen.delete(c)
    f.category = [...chosen].join(','); go()
  } }), c)))
  const toLocal = (iso) => iso ? new Date(new Date(iso).getTime() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16) : ''
  const since = h('input', { type: 'datetime-local', value: toLocal(f.since) })
  const until = h('input', { type: 'datetime-local', value: toLocal(f.until) })
  const live = h('input', { type: 'checkbox' })
  const body = h('tbody')
  const more = h('button', { class: 'secondary more', hidden: true }, t('Older'))
  let before = null
  let newest = 0
  const load = async () => {
    const r = await api('GET', '/logs' + qs({ ...f, before }))
    if (!before && r.events[0]) newest = r.events[0].id
    logTable(r.events, body)
    before = r.next_before
    more.hidden = !before
    if (!body.children.length) body.append(h('tr', {}, h('td', { colspan: 5, class: 'muted' }, t('No entries.'))))
  }
  const tail = async () => {
    if (!document.body.contains(body)) { clearInterval(liveTimer); liveTimer = null; return }
    const r = await api('GET', '/logs' + qs({ ...f, until: '', before: '', after: newest, limit: 200 }))
    for (const e of r.events) { body.prepend(logRow(e)); newest = e.id }
  }
  live.onchange = () => {
    clearInterval(liveTimer); liveTimer = null
    if (live.checked) liveTimer = setInterval(() => tail().catch(() => {}), 3000)
  }
  more.onclick = load
  $main.replaceChildren(
    h('h1', {}, t('Logs')),
    h('form', { class: 'filters', onsubmit: (e) => {
      e.preventDefault()
      f.q = q.value.trim()
      f.since = since.value ? new Date(since.value).toISOString() : ''
      f.until = until.value ? new Date(until.value).toISOString() : ''
      go()
    } },
      h('label', {}, t('Level'), level),
      h('label', {}, t('App'), appSelect(f.app_id, (e) => { f.app_id = e.target.value; go() })),
      h('label', {}, t('Search'), q), h('label', {}, t('Start'), since), h('label', {}, t('End'), until),
      h('button', {}, t('Filter')),
      h('label', { class: 'row' }, live, t('Live')),
    ),
    h('div', { class: 'filters' }, h('span', { class: 'muted' }, t('Category:')), cats),
    f.account_id ? h('p', { class: 'muted' }, t('Account: ') + f.account_id) : '',
    h('table', {}, h('thead', {}, h('tr', {}, [t('Time'), t('Level'), t('Category'), t('App'), t('Event')].map((x) => h('th', {}, x)))), body),
    more,
  )
  await load()
}

// ---------------------------------------------------------------- per-app (acts as the app)

const appApi = (appId, method, path, body) => api(method, '/apps/' + appId + '/v1' + path, body)
const WEBHOOK_EVENTS = ['email.sent', 'email.scheduled', 'email.delivered', 'email.delivery_delayed', 'email.bounced', 'email.suppressed', 'email.canceled', 'email.expired', 'email.complained', 'email.opened', 'email.clicked', 'email.received', 'account.quota_warning']
const addrList = (list) => (list || []).map((a) => a.name ? a.name + ' <' + a.email + '>' : a.email).join(', ')
const showSecret = (label, value, boxId) => {
  const box = document.getElementById(boxId || 'secret')
  if (box) box.replaceChildren(h('div', { class: 'secret mono' }, label + t(' (shown once): ') + value))
}

async function appSections(id, a) {
  // Sections of disabled features are left out: their routes answer 403.
  const on = (f) => a.features[f] !== false
  const empty = (k) => Promise.resolve({ [k]: [] })
  const [{ accounts }, { domains }, { webhooks }] = await Promise.all([
    on('mailboxes') ? appApi(id, 'GET', '/accounts?limit=200') : empty('accounts'),
    on('custom_domains') ? appApi(id, 'GET', '/domains') : empty('domains'),
    on('webhooks') ? appApi(id, 'GET', '/webhooks') : empty('webhooks'),
  ])
  const reload = () => pageApp(id)

  // Accounts
  const local = h('input', { placeholder: t('local part'), required: true })
  const domainSel = h('select', {}, h('option', { value: a.mail_domain }, a.mail_domain),
    a.base_domain_access && a.base_domain !== a.mail_domain ? h('option', { value: a.base_domain }, a.base_domain) : '',
    domains.filter((d) => d.status === 'verified').map((d) => h('option', { value: d.domain }, d.domain)))
  const dname = h('input', { placeholder: t('display name') })
  const pw = h('input', { type: 'password', placeholder: t('password (empty: generate)'), minlength: 12, autocomplete: 'new-password' })
  const accountsSection = [
    h('h2', {}, t('Accounts')),
    h('form', { class: 'filters', onsubmit: async (e) => {
      e.preventDefault()
      const body = { local_part: local.value.trim(), domain: domainSel.value }
      if (dname.value.trim()) body.display_name = dname.value.trim()
      if (pw.value) body.password = pw.value
      const r = await appApi(id, 'POST', '/accounts', body)
      await reload()
      if (r.password) showSecret(r.account.address + t(' password'), r.password, 'secret-accounts')
      else toast(r.account.address + t(' created'))
    } }, h('label', {}, t('New account'), local), h('label', {}, '@', domainSel), h('label', {}, ' ', dname), h('label', {}, ' ', pw), h('button', {}, t('Create'))),
    h('div', { id: 'secret-accounts' }),
    accounts.length
      ? table([t('Address'), t('Display name'), t('Forwarding'), t('Usage'), t('Created')], accounts.map((x) => h('tr', { class: 'click', onclick: () => { location.hash = '#/apps/' + id + '/accounts/' + x.id } },
        h('td', { class: 'mono' }, x.address), h('td', {}, x.display_name || ''),
        h('td', { class: 'mono wrap' }, x.forwarding.to.join(', ')), h('td', {}, quotaText(x.quota)), h('td', {}, fmtTime(x.created_at)))))
      : h('p', { class: 'muted' }, t('No accounts.')),
  ]

  // Custom domains
  const newDomain = h('input', { placeholder: 'example.com', required: true })
  const domainsSection = [
    h('h2', {}, t('Custom domains')),
    h('form', { class: 'filters', onsubmit: async (e) => {
      e.preventDefault()
      const r = await appApi(id, 'POST', '/domains', { domain: newDomain.value.trim() })
      location.hash = '#/apps/' + id + '/domains/' + r.domain.id
    } }, h('label', {}, t('New domain'), newDomain), h('button', {}, t('Add'))),
    domains.length
      ? table([t('Domain'), t('Status'), t('Added'), ''], domains.map((d) => h('tr', { class: 'click', onclick: () => { location.hash = '#/apps/' + id + '/domains/' + d.id } },
        h('td', { class: 'mono' }, d.domain), h('td', {}, badge(d.status === 'verified' ? t('verified') : 'bekliyor', d.status === 'verified' ? 's-active' : 's-queued')),
        h('td', {}, fmtTime(d.created_at)), h('td', {}, ''))))
      : h('p', { class: 'muted' }, t('No custom domains.')),
  ]

  // Webhooks
  const url = h('input', { type: 'url', placeholder: 'https://…', required: true, size: 40 })
  const chosen = new Set(['email.delivered', 'email.bounced', 'email.received'])
  const evs = h('div', { class: 'row' }, WEBHOOK_EVENTS.map((ev) => h('label', { class: 'row' }, h('input', { type: 'checkbox', checked: chosen.has(ev), onchange: (e) => { if (e.target.checked) chosen.add(ev); else chosen.delete(ev) } }), ev)))
  const webhooksSection = [
    h('h2', {}, "Webhook'lar"),
    h('form', { class: 'filters', onsubmit: async (e) => {
      e.preventDefault()
      const r = await appApi(id, 'POST', '/webhooks', { url: url.value.trim(), events: [...chosen] })
      await reload()
      showSecret(t('Signing secret'), r.secret, 'secret-webhooks')
    } }, h('label', {}, t('New webhook'), url), h('button', {}, t('Add'))),
    h('div', { class: 'filters' }, evs),
    h('div', { id: 'secret-webhooks' }),
    webhooks.length
      ? table(['URL', t('Events'), t('Status'), ''], webhooks.map((w) => h('tr', {},
        h('td', { class: 'mono wrap' }, h('a', { href: '#/apps/' + id + '/webhooks/' + w.id }, w.url)),
        h('td', { class: 'wrap' }, w.events.join(', ')),
        h('td', {}, w.enabled ? badge(t('on'), 's-active') : badge(t('off'), 's-canceled')),
        h('td', { class: 'row' },
          h('button', { class: 'secondary', onclick: async () => { await appApi(id, 'PATCH', '/webhooks/' + w.id, { enabled: !w.enabled }); reload() } }, w.enabled ? t('Turn off') : t('Turn on')),
          h('button', { class: 'danger', onclick: async () => { if (!confirm(w.url + t(' will be deleted. Continue?'))) return; await appApi(id, 'DELETE', '/webhooks/' + w.id); reload() } }, t('Delete'))))))
      : h('p', { class: 'muted' }, t('No webhooks.')),
  ]
  // Send addresses on the shared base domain
  const baseAccess = a.base_domain_access && a.base_domain && a.base_domain !== a.mail_domain
  const { addresses } = baseAccess ? await appApi(id, 'GET', '/addresses') : { addresses: [] }
  const newAddr = h('input', { placeholder: 'noreply', required: true })
  const addressesSection = [
    h('h2', {}, '@' + a.base_domain + t(' send addresses')),
    h('form', { class: 'filters', onsubmit: async (e) => {
      e.preventDefault()
      await appApi(id, 'POST', '/addresses', { local_part: newAddr.value.trim() })
      reload()
    } }, h('label', {}, t('Claim an address'), newAddr), h('span', { class: 'muted' }, '@' + a.base_domain), h('button', {}, t('Claim'))),
    addresses.length
      ? table([t('Address'), t('Claimed'), ''], addresses.map((x) => h('tr', {},
        h('td', { class: 'mono' }, x.address), h('td', {}, fmtTime(x.created_at)),
        h('td', {}, h('button', { class: 'danger', onclick: async () => { if (!confirm(x.address + t(' will be released. Continue?'))) return; await appApi(id, 'DELETE', '/addresses/' + x.id); reload() } }, t('Release'))))))
      : h('p', { class: 'muted' }, t('No claimed addresses. This app’s @') + a.base_domain + t(' accounts also count as send addresses.')),
  ]
  return [
    ...(baseAccess ? addressesSection : []),
    ...(on('mailboxes') ? accountsSection : []),
    ...(on('custom_domains') ? domainsSection : []),
    ...(on('webhooks') ? webhooksSection : []),
  ]
}

async function pageDomain(appId, domainId) {
  await apps()
  const { domain: d, records } = await appApi(appId, 'GET', '/domains/' + domainId)
  const checks = h('div')
  const mark = (ok) => ok ? badge('tamam', 's-active') : badge(t('none'), 's-bounced')
  $main.replaceChildren(
    h('p', {}, h('a', { href: '#/apps/' + appId }, '← ' + appSlug(appId))),
    h('h1', {}, d.domain + ' ', badge(d.status === 'verified' ? t('verified') : 'bekliyor', d.status === 'verified' ? 's-active' : 's-queued')),
    h('p', { class: 'muted' }, t('Add these records to the domain’s DNS, then press “Check DNS”. The TXT record is enough for verification; the others are for deliverability.')),
    table([t('Type'), t('Name'), t('Value')], records.map((r) => h('tr', {},
      h('td', {}, r.type), h('td', { class: 'mono' }, r.name + (r.optional ? t(' (optional)') : '')), h('td', { class: 'mono wrap' }, (r.priority ? r.priority + ' ' : '') + r.value)))),
    h('div', { class: 'row more' },
      h('button', { onclick: async () => {
        checks.replaceChildren(h('p', { class: 'muted' }, t('Checking DNS…')))
        const r = await appApi(appId, 'POST', '/domains/' + domainId + '/verify').catch((e) => { checks.replaceChildren(); throw e })
        checks.replaceChildren(table([t('Verification'), 'MX', 'SPF', 'DKIM', 'DMARC'], [h('tr', {},
          h('td', {}, mark(r.checks.verification)), h('td', {}, mark(r.checks.mx)), h('td', {}, mark(r.checks.spf)),
          h('td', {}, mark(r.checks.dkim)), h('td', {}, mark(r.checks.dmarc)))]))
        if (r.domain.status === 'verified' && d.status !== 'verified') toast(d.domain + t(' verified'))
      } }, t('Check DNS')),
      h('button', { class: 'danger', onclick: async () => {
        if (!confirm(d.domain + t(' will be removed. Continue?'))) return
        await appApi(appId, 'DELETE', '/domains/' + domainId)
        location.hash = '#/apps/' + appId
      } }, t('Remove'))),
    checks,
  )
}

/** Admin only: the account's own quota in GB; empty follows the app default. */
function quotaForm(appId, a, reload) {
  const input = h('input', { type: 'number', min: 0.001, step: 'any', placeholder: t('default'), value: a.quota.quota_bytes ? a.quota.quota_bytes / GB : '' })
  return h('form', { class: 'filters card', onsubmit: async (e) => {
    e.preventDefault()
    await api('PUT', '/apps/' + appId + '/accounts/' + a.id + '/quota', { quota_bytes: gbBytes(input.value) })
    toast(t('Quota saved')); reload()
  } }, h('label', {}, t('Account quota (GB)'), input), h('button', {}, t('Save')))
}

/** Out-of-office reply and filter rules (JSON) of an account. */
async function automationCards(appId, accId) {
  const [{ vacation: v }, { rules }] = await Promise.all([
    appApi(appId, 'GET', '/accounts/' + accId + '/vacation'), appApi(appId, 'GET', '/accounts/' + accId + '/rules'),
  ])
  const day = (iso) => (iso ? iso.slice(0, 10) : '')
  const on = h('input', { type: 'checkbox', checked: v.enabled })
  const subject = h('input', { value: v.subject || '', placeholder: t('Auto: <subject>'), size: 30 })
  const from = h('input', { type: 'date', value: day(v.from_date) })
  const to = h('input', { type: 'date', value: day(v.to_date) })
  const text = h('textarea', { rows: 3, cols: 60, placeholder: t('I am away right now and will reply when I am back.') })
  text.value = v.text_body || ''
  const vacation = h('form', { class: 'card', onsubmit: async (e) => {
    e.preventDefault()
    await appApi(appId, 'PUT', '/accounts/' + accId + '/vacation', {
      enabled: on.checked, subject: subject.value.trim() || null, text_body: text.value || null,
      from_date: from.value ? from.value + 'T00:00:00Z' : null, to_date: to.value ? to.value + 'T00:00:00Z' : null,
    })
    toast(t('Auto-reply saved'))
  } }, h('h2', {}, t('Auto-reply (vacation)')),
    h('div', { class: 'row' }, h('label', { class: 'row' }, on, t('on')), h('label', {}, t('Subject'), subject), h('label', {}, t('Start'), from), h('label', {}, t('End'), to)),
    h('label', {}, t('Text'), text), h('button', {}, t('Save')))
  const json = h('textarea', { rows: 8, cols: 80, class: 'mono', spellcheck: false })
  json.value = JSON.stringify(rules, null, 2)
  const rulesCard = h('form', { class: 'card', onsubmit: async (e) => {
    e.preventDefault()
    let parsed
    try { parsed = JSON.parse(json.value || '[]') } catch { return toast(t('Invalid JSON')) }
    const r = await appApi(appId, 'PUT', '/accounts/' + accId + '/rules', { rules: parsed })
    json.value = JSON.stringify(r.rules, null, 2)
    toast(t('Rules saved'))
  } }, h('h2', {}, t('Filter rules')),
    h('p', { class: 'muted' }, t('Applied in order. Example: [{"conditions":[{"field":"subject","op":"contains","value":"invoice"}],"actions":[{"type":"move","mailbox":"Invoices"}]}]')),
    json, h('div', {}, h('button', {}, t('Save'))))
  return [vacation, rulesCard]
}

async function pageAccount(appId, accId, params) {
  await apps()
  const [{ account: a }, { mailboxes }] = await Promise.all([
    appApi(appId, 'GET', '/accounts/' + accId), appApi(appId, 'GET', '/accounts/' + accId + '/mailboxes'),
  ])
  const box = params.get('mailbox') || (mailboxes.find((m) => m.role === 'inbox') || mailboxes[0] || {}).id
  const reload = () => pageAccount(appId, accId, params)
  const dname = h('input', { value: a.display_name || '' })
  const pw = h('input', { type: 'password', minlength: 12, autocomplete: 'new-password', placeholder: t('new password (at least 12)') })
  const fwd = h('input', { value: a.forwarding.to.join(', '), placeholder: t('address1, address2'), size: 40 })
  const keep = h('input', { type: 'checkbox', checked: a.forwarding.keep_copy })
  const delay = h('input', { type: 'number', min: 0, max: 300, value: a.send_delay_seconds ?? 0, style: 'width:5em' })
  const body = h('tbody')
  const more = h('button', { class: 'secondary more', hidden: true }, t('More'))
  let cursor = null
  const load = async () => {
    const r = await appApi(appId, 'GET', '/accounts/' + accId + '/messages' + qs({ mailbox: box, limit: 50, cursor }))
    for (const m of r.messages) {
      const unread = !(m.keywords || []).includes('$seen')
      body.append(h('tr', { class: 'click', onclick: () => { location.hash = '#/apps/' + appId + '/accounts/' + accId + '/messages/' + m.id } },
        h('td', {}, fmtTime(m.received_at)), h('td', { class: 'mono wrap' }, addrList(m.from)),
        h('td', { class: 'wrap' }, unread ? h('strong', {}, m.subject || t('(no subject)')) : (m.subject || t('(no subject)')), h('div', { class: 'muted' }, m.preview || '')),
        h('td', {}, fmtBytes(m.size), m.has_attachment ? ' 📎' : '')))
    }
    if (!body.children.length) body.append(h('tr', {}, h('td', { colspan: 4, class: 'muted' }, t('No messages.'))))
    cursor = r.next_cursor
    more.hidden = !cursor
  }
  more.onclick = load
  $main.replaceChildren(
    h('p', {}, h('a', { href: '#/apps/' + appId }, '← ' + appSlug(appId))),
    h('h1', {}, a.address),
    h('div', { id: 'secret' }),
    h('form', { class: 'filters card', onsubmit: async (e) => {
      e.preventDefault()
      const patch = { display_name: dname.value.trim() || null }
      const to = fwd.value.split(',').map((x) => x.trim()).filter(Boolean)
      patch.forwarding = to.length ? { to, keep_copy: keep.checked } : null
      if (pw.value) patch.password = pw.value
      patch.send_delay_seconds = Number(delay.value || 0)
      await appApi(appId, 'PATCH', '/accounts/' + accId, patch)
      toast(t('Saved'))
      reload()
    } },
      h('label', {}, t('Display name'), dname), h('label', {}, t('Password'), pw),
      h('label', {}, t('Forward to'), fwd), h('label', { class: 'row' }, keep, t('keep a copy')),
      h('label', {}, t('Undo send (seconds)'), delay),
      h('button', {}, t('Save')),
      h('button', { type: 'button', class: 'danger', onclick: async () => {
        if (!confirm(a.address + t(' and all its mail will be deleted. This cannot be undone. Continue?'))) return
        await appApi(appId, 'DELETE', '/accounts/' + accId)
        location.hash = '#/apps/' + appId
      } }, t('Delete account'))),
    h('p', {}, t('Usage: ') + quotaText(a.quota) + (a.quota.quota_bytes === null ? t(' (app default)') : '')),
    ...(isAdmin() ? [quotaForm(appId, a, reload)] : []),
    ...(await automationCards(appId, accId)),
    h('h2', {}, t('Folders')),
    h('div', { class: 'row' }, mailboxes.map((m) => {
      const label = m.name + ' (' + m.total + (m.unread ? ', ' + m.unread + t(' unread') : '') + ')'
      return m.id === box ? h('strong', {}, label) : h('a', { href: '#/apps/' + appId + '/accounts/' + accId + '?mailbox=' + m.id }, label)
    })),
    h('table', {}, h('thead', {}, h('tr', {}, [t('Time'), t('From'), t('Subject'), t('Size')].map((x) => h('th', {}, x)))), body),
    more,
    h('p', {}, h('a', { href: '#/logs?account_id=' + accId }, t('Logs of this account'))),
  )
  if (box) await load()
}

async function pageMessage(appId, accId, msgId) {
  await apps()
  const { message: m } = await appApi(appId, 'GET', '/accounts/' + accId + '/messages/' + msgId)
  const download = async () => {
    const res = await fetch(BASE + '/apps/' + appId + '/v1/accounts/' + accId + '/messages/' + msgId + '/raw', { credentials: 'same-origin', headers: { 'x-biramail-ui': '1' } })
    if (!res.ok) { toast(t('Download failed: ') + res.status); return }
    const url = URL.createObjectURL(await res.blob())
    const link = h('a', { href: url, download: msgId + '.eml' })
    document.body.append(link); link.click(); link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 10000)
  }
  const row = (k, v) => v ? h('tr', {}, h('th', {}, k), h('td', { class: 'mono wrap' }, v)) : ''
  $main.replaceChildren(
    h('p', {}, h('a', { href: '#/apps/' + appId + '/accounts/' + accId }, t('← back to the account'))),
    h('h1', {}, m.subject || t('(no subject)')),
    h('table', {}, h('tbody', {},
      row(t('From'), addrList(m.from)), row(t('To'), addrList(m.to)), row('Cc', addrList(m.cc)), row('Bcc', addrList(m.bcc)),
      row(t('Reply-To'), addrList(m.reply_to)), row(t('Date'), fmtTime(m.sent_at || m.received_at)), row(t('Received'), fmtTime(m.received_at)),
      row('Message-ID', m.message_id), row(t('Labels'), (m.keywords || []).join(' ')), row(t('Size'), fmtBytes(m.size)))),
    h('div', { class: 'row more' }, h('button', { class: 'secondary', onclick: download }, t('Download raw message (.eml)')),
      h('button', { class: 'danger', onclick: async () => {
        if (!confirm(t('Delete this message?'))) return
        await appApi(appId, 'DELETE', '/accounts/' + accId + '/messages/' + msgId)
        location.hash = '#/apps/' + appId + '/accounts/' + accId
      } }, t('Delete'))),
    m.attachments.length ? h('div', {}, h('h2', {}, t('Attachments')), table([t('File'), t('Type'), t('Size')], m.attachments.map((x) => h('tr', {},
      h('td', {}, x.filename || t('(unnamed)')), h('td', { class: 'mono' }, x.content_type), h('td', {}, fmtBytes(x.size)))))) : '',
    h('h2', {}, t('Content')),
    h('div', { class: 'card' }, h('pre', {}, m.text || (m.html ? t('(HTML body only; not shown for safety. Download the raw message.)') : t('(empty)')))),
  )
}

async function pageWebhook(appId, whId) {
  await apps()
  const [{ webhook: w }, { deliveries }] = await Promise.all([
    appApi(appId, 'GET', '/webhooks/' + whId), appApi(appId, 'GET', '/webhooks/' + whId + '/deliveries?limit=100'),
  ])
  $main.replaceChildren(
    h('p', {}, h('a', { href: '#/apps/' + appId }, '← ' + appSlug(appId))),
    h('h1', {}, t('Webhook deliveries')),
    h('p', { class: 'mono' }, w.url, ' ', w.enabled ? badge(t('on'), 's-active') : badge(t('off'), 's-canceled')),
    h('div', { class: 'row' }, h('button', { class: 'secondary', onclick: async () => {
      if (!confirm(t('Rotate the signing secret? The old one stops working at once.'))) return
      const r = await appApi(appId, 'POST', '/webhooks/' + whId + '/rotate-secret')
      showSecret(t('New signing secret'), r.secret)
    } }, t('Rotate signing secret'))),
    h('div', { id: 'secret' }),
    deliveries.length
      ? table([t('Time'), t('Event'), t('Status'), t('Attempt'), t('Last response')], deliveries.map((d) => {
        const payload = h('pre', { class: 'mono', hidden: true }, JSON.stringify(d.payload, null, 1))
        return h('tr', { class: 'click', onclick: () => { payload.hidden = !payload.hidden } },
          h('td', {}, fmtTime(d.created_at)), h('td', {}, d.event_type),
          h('td', {}, badge(d.status, d.status === 'delivered' ? 's-delivered' : d.status === 'failed' ? 's-bounced' : 's-queued'),
            d.next_attempt_at ? h('div', { class: 'muted' }, t('next: ') + fmtTime(d.next_attempt_at)) : ''),
          h('td', {}, d.attempts),
          h('td', { class: 'mono wrap' }, (d.last_status_code ? 'HTTP ' + d.last_status_code + ' ' : '') + (d.last_error || ''), payload))
      }))
      : h('p', { class: 'muted' }, t('No deliveries yet.')),
  )
}

// ---------------------------------------------------------------- setup wizard

const WIZARD_STEPS = [t('App'), t('Addresses and domains'), t('Limits and features'), 'Webhook', t('Summary')]
const wizard = { step: 0, data: null, options: null, result: null }

function copyBox(label, text) {
  return h('div', { class: 'copy' },
    h('div', { class: 'row' }, h('strong', {}, label),
      h('button', { class: 'secondary', type: 'button', onclick: async () => { await navigator.clipboard.writeText(text); toast(t('Copied')) } }, t('Copy'))),
    h('pre', { class: 'mono' }, text))
}

const slugify = (s) => s.toLowerCase().replace(/ı/g, 'i').replace(/ğ/g, 'g').replace(/ü/g, 'u').replace(/ş/g, 's').replace(/ö/g, 'o').replace(/ç/g, 'c')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').replace(/^[^a-z]+/, '').slice(0, 32)

async function pageSetup() {
  if (!wizard.options) wizard.options = await api('GET', '/setup/options')
  if (!wizard.data) {
    const cap = wizard.options.ceilings
    wizard.data = { name: '', slug: '', base_addresses: [], custom_domains: [], features: Object.fromEntries(wizard.options.features.map((f) => [f, !cap || cap.features[f]])),
      daily_send_limit: wizard.options.defaults.daily_send_limit, max_accounts: wizard.options.defaults.max_accounts, webhook_url: '', webhook_events: ['email.delivered', 'email.bounced', 'email.received'] }
  }
  if (wizard.result) return renderSetupResult(wizard.result)
  const d = wizard.data
  const base = wizard.options.base_domain
  const cap = wizard.options.ceilings
  const steps = h('ol', { class: 'steps' }, WIZARD_STEPS.map((s, i) => h('li', { class: i === wizard.step ? 'active' : i < wizard.step ? 'done' : '' }, s)))
  const body = h('div', { class: 'card' })
  const go = (n) => { wizard.step = n; pageSetup() }
  const nav = (next, label) => h('div', { class: 'row more' },
    wizard.step > 0 ? h('button', { type: 'button', class: 'secondary', onclick: () => go(wizard.step - 1) }, t('Back')) : '',
    h('button', { type: 'submit' }, label || t('Next')),
    h('button', { type: 'button', class: 'link', onclick: () => { wizard.data = null; wizard.step = 0; location.hash = '#/apps' } }, t('Cancel')))

  if (wizard.step === 0) {
    const name = h('input', { value: d.name, required: true, placeholder: t('E.g. Shop') })
    const slug = h('input', { value: d.slug, required: true, placeholder: 'shop' })
    const status = h('div', { class: 'muted' })
    let edited = Boolean(d.slug)
    let timer = null
    const check = () => { clearTimeout(timer); timer = setTimeout(async () => {
      if (!slug.value) { status.textContent = ''; return }
      const r = await api('GET', '/setup/slug?slug=' + encodeURIComponent(slug.value))
      status.replaceChildren(!r.valid ? h('span', { class: 'error' }, r.message || t('Invalid slug'))
        : r.available ? h('span', {}, t('Available. Primary address: '), h('span', { class: 'mono' }, '…@' + r.mail_domain))
        : h('span', { class: 'error' }, t('This slug is taken')))
    }, 250) }
    name.addEventListener('input', () => { if (!edited) { slug.value = slugify(name.value); check() } })
    slug.addEventListener('input', () => { edited = true; check() })
    body.append(h('form', { onsubmit: async (e) => {
      e.preventDefault()
      const r = await api('GET', '/setup/slug?slug=' + encodeURIComponent(slug.value))
      if (!r.valid || !r.available) { toast(r.valid ? t('This slug is taken') : (r.message || t('Invalid slug'))); return }
      d.name = name.value.trim(); d.slug = slug.value; go(1)
    } }, h('h2', {}, t('App details')),
      h('div', { class: 'row' }, h('label', {}, t('Name'), name), h('label', {}, t('Slug (cannot change)'), slug)), status, nav()))
    if (d.slug) check()
  } else if (wizard.step === 1) {
    const addrs = h('input', { value: d.base_addresses.join(', '), placeholder: t('noreply, support'), size: 40 })
    const addrStatus = h('div', { class: 'muted' })
    let timer = null
    const parseList = (v) => v.split(/[\\s,]+/).map((x) => x.trim().toLowerCase()).filter(Boolean)
    const checkAddrs = () => { clearTimeout(timer); timer = setTimeout(async () => {
      const list = parseList(addrs.value)
      const res = await Promise.all(list.map((l) => api('GET', '/setup/address?local_part=' + encodeURIComponent(l), undefined, true).catch(() => ({ address: l, invalid: true }))))
      addrStatus.replaceChildren(...res.map((r) => h('div', {}, h('span', { class: 'mono' }, r.address + ' '),
        r.invalid ? badge(t('invalid'), 's-bounced') : r.available ? badge(t('available'), 's-active') : badge(t('taken'), 's-bounced'))))
    }, 300) }
    addrs.addEventListener('input', checkAddrs)
    const domains = h('textarea', { rows: 3, cols: 40, placeholder: t('example.com (one domain per line)') })
    domains.value = d.custom_domains.join('\\n')
    body.append(h('form', { onsubmit: (e) => {
      e.preventDefault()
      d.base_addresses = parseList(addrs.value)
      d.custom_domains = domains.value.split(/\\s+/).map((x) => x.trim().toLowerCase()).filter(Boolean)
      if (d.custom_domains.length) d.features.custom_domains = true
      go(2)
    } }, h('h2', {}, t('Extra addresses and domains (optional)')),
      h('p', { class: 'muted' }, t('The app always gets the '), h('span', { class: 'mono' }, d.slug + '.' + base), t(' domain.')),
      !cap || cap.base_domain_access ? h('label', {}, '@' + base + t(' send addresses (comma separated)'), addrs) : '',
      !cap || cap.base_domain_access ? addrStatus : '',
      !cap || cap.features.custom_domains ? h('label', { class: 'more' }, t('Own domains'), domains) : '',
      !cap || cap.features.custom_domains ? h('p', { class: 'muted' }, t('DNS records for own domains are shown after setup; setup finishes even before they are verified.')) : '',
      nav()))
    if (d.base_addresses.length) checkAddrs()
  } else if (wizard.step === 2) {
    const boxes = wizard.options.features.map((f) => { const b = h('input', { type: 'checkbox', name: f, disabled: cap && !cap.features[f] }); b.checked = d.features[f] !== false; return b })
    const limit = h('input', { type: 'number', min: 0, max: cap ? cap.max_daily_send_limit : undefined, value: d.daily_send_limit })
    const maxCap = cap ? cap.max_accounts : null
    const max = h('input', { type: 'number', min: 0, max: maxCap ?? undefined, required: maxCap !== null, placeholder: maxCap === null ? t('unlimited') : t('at most ') + maxCap, value: d.max_accounts ?? '' })
    body.append(h('form', { onsubmit: (e) => {
      e.preventDefault()
      for (const b of boxes) d.features[b.name] = b.checked
      d.daily_send_limit = Number(limit.value); d.max_accounts = max.value === '' ? null : Number(max.value)
      go(d.features.webhooks ? 3 : 4)
    } }, h('h2', {}, t('Limits and features')),
      h('div', { class: 'row' }, ...boxes.map((b) => h('label', { class: 'row' }, b, ' ' + (FEATURE_LABELS[b.name] || b.name)))),
      h('div', { class: 'row more' }, h('label', {}, t('Daily send limit'), limit), h('label', {}, t('Max accounts'), max)),
      h('p', { class: 'muted' }, t('Sending is always on.') + (cap ? t(' Grey options are not included in your invite; limits are your invite’s caps.') : '')), nav()))
  } else if (wizard.step === 3) {
    const url = h('input', { type: 'url', value: d.webhook_url, placeholder: t('https://… (optional)'), size: 50 })
    const chosen = new Set(d.webhook_events)
    const evs = h('div', { class: 'row' }, wizard.options.webhook_events.map((ev) => h('label', { class: 'row' }, h('input', { type: 'checkbox', checked: chosen.has(ev), onchange: (e) => { if (e.target.checked) chosen.add(ev); else chosen.delete(ev) } }), ev)))
    body.append(h('form', { onsubmit: (e) => { e.preventDefault(); d.webhook_url = url.value.trim(); d.webhook_events = [...chosen]; go(4) } },
      h('h2', {}, t('Webhook (optional)')), h('label', {}, 'URL', url), h('div', { class: 'more' }, evs), nav()))
  } else {
    const on = wizard.options.features.filter((f) => d.features[f])
    const row = (k, v) => h('tr', {}, h('th', {}, k), h('td', {}, v))
    body.append(h('form', { onsubmit: async (e) => {
      e.preventDefault()
      const payload = { slug: d.slug, name: d.name, features: d.features, daily_send_limit: d.daily_send_limit, max_accounts: d.max_accounts }
      if (d.base_addresses.length) payload.base_addresses = d.base_addresses
      if (d.custom_domains.length) payload.custom_domains = d.custom_domains
      if (d.features.webhooks && d.webhook_url) payload.webhook = { url: d.webhook_url, events: d.webhook_events }
      wizard.result = await api('POST', '/setup', payload)
      wizard.data = null; wizard.step = 0; appsCache = null
      pageSetup()
    } }, h('h2', {}, t('Summary')),
      table(['', ''], [
        row(t('App'), d.name + ' (' + d.slug + ')'),
        row(t('Primary domain'), d.slug + '.' + base),
        row('@' + base + t(' addresses'), d.base_addresses.join(', ') || '-'),
        row(t('Own domains'), d.custom_domains.join(', ') || '-'),
        row(t('Features'), on.map((f) => FEATURE_LABELS[f] || f).join(', ') || '-'),
        row(t('Daily limit'), d.daily_send_limit),
        row(t('Max accounts'), d.max_accounts ?? t('unlimited')),
        row('Webhook', d.features.webhooks && d.webhook_url ? d.webhook_url : '-'),
      ]), nav(null, t('Set up'))))
  }
  $main.replaceChildren(h('h1', {}, t('Set up a new app')), steps, body)
}

function renderSetupResult(r) {
  const g = r.guide
  const done = () => { wizard.result = null; location.hash = '#/apps/' + r.app.id }
  $main.replaceChildren(
    h('h1', {}, r.app.name + t(' is ready '), h('span', { class: 'muted mono' }, r.app.mail_domain)),
    h('div', { class: 'secret' }, t('The API key is shown only now. Save it before leaving this page.')),
    h('h2', {}, t('API key and .env')),
    copyBox('.env', g.env),
    r.webhook ? copyBox(t('Webhook signing secret (BIRAMAIL_WEBHOOK_SECRET)'), r.webhook.secret) : '',
    h('h2', {}, t('Add it to your code')),
    h('p', { class: 'muted' }, t('The API is Resend compatible. The examples send from '), h('span', { class: 'mono' }, g.from), t('. Details: '), h('a', { href: g.docs_url, target: '_blank', rel: 'noopener' }, 'Dev Guide'), '.'),
    copyBox('TypeScript SDK (' + SDK_PACKAGE + ')', g.snippets.typescript),
    copyBox('fetch', g.snippets.fetch),
    copyBox('curl', g.snippets.curl),
    h('h2', {}, t('Set up with AI (MCP)')),
    h('p', { class: 'muted' }, t('MCP URL: '), h('span', { class: 'mono' }, g.mcp.url), t('. For Claude Code:')),
    copyBox('Claude Code', g.mcp.claude_code),
    r.domains.length ? h('h2', {}, t('DNS records of your own domains')) : '',
    ...r.domains.map((x) => h('div', { class: 'more' },
      h('strong', {}, x.domain.domain + ' '), h('a', { href: '#/apps/' + r.app.id + '/domains/' + x.domain.id, onclick: () => { wizard.result = null } }, t('verify →')),
      table([t('Type'), t('Name'), t('Value')], x.records.map((rec) => h('tr', {}, h('td', {}, rec.type), h('td', { class: 'mono' }, rec.name + (rec.optional ? t(' (optional)') : '')), h('td', { class: 'mono wrap' }, (rec.priority ? rec.priority + ' ' : '') + rec.value)))))),
    h('div', { class: 'row more' }, h('button', { onclick: done }, t('Saved it, go to the app'))),
  )
}

// ---------------------------------------------------------------- developer passes (admin)

function passFields(p) {
  const f = {
    note: h('input', { value: p?.note || '', placeholder: t('Who is it for?'), size: 30 }),
    max_apps: h('input', { type: 'number', min: 1, max: 100, value: p?.max_apps ?? 1 }),
    max_daily_send_limit: h('input', { type: 'number', min: 0, value: p?.max_daily_send_limit ?? 200 }),
    max_accounts: h('input', { type: 'number', min: 0, placeholder: t('unlimited'), value: p?.max_accounts ?? '' }),
    base: h('input', { type: 'checkbox' }),
    expires: h('input', { type: 'date', value: p?.expires_at ? p.expires_at.slice(0, 10) : '' }),
    boxes: Object.keys(FEATURE_LABELS).map((k) => { const b = h('input', { type: 'checkbox', name: k }); b.checked = p ? Boolean(p.features[k]) : true; return b }),
  }
  f.base.checked = Boolean(p?.base_domain_access)
  f.body = () => ({
    note: f.note.value.trim() || null,
    max_apps: Number(f.max_apps.value),
    max_daily_send_limit: Number(f.max_daily_send_limit.value),
    max_accounts: f.max_accounts.value === '' ? null : Number(f.max_accounts.value),
    base_domain_access: f.base.checked,
    expires_at: f.expires.value ? new Date(f.expires.value + 'T23:59:59').toISOString() : null,
    features: Object.fromEntries(f.boxes.map((b) => [b.name, b.checked])),
  })
  f.view = () => [
    h('div', { class: 'row' }, h('label', {}, t('Note'), f.note), h('label', {}, t('Max apps'), f.max_apps),
      h('label', {}, t('Daily limit cap'), f.max_daily_send_limit), h('label', {}, t('Account cap (per app)'), f.max_accounts),
      h('label', {}, t('Expires'), f.expires)),
    h('div', { class: 'row more' }, h('label', { class: 'row' }, f.base, ' @' + (appsCache?.[0]?.base_domain || t('base domain')) + t(' addresses'))),
    h('div', { class: 'row more' }, h('span', { class: 'muted' }, t('Allowed features:')), ...f.boxes.map((b) => h('label', { class: 'row' }, b, ' ' + FEATURE_LABELS[b.name]))),
  ]
  return f
}

const passStatus = (p) => p.status === 'revoked' ? badge(t('revoked'), 's-canceled')
  : p.status === 'suspended' ? badge(t('suspended'), 's-suspended')
  : !p.usable ? badge(t('expired'), 's-suspended') : badge(t('active'), 's-active')

async function pagePasses() {
  await apps()
  const { passes } = await api('GET', '/passes')
  const f = passFields(null)
  $main.replaceChildren(
    h('h1', {}, t('Developer invites')),
    h('p', { class: 'muted' }, t('Whoever gets an invite code sets up their own apps at /console within these limits. The code is bound to their email at first sign-in.')),
    h('form', { class: 'card', onsubmit: async (e) => {
      e.preventDefault()
      const r = await api('POST', '/passes', f.body())
      await pagePasses()
      showSecret(t('Invite code (shown once)'), r.code, 'secret-pass')
    } }, h('h2', {}, t('New invite')), ...f.view(), h('div', { class: 'row more' }, h('button', {}, t('Create')))),
    h('div', { id: 'secret-pass', class: 'more' }),
    h('h2', {}, t('Invites')),
    passes.length
      ? table([t('Code'), t('Note'), t('Email'), t('Status'), t('App'), t('End'), t('Last sign-in')], passes.map((p) => h('tr', { class: 'click', onclick: () => { location.hash = '#/passes/' + p.id } },
        h('td', { class: 'mono' }, p.code_hint + '…'), h('td', {}, p.note || ''), h('td', { class: 'mono' }, p.email || h('span', { class: 'muted' }, t('not used'))),
        h('td', {}, passStatus(p)), h('td', {}, p.apps + '/' + p.max_apps), h('td', {}, fmtTime(p.expires_at)), h('td', {}, fmtTime(p.last_login_at)))))
      : h('p', { class: 'muted' }, t('No invites yet.')),
  )
}

async function pagePass(id) {
  await apps()
  const { pass: p, apps: list } = await api('GET', '/passes/' + id)
  const f = passFields(p)
  const reload = () => pagePass(id)
  const setStatus = async (status, ask) => { if (ask && !confirm(ask)) return; await api('PATCH', '/passes/' + id, { status }); appsCache = null; reload() }
  $main.replaceChildren(
    h('p', {}, h('a', { href: '#/passes' }, t('← Invites'))),
    h('h1', {}, (p.note || p.code_hint + '…') + ' ', passStatus(p)),
    h('div', { class: 'row card' },
      h('span', {}, t('Email: '), h('span', { class: 'mono' }, p.email || t('not bound yet'))),
      h('span', { class: 'muted' }, t('Created ') + fmtTime(p.created_at)),
      p.status === 'active'
        ? h('button', { class: 'secondary', onclick: () => setStatus('suspended', t('Suspend this invite? Its apps are suspended too.')) }, t('Suspend'))
        : p.status === 'suspended' ? h('button', { class: 'secondary', onclick: () => setStatus('active') }, t('Activate')) : '',
      p.status !== 'revoked' ? h('button', { class: 'danger', onclick: () => setStatus('revoked', t('Revoke this invite? Its apps are suspended, their data stays.')) }, t('Revoke')) : '',
    ),
    h('form', { class: 'card more', onsubmit: async (e) => {
      e.preventDefault()
      await api('PATCH', '/passes/' + id, f.body())
      toast(t('Saved. App values above the cap were lowered to it.')); appsCache = null; reload()
    } }, h('h2', {}, t('Limits')), ...f.view(), h('div', { class: 'row more' }, h('button', {}, t('Save')))),
    h('h2', {}, t('Its apps')),
    list.length
      ? table(['Slug', t('Name'), t('Domain'), t('Status'), t('Daily limit')], list.map((a) => h('tr', { class: 'click', onclick: () => { location.hash = '#/apps/' + a.id } },
        h('td', {}, a.slug), h('td', {}, a.name), h('td', { class: 'mono' }, a.mail_domain),
        h('td', {}, badge(a.status, 's-' + a.status)), h('td', {}, a.daily_send_limit))))
      : h('p', { class: 'muted' }, t('No apps yet.')),
  )
}

// ---------------------------------------------------------------- MCP

async function pageMcp() {
  const url = location.origin + '/mcp'
  const parts = [
    h('h1', {}, t('MCP (AI clients)')),
    h('p', { class: 'muted' }, t('Claude and similar clients connect to this URL. The tools can do what this panel can do, nothing more.')),
    copyBox(t('MCP URL'), url),
    h('h2', {}, t('claude.ai, Claude Desktop and mobile')),
    h('p', {}, t('Settings > Connectors > Add custom connector: name ') + BRAND + t(', URL the MCP URL above. Connecting opens this panel’s sign-in; sign in and choose the access (everything or one app). No key needed.')),
    h('h2', {}, 'Claude Code'),
    h('p', { class: 'muted' }, t('Connects with the same OAuth sign-in (after the command, choose Authenticate for ') + PRODUCT + t(' in /mcp). To connect with a key instead, use the option below.')),
    copyBox('Claude Code (OAuth)', 'claude mcp add --transport http ' + PRODUCT + ' ' + url),
  ]
  if (isAdmin()) {
    parts.push(
      h('p', {}, t('With a key: ADMIN_TOKEN as administrator, or an app’s API key for work on that app’s code.')),
      copyBox(t('Claude Code (key)'), 'claude mcp add --transport http ' + PRODUCT + '-admin ' + url + ' --header "Authorization: Bearer $BIRAMAIL_ADMIN_TOKEN"'),
    )
  } else {
    const { tokens } = await api('GET', '/tokens')
    const name = h('input', { placeholder: t('E.g. claude-code'), required: true })
    parts.push(
      h('h2', {}, t('Keys')),
      h('form', { class: 'filters', onsubmit: async (e) => {
        e.preventDefault()
        const r = await api('POST', '/tokens', { name: name.value.trim() })
        await pageMcp()
        document.getElementById('mcp-new').replaceChildren(
          h('div', { class: 'secret' }, t('The key is shown only now.')),
          copyBox(t('Claude Code (key)'), 'claude mcp add --transport http ' + PRODUCT + ' ' + url + ' --header "Authorization: Bearer ' + r.token.token + '"'))
      } }, h('label', {}, t('New key'), name), h('button', {}, t('Create'))),
      h('div', { id: 'mcp-new' }),
      tokens.length
        ? table([t('Name'), t('Prefix'), t('Last used'), t('Status'), ''], tokens.map((k) => h('tr', {},
          h('td', {}, k.name), h('td', { class: 'mono' }, k.prefix), h('td', {}, fmtTime(k.last_used_at)),
          h('td', {}, k.revoked_at ? badge(t('revoked'), 's-canceled') : badge(t('active'), 's-active')),
          h('td', {}, k.revoked_at ? '' : h('button', { class: 'danger', onclick: async () => { if (!confirm(k.name + t(' will be revoked. Continue?'))) return; await api('DELETE', '/tokens/' + k.id); pageMcp() } }, t('Revoke'))))))
        : h('p', { class: 'muted' }, t('No keys yet.')),
    )
  }
  const { grants } = await api('GET', '/oauth/grants')
  parts.push(
    h('h2', {}, t('Connected clients (OAuth)')),
    grants.length
      ? table([t('Client'), t('Redirect URL'), t('Access'), t('Last used'), ''], grants.map((g) => h('tr', {},
        h('td', {}, g.client_name || g.client_id), h('td', { class: 'mono' }, g.redirect_host || ''),
        h('td', {}, g.app_id ? t('single app') : g.role === 'admin' ? t('administrator') : t('all apps')),
        h('td', {}, fmtTime(g.last_used_at)),
        h('td', {}, h('button', { class: 'danger', onclick: async () => { if (!confirm(t('Disconnect this client?'))) return; await api('DELETE', '/oauth/grants/' + g.id); pageMcp() } }, t('Disconnect'))))))
      : h('p', { class: 'muted' }, t('No connected clients yet.')),
  )
  $main.replaceChildren(...parts)
}

// ---------------------------------------------------------------- router

async function route() {
  clearInterval(liveTimer); liveTimer = null
  const [path, query] = (location.hash.slice(1) || '/').split('?')
  const params = new URLSearchParams(query || '')
  const parts = path.split('/').filter(Boolean)
  for (const a of document.querySelectorAll('#nav a')) {
    const target = a.getAttribute('href').slice(2)
    a.classList.toggle('active', target === (parts[0] || ''))
  }
  $main.replaceChildren(h('p', { class: 'muted' }, t('Loading…')))
  const adminOnly = ['', 'accounts', 'outbound', 'suppressions', 'passes']
  if (!isAdmin() && adminOnly.includes(parts[0] || '') && !(parts[0] === 'apps')) { location.hash = '#/apps'; return }
  try {
    if (parts[0] === 'mcp') await pageMcp()
    else if (parts[0] === 'passes' && parts[1]) await pagePass(parts[1])
    else if (parts[0] === 'passes') await pagePasses()
    else if (parts[0] === 'apps' && parts[2] === 'accounts' && parts[4] === 'messages' && parts[5]) await pageMessage(parts[1], parts[3], parts[5])
    else if (parts[0] === 'apps' && parts[2] === 'accounts' && parts[3]) await pageAccount(parts[1], parts[3], params)
    else if (parts[0] === 'apps' && parts[2] === 'domains' && parts[3]) await pageDomain(parts[1], parts[3])
    else if (parts[0] === 'apps' && parts[2] === 'webhooks' && parts[3]) await pageWebhook(parts[1], parts[3])
    else if (parts[0] === 'apps' && parts[1]) await pageApp(parts[1])
    else if (parts[0] === 'setup') await pageSetup()
    else if (parts[0] === 'apps') await pageApps()
    else if (parts[0] === 'accounts') await pageAccounts(params)
    else if (parts[0] === 'outbound') await pageOutbound(params)
    else if (parts[0] === 'suppressions') await pageSuppressions(params)
    else if (parts[0] === 'logs') await pageLogs(params)
    else await pageOverview()
  } catch (err) {
    $main.replaceChildren(h('p', { class: 'error' }, t('Could not load: ') + err.message))
  }
}
async function init() {
  const res = await fetch('/console/whoami', { credentials: 'same-origin' })
  if (!res.ok) { location.href = '/console/login'; return }
  ROLE = (await res.json()).role
  if (!isAdmin()) {
    BASE = '/console/api'
    ME = await api('GET', '/me')
    for (const a of document.querySelectorAll('#nav a[data-admin]')) a.remove()
  }
  window.addEventListener('hashchange', route)
  route()
}
init()
`
