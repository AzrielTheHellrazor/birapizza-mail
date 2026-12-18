import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { applyCloudflare, installRecords, zoneFile } from '../src/cli/dns.js'
import { type DoctorNet, runDoctor } from '../src/cli/doctor.js'
import { parseEnv, readEnvFile } from '../src/cli/env-file.js'
import { main } from '../src/cli/index.js'
import { buildInstallFiles, resolveAnswers, SetupError } from '../src/cli/plan.js'
import { copyTemplates } from '../src/cli/setup.js'
import { loadConfig } from '../src/config.js'

const empty = () => ({ compose: new Map(), app: new Map(), db: new Map() })

describe('setup plan', () => {
  it('derives host names and writes a config the service accepts', () => {
    const r = resolveAnswers({ domain: 'Example.com', publicIps: ['203.0.113.7'] })
    expect(r).toMatchObject({
      domain: 'example.com',
      mailHost: 'mail.example.com',
      apiHost: 'api.example.com',
      acmeEmail: 'postmaster@example.com',
      proxy: 'caddy',
    })
    const files = buildInstallFiles(r, empty(), new Date('2027-01-02T00:00:00Z'))
    const app = parseEnv(files.app)
    const compose = parseEnv(files.compose)
    expect(compose.get('COMPOSE_FILE')).toBe('docker-compose.yml:compose.caddy.yml')
    expect(app.get('WARMUP_START')).toBe('2027-01-02')
    expect(app.get('OUTBOUND_IPS')).toBe('203.0.113.7')
    expect(app.get('SMTP_TLS_CERT_FILE')).toBe('/var/lib/biramail-certs/mail.example.com/cert.pem')
    const cfg = loadConfig(Object.fromEntries(app))
    expect(cfg.MAIL_BASE_DOMAIN).toBe('example.com')
    expect(cfg.PUBLIC_API_URL).toBe('https://api.example.com')
    expect(cfg.IMAPS_PORT).toBe(2993)
    expect(app.get('DATABASE_URL')).toContain(parseEnv(files.db).get('POSTGRES_PASSWORD'))
  })

  it('keeps secrets and hand-added settings on a re-run', () => {
    const r = resolveAnswers({ domain: 'example.com', proxy: 'traefik', traefikAcmeDir: '/srv/t' })
    const first = buildInstallFiles(r, empty())
    const app = parseEnv(first.app)
    app.set('LOG_LEVEL', 'debug')
    const again = buildInstallFiles(r, {
      compose: parseEnv(first.compose),
      app,
      db: parseEnv(first.db),
    })
    const app2 = parseEnv(again.app)
    expect(app2.get('ADMIN_TOKEN')).toBe(app.get('ADMIN_TOKEN'))
    expect(app2.get('DATABASE_URL')).toBe(app.get('DATABASE_URL'))
    expect(app2.get('LOG_LEVEL')).toBe('debug')
    expect(parseEnv(again.compose).get('COMPOSE_FILE')).toBe(
      'docker-compose.yml:compose.traefik.yml',
    )
    expect(parseEnv(again.compose).get('TRAEFIK_ACME_DIR')).toBe('/srv/t')
  })

  it('reports every bad answer at once', () => {
    try {
      resolveAnswers({ domain: 'nope', acmeEmail: 'x', proxy: 'nginx' as never })
      expect.unreachable()
    } catch (e) {
      expect(e).toBeInstanceOf(SetupError)
      expect((e as SetupError).problems).toHaveLength(3)
    }
  })
})

