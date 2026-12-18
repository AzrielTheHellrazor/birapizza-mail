#!/usr/bin/env node
/**
 * biramail command line: `setup` writes an install folder, `dns` prints (or creates) the DNS
 * records, `doctor` checks DNS, ports, TLS and reputation. Every command takes `--json` so
 * scripts and AI agents can read the result. The `biramail` host script (install/biramail)
 * runs these inside the container and adds up/down/update/backup/logs around them.
 */
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { applyCloudflare, type DnsRecord, installRecords, ptrRecords, zoneFile } from './dns.js'
import { type CheckResult, runDoctor } from './doctor.js'
import { readEnvFile } from './env-file.js'
import { bold, createOut, dim, green, type Out, red, yellow } from './output.js'
import { type ProxyMode, SetupError } from './plan.js'
import { copyTemplates, runSetup } from './setup.js'

const HELP = `biramail: self-hosted multi-tenant mail server

Usage: biramail <command> [options]

Commands:
  setup     Ask a few questions and write the install folder (.env, app.env, db.env, compose files)
  dns       Print the DNS records (table, BIND zone or JSON), or create them on Cloudflare
  doctor    Check DNS, reverse DNS, ports, TLS, HTTPS and blocklists
  templates Copy this version's compose files into the install folder (old ones -> .bak)

Common options:
  --dir <path>     Install folder (default: $BIRAMAIL_DIR or the current folder)
  --json           Print one JSON document on stdout (for scripts and AI agents)
  -h, --help       Show this help

setup options (any answer given as a flag is not asked):
  --domain <d>               Mail domain, e.g. example.com (apps get <app>.example.com)
  --mail-host <h>            Default mail.<domain>
  --api-host <h>             Default api.<domain>
  --acme-email <e>           Let's Encrypt contact, default postmaster@<domain>
  --proxy caddy|traefik|none Built-in Caddy (default), an existing Traefik, or your own proxy
  --traefik-network <n>      --traefik-entrypoint <e>   --traefik-certresolver <r>
  --traefik-acme-dir <path>  Folder of Traefik's acme.json (mail ports reuse its certificates)
  --ip <addr>                Public IP of this server (repeatable; detected by default)
  --brand <name>             Display name instead of "biramail"
  --language en|tr           Panel and email language (default en)
  --main-app <slug>          App that uses <domain> itself (you@<domain>)
  --spamhaus-dqs-key <key>   Free Spamhaus DQS key
  --image <ref> --tag <tag>  Container image (default ghcr.io/batuyilmazer/birapizza-mail:main)
  --keep-templates           Do not refresh compose files that already exist
  --cloudflare-token <t>     Also create the DNS records on Cloudflare (Zone.DNS edit)
  -y, --yes                  Do not ask anything (missing answers use defaults; --domain is required)

dns options:
  --format table|zone|json   Default table
  --cloudflare-token <t>     Create or update the records on Cloudflare

doctor options:
  --offline                  Skip the checks that connect to this server's ports
`

