import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { installRecords, ptrRecords } from './dns.js'
import { localPublicIps } from './doctor.js'
import { readEnvFile, writeSecretFile } from './env-file.js'
import { bold, cyan, dim, type Out } from './output.js'
import {
  buildInstallFiles,
  isDomain,
  PROXY_MODES,
  type ProxyMode,
  type ResolvedAnswers,
  resolveAnswers,
  type SetupAnswers,
} from './plan.js'

/** Compose files and proxy configs shipped in the image, copied into the install folder. */
export const TEMPLATE_FILES = [
  'docker-compose.yml',
  'compose.caddy.yml',
  'compose.traefik.yml',
  'compose.none.yml',
  'Caddyfile',
]

export interface SetupOptions {
  dir: string
  answers: Partial<SetupAnswers>
  /** Ask for missing answers on the terminal. */
  interactive: boolean
  /** Folder with TEMPLATE_FILES (in the image: /app/install). */
  templatesDir?: string
  /** Leave compose files that already exist in the install folder as they are. */
  keepTemplates?: boolean
}

export interface SetupResult {
  dir: string
  answers: ResolvedAnswers
  files: TemplateStatus[]
  dns: ReturnType<typeof installRecords>
  ptr: ReturnType<typeof ptrRecords>
  panel_url: string
  next_steps: string[]
}

export interface TemplateStatus {
  path: string
  status: 'written' | 'updated' | 'unchanged' | 'kept' | 'missing-template'
}

/**
 * Copies the compose files and proxy configs of this version into the install folder. A file
 * that differs is saved as `<name>.bak` first; own changes belong in compose.override.yml,
 * which setup adds to COMPOSE_FILE when it exists.
 */
export function copyTemplates(dir: string, templatesDir?: string, keep = false): TemplateStatus[] {
  return TEMPLATE_FILES.map((name): TemplateStatus => {
    const target = join(dir, name)
    const source = templatesDir ? join(templatesDir, name) : undefined
    const had = existsSync(target)
    if (had && keep) return { path: name, status: 'kept' }
    if (!source || !existsSync(source)) return { path: name, status: 'missing-template' }
    const next = readFileSync(source)
    if (had) {
      const current = readFileSync(target)
      if (current.equals(next)) return { path: name, status: 'unchanged' }
      writeFileSync(`${target}.bak`, current)
    }
    writeFileSync(target, next)
    return { path: name, status: had ? 'updated' : 'written' }
  })
}

/** Asks for whatever is missing, writes the install folder and returns what to do next. */
export async function runSetup(o: SetupOptions, out: Out): Promise<SetupResult> {
  const existingCompose = readEnvFile(join(o.dir, '.env'))
  const existingApp = readEnvFile(join(o.dir, 'app.env'))
  const existingDb = readEnvFile(join(o.dir, 'db.env'))

  // Earlier answers are the defaults of a re-run.
  const previous: Partial<SetupAnswers> = {
    domain: existingApp.get('MAIL_BASE_DOMAIN'),
    mailHost: existingCompose.get('MAIL_HOST'),
    apiHost: existingCompose.get('API_HOST'),
    acmeEmail: existingCompose.get('ACME_EMAIL'),
    proxy: existingCompose.get('BIRAMAIL_PROXY') as ProxyMode | undefined,
    traefikNetwork: existingCompose.get('TRAEFIK_NETWORK'),
    traefikEntrypoint: existingCompose.get('TRAEFIK_ENTRYPOINT'),
    traefikCertResolver: existingCompose.get('TRAEFIK_CERTRESOLVER'),
    traefikAcmeDir: existingCompose.get('TRAEFIK_ACME_DIR'),
    brand: existingApp.get('BRAND_NAME'),
    language: existingApp.get('DEFAULT_LANGUAGE') as 'en' | 'tr' | undefined,
    mainApp: existingApp.get('BASE_DOMAIN_APP'),
    spamhausDqsKey: existingCompose.get('SPAMHAUS_DQS_KEY'),
    image: existingCompose.get('BIRAMAIL_IMAGE'),
    tag: existingCompose.get('BIRAMAIL_TAG'),
  }
  const given = stripUndefined(o.answers)
  let answers: SetupAnswers = { ...stripUndefined(previous), ...given } as SetupAnswers
  if (!answers.publicIps?.length) answers.publicIps = localPublicIps()

  if (o.interactive) answers = await ask(answers, given, out)
  const r = resolveAnswers(answers)

  mkdirSync(o.dir, { recursive: true })
  const files = buildInstallFiles(r, {
    compose: existingCompose,
    app: existingApp,
    db: existingDb,
    hasOverride: existsSync(join(o.dir, 'compose.override.yml')),
  })
  const written: SetupResult['files'] = []
  writeSecretFile(join(o.dir, '.env'), files.compose)
  writeSecretFile(join(o.dir, 'app.env'), files.app)
  writeSecretFile(join(o.dir, 'db.env'), files.db)
  written.push(
    { path: '.env', status: 'written' },
    { path: 'app.env', status: 'written' },
    { path: 'db.env', status: 'written' },
  )
  written.push(...copyTemplates(o.dir, o.templatesDir, o.keepTemplates))
  if (!existsSync(join(o.dir, '.gitignore')))
    writeFileSync(join(o.dir, '.gitignore'), '*.env\n.env\nbackups/\n')

  const dnsInput = { domain: r.domain, mailHost: r.mailHost, apiHost: r.apiHost, ips: r.publicIps }
  return {
    dir: process.env.BIRAMAIL_HOST_DIR ?? o.dir,
    answers: r,
    files: written,
    dns: installRecords(dnsInput),
    ptr: ptrRecords(dnsInput),
    panel_url: `https://${r.apiHost}/console`,
    next_steps: [
      'Add the DNS records (or run `biramail dns --cloudflare-token <token>`).',
      `Ask your hosting provider to set reverse DNS (PTR) of ${r.publicIps.join(', ') || 'your IP'} to ${r.mailHost}.`,
      'Make sure ports 25, 80, 443, 465, 587, 993 and 995 are open and outbound port 25 is allowed.',
      'Start the stack: `biramail up`.',
      'Check everything: `biramail doctor`.',
      `Open https://${r.apiHost}/console and sign in with ADMIN_TOKEN from app.env.`,
      'After the first app exists, `biramail dns` also prints the DKIM record.',
    ],
  }
}