describe('dns', () => {
  const input = {
    domain: 'example.com',
    mailHost: 'mail.example.com',
    apiHost: 'api.example.com',
    ips: ['203.0.113.7', '2001:db8::7'],
    dkim: {
      name: 'bm202701._domainkey.example.com',
      value: `v=DKIM1; k=rsa; p=${'A'.repeat(400)}`,
    },
  }

  it('lists the records and renders a zone file', () => {
    const records = installRecords(input)
    const types = records.map((r) => `${r.type} ${r.name}`)
    expect(types).toContain('A mail.example.com')
    expect(types).toContain('AAAA api.example.com')
    expect(types).toContain('MX example.com')
    expect(types).toContain('MX *.example.com')
    expect(types).toContain('TXT bm202701._domainkey.example.com')
    const zone = zoneFile(records)
    expect(zone).toContain('example.com.\t3600\tIN\tMX\t10 mail.example.com.')
    // Long DKIM values are split into 255-byte strings.
    expect(zone).toMatch(/_domainkey\.example\.com\.\t3600\tIN\tTXT\t"v=DKIM1[^"]{248}" "A+"/)
  })

  it('creates, keeps and replaces records on Cloudflare', async () => {
    const calls: { method: string; path: string; body?: unknown }[] = []
    const zoneRecords: Record<string, unknown[]> = {
      'TXT example.com': [
        { id: 'spf', type: 'TXT', name: 'example.com', content: '"v=spf1 include:old ~all"' },
        { id: 'site', type: 'TXT', name: 'example.com', content: 'google-site-verification=x' },
      ],
      'MX example.com': [
        { id: 'mx', type: 'MX', name: 'example.com', content: 'mail.example.com', priority: 10 },
      ],
    }
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url))
      const path = u.pathname.replace('/client/v4', '')
      const method = init?.method ?? 'GET'
      calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined })
      let result: unknown = { id: `new${calls.length}` }
      if (path === '/zones') result = [{ id: 'z1', name: 'example.com' }]
      else if (method === 'GET')
        result = zoneRecords[`${u.searchParams.get('type')} ${u.searchParams.get('name')}`] ?? []
      return new Response(JSON.stringify({ success: true, result }))
    })
    const changes = await applyCloudflare(
      'tok',
      'example.com',
      installRecords(input),
      fetchMock as never,
    )
    const by = (type: string, name: string) =>
      changes.find((c) => c.record.type === type && c.record.name === name)?.action
    expect(by('MX', 'example.com')).toBe('unchanged')
    expect(by('TXT', 'example.com')).toBe('updated')
    expect(by('A', 'mail.example.com')).toBe('created')
    // The SPF record was replaced, the site verification TXT left alone.
    expect(calls.some((c) => c.method === 'PUT' && c.path.endsWith('/spf'))).toBe(true)
    expect(calls.some((c) => c.path.endsWith('/site') && c.method !== 'GET')).toBe(false)
    const created = calls.find((c) => c.method === 'POST')?.body as { proxied: boolean }
    expect(created.proxied).toBe(false)
  })
})

describe('doctor', () => {
  const good: DoctorNet = {
    resolveMx: async () => [{ exchange: 'mail.example.com', priority: 10 }],
    resolve4: async (n) => {
      if (n.endsWith('spamhaus.net') || n.includes('.bl') || n.includes('barracuda'))
        throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' })
      return ['203.0.113.7']
    },
    resolve6: async () => [],
    resolveTxt: async (n) =>
      n.startsWith('_dmarc')
        ? [['v=DMARC1; p=none']]
        : n.includes('_domainkey')
          ? [['v=DKIM1; k=rsa; p=AAA']]
          : [['v=spf1 mx ~all']],
    reverse: async () => ['mail.example.com'],
    tcp: async () => true,
    https: async () => ({ status: 200 }),
    tlsCert: async () => ({ authorized: true, validTo: 'Mar 1 2027' }),
  }
  const input = {
    domain: 'example.com',
    mailHost: 'mail.example.com',
    apiHost: 'api.example.com',
    ips: ['203.0.113.7'],
    dkimName: 'bm202701._domainkey.example.com',
  }

  it('passes a healthy install', async () => {
    const results = await runDoctor(input, good)
    expect(results.filter((r) => r.status !== 'ok')).toEqual([])
    expect(results.map((r) => r.id)).toContain('net.outbound25')
  })

  it('explains what to fix', async () => {
    const results = await runDoctor(input, {
      ...good,
      resolveMx: async () => [{ exchange: 'old.example.net', priority: 10 }],
      reverse: async () => ['static.7.113.0.203.clients.example.net'],
      tcp: async (host, port) => !(host.startsWith('gmail') && port === 25),
      resolveTxt: async () => [['v=spf1 mx ~all'], ['v=spf1 a ~all']],
    })
    const byId = Object.fromEntries(results.map((r) => [r.id, r]))
    expect(byId['dns.mx']).toMatchObject({ status: 'fail', detail: 'points to old.example.net' })
    expect(byId['dns.ptr.203.0.113.7']?.status).toBe('fail')
    expect(byId['net.outbound25']?.fix).toMatch(/port 25/)
    expect(byId['dns.spf']?.detail).toMatch(/2 SPF records/)
    expect(byId['dns.dkim']?.status).toBe('fail')
    expect(byId['dns.dmarc']?.status).toBe('warn')
  })
})