const OPTIONS = {
  dir: { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  yes: { type: 'boolean', short: 'y' },
  domain: { type: 'string' },
  'mail-host': { type: 'string' },
  'api-host': { type: 'string' },
  'acme-email': { type: 'string' },
  proxy: { type: 'string' },
  'traefik-network': { type: 'string' },
  'traefik-entrypoint': { type: 'string' },
  'traefik-certresolver': { type: 'string' },
  'traefik-acme-dir': { type: 'string' },
  ip: { type: 'string', multiple: true },
  brand: { type: 'string' },
  language: { type: 'string' },
  'main-app': { type: 'string' },
  'spamhaus-dqs-key': { type: 'string' },
  image: { type: 'string' },
  tag: { type: 'string' },
  templates: { type: 'string' },
  'keep-templates': { type: 'boolean' },
  'cloudflare-token': { type: 'string' },
  format: { type: 'string' },
  offline: { type: 'boolean' },
  version: { type: 'boolean', short: 'v' },
} as const

type Values = ReturnType<
  typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>
>['values']

export async function main(argv = process.argv.slice(2)): Promise<number> {
  let values: Values
  let positionals: string[]
  try {
    ;({ values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true }))
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n\n${HELP}`)
    return 2
  }
  const out = createOut(Boolean(values.json))
  const command = positionals[0]
  if (values.help || !command || command === 'help') {
    process.stdout.write(HELP)
    return 0
  }
  const dir = resolve(values.dir ?? process.env.BIRAMAIL_DIR ?? process.cwd())
  try {
    switch (command) {
      case 'setup':
        return await setupCommand(values, dir, out)
      case 'dns':
        return await dnsCommand(values, dir, out)
      case 'doctor':
        return await doctorCommand(values, dir, out)
      case 'templates':
        return templatesCommand(values, dir, out)
      default:
        out.say(`Unknown command "${command}".\n`)
        out.say(HELP)
        return 2
    }
  } catch (e) {
    if (out.json) {
      out.result({
        ok: false,
        error:
          e instanceof SetupError ? { problems: e.problems } : { message: (e as Error).message },
      })
    } else {
      out.say(red((e as Error).message))
    }
    return 1
  }
}

async function setupCommand(v: Values, dir: string, out: Out): Promise<number> {
  const interactive = !v.yes && !v.json && Boolean(process.stdin.isTTY)
  const result = await runSetup(
    {
      dir,
      interactive,
      templatesDir: v.templates ?? process.env.BIRAMAIL_TEMPLATES ?? '/app/install',
      keepTemplates: v['keep-templates'],
      answers: {
        domain: v.domain,
        mailHost: v['mail-host'],
        apiHost: v['api-host'],
        acmeEmail: v['acme-email'],
        proxy: v.proxy as ProxyMode | undefined,
        traefikNetwork: v['traefik-network'],
        traefikEntrypoint: v['traefik-entrypoint'],
        traefikCertResolver: v['traefik-certresolver'],
        traefikAcmeDir: v['traefik-acme-dir'],
        publicIps: v.ip,
        brand: v.brand,
        language: v.language as 'en' | 'tr' | undefined,
        mainApp: v['main-app'],
        spamhausDqsKey: v['spamhaus-dqs-key'],
        image: v.image,
        tag: v.tag,
      },
    },
    out,
  )
  const cloudflare = v['cloudflare-token']
    ? await applyCloudflare(v['cloudflare-token'], result.answers.domain, result.dns)
    : undefined

  if (out.json) {
    out.result({ ok: true, ...result, cloudflare })
    return 0
  }
  out.say()
  out.say(green(`✓ Wrote ${process.env.BIRAMAIL_HOST_DIR ?? dir}`))
  for (const f of result.files) out.say(dim(`  ${f.path} (${f.status})`))
  out.say()
  if (cloudflare) printCloudflare(cloudflare, out)
  else printRecords(result.dns, out)
  out.say(bold('Reverse DNS (set at your hosting provider)'))
  for (const p of result.ptr) out.say(`  ${p.ip} -> ${p.value}`)
  out.say()
  out.say(bold('Next'))
  result.next_steps.forEach((s, i) => {
    out.say(`  ${i + 1}. ${s}`)
  })
  return 0
}

/** Refreshes the compose files from this image (used by `biramail update`). */
function templatesCommand(v: Values, dir: string, out: Out): number {
  const files = copyTemplates(dir, v.templates ?? process.env.BIRAMAIL_TEMPLATES ?? '/app/install')
  if (out.json) out.result({ ok: true, files })
  else for (const f of files) if (f.status !== 'unchanged') out.say(`${f.path}: ${f.status}`)
  return 0
}

async function dnsCommand(v: Values, dir: string, out: Out): Promise<number> {
  const compose = readEnvFile(join(dir, '.env'))
  const app = readEnvFile(join(dir, 'app.env'))
  const domain = app.get('MAIL_BASE_DOMAIN') ?? process.env.MAIL_BASE_DOMAIN
  if (!domain) throw new Error(`No install in ${dir}: run \`biramail setup\` first.`)
  const mailHost = compose.get('MAIL_HOST') ?? app.get('SMTP_HOSTNAME') ?? domain
  const apiHost =
    compose.get('API_HOST') ??
    new URL(app.get('PUBLIC_API_URL') ?? `https://api.${domain}`).hostname
  const ips = (app.get('OUTBOUND_IPS') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const databaseUrl = process.env.DATABASE_URL ?? app.get('DATABASE_URL')
  const dkim = databaseUrl ? await baseDkim(databaseUrl, domain).catch(() => undefined) : undefined
  const input = { domain, mailHost, apiHost, ips, dkim: dkim ?? undefined }
  const records = installRecords(input)

  if (v['cloudflare-token']) {
    const changes = await applyCloudflare(v['cloudflare-token'], domain, records)
    if (out.json) out.result({ ok: true, records, cloudflare: changes })
    else printCloudflare(changes, out)
    return 0
  }
  const format = v.json ? 'json' : (v.format ?? 'table')
  if (format === 'json') {
    createOut(true).result({ ok: true, records, ptr: ptrRecords(input), dkim_ready: Boolean(dkim) })
  } else if (format === 'zone') {
    process.stdout.write(zoneFile(records))
  } else {
    printRecords(records, out)
    out.say(bold('Reverse DNS (set at your hosting provider)'))
    for (const p of ptrRecords(input)) out.say(`  ${p.ip} -> ${p.value}`)
    if (!dkim)
      out.say(yellow('\nDKIM: create the first app in the panel, then run `biramail dns` again.'))
  }
  return 0
}

/**
 * The base domain's DKIM record, from the database. The key is created with the first app
 * (mail of every `<slug>.<domain>` app is signed with it).
 */
async function baseDkim(databaseUrl: string, domain: string) {
  const { createDb } = await import('../db/client.js')
  const { apps } = await import('../db/schema.js')
  const { dkimTxt, signingKey } = await import('../outbound/dkim.js')
  const { setBaseDomain } = await import('../lib/base-domain.js')
  const { asc } = await import('drizzle-orm')
  setBaseDomain(domain)
  const { db, close } = createDb(databaseUrl)
  try {
    const [first] = await db.select().from(apps).orderBy(asc(apps.createdAt)).limit(1)
    if (!first) return null
    const key = await signingKey(db, first, domain)
    return { name: `${key.selector}._domainkey.${key.domain}`, value: dkimTxt(key) }
  } finally {
    await close()
  }
}

async function doctorCommand(v: Values, dir: string, out: Out): Promise<number> {
  const compose = readEnvFile(join(dir, '.env'))
  const app = readEnvFile(join(dir, 'app.env'))
  const domain = app.get('MAIL_BASE_DOMAIN')
  if (!domain) throw new Error(`No install in ${dir}: run \`biramail setup\` first.`)
  const databaseUrl = process.env.DATABASE_URL ?? app.get('DATABASE_URL')
  const dkim = databaseUrl ? await baseDkim(databaseUrl, domain).catch(() => undefined) : undefined
  const results = await runDoctor({
    domain,
    mailHost: compose.get('MAIL_HOST') ?? app.get('SMTP_HOSTNAME') ?? domain,
    apiHost:
      compose.get('API_HOST') ??
      new URL(app.get('PUBLIC_API_URL') ?? `https://api.${domain}`).hostname,
    ips: (app.get('OUTBOUND_IPS') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    dkimName: dkim?.name,
    spamhausDqsKey: compose.get('SPAMHAUS_DQS_KEY') || app.get('SPAMHAUS_DQS_KEY') || undefined,
    offline: v.offline,
  })
  const failed = results.filter((r) => r.status === 'fail').length
  const warned = results.filter((r) => r.status === 'warn').length
  if (out.json) {
    out.result({ ok: failed === 0, failed, warned, checks: results })
  } else {
    for (const r of results) printCheck(r, out)
    out.say()
    out.say(
      failed
        ? red(`${failed} problem(s), ${warned} warning(s).`)
        : warned
          ? yellow(`No problems, ${warned} warning(s).`)
          : green('Everything looks good.'),
    )
  }
  return failed ? 1 : 0
}

function printCheck(r: CheckResult, out: Out) {
  const icon = { ok: green('✓'), warn: yellow('!'), fail: red('✗'), skip: dim('-') }[r.status]
  out.say(`${icon} ${r.title} ${dim(r.detail)}`)
  if (r.fix) out.say(`    ${r.fix}`)
}

function printRecords(records: DnsRecord[], out: Out) {
  out.say(bold('DNS records'))
  for (const r of records) {
    const prio = r.type === 'MX' ? `${r.priority ?? 10} ` : ''
    out.say(
      `  ${r.type.padEnd(5)} ${r.name}  ${prio}${r.value}${r.optional ? dim('  (optional)') : ''}`,
    )
    out.say(dim(`        ${r.purpose}`))
  }
  out.say(dim('  DNS only: no CDN proxy (orange cloud) on these names.'))
  out.say()
}

function printCloudflare(changes: Awaited<ReturnType<typeof applyCloudflare>>, out: Out) {
  out.say(bold('Cloudflare'))
  for (const c of changes) {
    const mark = {
      created: green('+'),
      updated: yellow('~'),
      unchanged: dim('='),
      skipped: dim('-'),
    }[c.action]
    out.say(
      `  ${mark} ${c.record.type.padEnd(5)} ${c.record.name}${c.detail ? dim(`  ${c.detail}`) : ''}`,
    )
  }
  out.say()
}

// Run when executed directly (not when imported by tests).
if (import.meta.url === `file://${process.argv[1]}`) {
  main().then((code) => process.exit(code))
}