async function ask(a: SetupAnswers, given: Partial<SetupAnswers>, out: Out): Promise<SetupAnswers> {
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  const q = async (
    label: string,
    current: string | undefined,
    check?: (v: string) => string | undefined,
  ) => {
    for (;;) {
      const hint = current ? dim(` [${current}]`) : ''
      const v = (await rl.question(`${cyan('?')} ${label}${hint}: `)).trim() || current || ''
      const problem = check?.(v)
      if (!problem) return v
      out.say(`  ${problem}`)
    }
  }
  try {
    out.say(bold('biramail setup'))
    out.say(dim('Press Enter to keep the value in brackets.\n'))
    const next: SetupAnswers = { ...a }
    if (!given.domain)
      next.domain = await q('Mail domain (apps get <app>.<domain>)', a.domain, (v) =>
        isDomain(v.toLowerCase()) ? undefined : 'Enter a domain like example.com',
      )
    const d = next.domain.toLowerCase()
    if (!given.mailHost) next.mailHost = await q('Mail server host name', a.mailHost || `mail.${d}`)
    if (!given.apiHost) next.apiHost = await q('API and panel host name', a.apiHost || `api.${d}`)
    if (!given.acmeEmail)
      next.acmeEmail = await q("Email for Let's Encrypt notices", a.acmeEmail || `postmaster@${d}`)
    if (!given.proxy)
      next.proxy = (await q(
        `HTTPS proxy (${PROXY_MODES.join(' / ')}; caddy = built in)`,
        a.proxy || 'caddy',
        (v) =>
          PROXY_MODES.includes(v as ProxyMode) ? undefined : `Choose ${PROXY_MODES.join(', ')}`,
      )) as ProxyMode
    if (next.proxy === 'traefik') {
      if (!given.traefikNetwork)
        next.traefikNetwork = await q('Traefik network', a.traefikNetwork || 'proxy')
      if (!given.traefikEntrypoint)
        next.traefikEntrypoint = await q(
          'Traefik HTTPS entrypoint',
          a.traefikEntrypoint || 'websecure',
        )
      if (!given.traefikCertResolver)
        next.traefikCertResolver = await q(
          'Traefik certificate resolver',
          a.traefikCertResolver || 'letsencrypt',
        )
      if (!given.traefikAcmeDir)
        next.traefikAcmeDir = await q(
          'Folder of Traefik acme.json (mail ports reuse its certificates)',
          a.traefikAcmeDir,
        )
    }
    if (!given.language)
      next.language = (await q(
        'Language of the panel and emails (en / tr)',
        a.language || 'en',
        (v) => (v === 'en' || v === 'tr' ? undefined : 'Choose en or tr'),
      )) as 'en' | 'tr'
    if (!given.publicIps)
      next.publicIps = (
        await q('Public IP addresses of this server (comma separated)', a.publicIps?.join(','))
      )
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    if (!given.spamhausDqsKey)
      next.spamhausDqsKey = await q(
        'Spamhaus DQS key (optional, free at spamhaus.com)',
        a.spamhausDqsKey,
      )
    return next
  } finally {
    rl.close()
  }
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(o).filter(([, v]) => v !== undefined && v !== ''),
  ) as Partial<T>
}