describe('cli', () => {
  it('sets up an install folder without questions and prints JSON', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biramail-install-'))
    const templates = join(dir, 'templates')
    mkdirSync(templates)
    writeFileSync(join(templates, 'docker-compose.yml'), 'services: {}\n')
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const say = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const code = await main([
        'setup',
        '--dir',
        dir,
        '--templates',
        templates,
        '--domain',
        'example.org',
        '--ip',
        '198.51.100.4',
        '--yes',
        '--json',
      ])
      expect(code).toBe(0)
      const result = JSON.parse(String(write.mock.calls.map((c) => c[0]).join('')))
      expect(result.ok).toBe(true)
      expect(result.panel_url).toBe('https://api.example.org/console')
      expect(result.dns.find((r: { type: string }) => r.type === 'A').value).toBe('198.51.100.4')
      expect(result.files).toContainEqual({ path: 'docker-compose.yml', status: 'written' })
      expect(result.files).toContainEqual({ path: 'Caddyfile', status: 'missing-template' })
    } finally {
      write.mockRestore()
      say.mockRestore()
    }
    expect(statSync(join(dir, 'app.env')).mode & 0o777).toBe(0o600)
    expect(readEnvFile(join(dir, 'app.env')).get('MAIL_BASE_DOMAIN')).toBe('example.org')
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toContain('*.env')
  })

  it('fails with a JSON error when the domain is missing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biramail-install-'))
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      expect(await main(['setup', '--dir', dir, '--yes', '--json', '--ip', '1.2.3.4'])).toBe(1)
      const result = JSON.parse(String(write.mock.calls.map((c) => c[0]).join('')))
      expect(result).toMatchObject({ ok: false })
      expect(result.error.problems[0]).toMatch(/domain/)
    } finally {
      write.mockRestore()
    }
  })

  it('refreshes compose files and keeps the old one as .bak', () => {
    const dir = mkdtempSync(join(tmpdir(), 'biramail-install-'))
    const templates = mkdtempSync(join(tmpdir(), 'biramail-templates-'))
    writeFileSync(join(templates, 'docker-compose.yml'), 'v2\n')
    writeFileSync(join(templates, 'Caddyfile'), 'same\n')
    writeFileSync(join(dir, 'docker-compose.yml'), 'v1\n')
    writeFileSync(join(dir, 'Caddyfile'), 'same\n')
    const status = Object.fromEntries(copyTemplates(dir, templates).map((f) => [f.path, f.status]))
    expect(status).toMatchObject({ 'docker-compose.yml': 'updated', Caddyfile: 'unchanged' })
    expect(readFileSync(join(dir, 'docker-compose.yml.bak'), 'utf8')).toBe('v1\n')
    expect(readFileSync(join(dir, 'docker-compose.yml'), 'utf8')).toBe('v2\n')
    const files = buildInstallFiles(resolveAnswers({ domain: 'example.com' }), {
      ...empty(),
      hasOverride: true,
    })
    expect(parseEnv(files.compose).get('COMPOSE_FILE')).toBe(
      'docker-compose.yml:compose.caddy.yml:compose.override.yml',
    )
  })
})
