import { createHmac, timingSafeEqual } from 'node:crypto'

/** API error, as returned in `{ error }`. */
export interface BiramailError {
  /** HTTP status, or 0 when the request never got a response. */
  statusCode: number
  /** Stable machine-readable code, e.g. `validation_error`, `daily_limit_reached`. */
  name: string
  message: string
  details?: unknown
}

/** Every call resolves to `{ data, error }` (the Resend SDK convention); it never throws for API errors. */
export type Result<T> = { data: T; error: null } | { data: null; error: BiramailError }

export interface Tag {
  name: string
  value: string
}

export interface Attachment {
  filename: string
  /** File content: a Buffer/Uint8Array, or a base64 string. */
  content: Uint8Array | string
  contentType?: string
}

export type TemplateName =
  'verify_email' | 'verification_code' | 'password_reset' | 'magic_link' | 'invite' | 'notice'

/** A built-in template instead of `html`/`text`; see `templates.list()` for the variables. */
export interface TemplateRef {
  name: TemplateName
  variables?: Record<string, unknown>
  language?: 'tr' | 'en'
}

export interface SendEmailOptions {
  from: string
  to: string | string[]
  /** Required unless `template` is given (the template supplies one). */
  subject?: string
  cc?: string | string[]
  bcc?: string | string[]
  replyTo?: string | string[]
  html?: string
  text?: string
  template?: TemplateRef
  headers?: Record<string, string>
  attachments?: Attachment[]
  tags?: Tag[]
  /** Delivery TTL: seconds or `15m`, `2h`, `1d`. Undelivered recipients expire after it. */
  ttl?: number | string
  /** Open / click tracking of the HTML body; missing keys follow the app's defaults (off). */
  tracking?: { opens?: boolean; clicks?: boolean }
  /** ISO 8601 date or a Date, at most 30 days ahead. */
  scheduledAt?: string | Date
  /**
   * Add one-click unsubscribe headers (for newsletters; needs exactly one recipient). A click
   * puts the recipient on the app's suppression list.
   */
  unsubscribe?: boolean
}

export type BatchEmailOptions = Omit<SendEmailOptions, 'attachments' | 'scheduledAt'>

export interface RequestOptions {
  /** Makes the call safe to retry: the same key returns the first response for 24 hours. */
  idempotencyKey?: string
}

export interface Email {
  object: 'email'
  id: string
  from: string
  to: string[]
  cc: string[]
  bcc: string[]
  reply_to: string[]
  subject: string | null
  tags: Tag[]
  message_id: string | null
  created_at: string
  scheduled_at: string | null
  expires_at?: string | null
  last_event: string | null
  recipients?: {
    address: string
    status: 'queued' | 'delivered' | 'bounced' | 'suppressed' | 'canceled'
    attempts: number
    last_response: string | null
    updated_at: string
  }[]
}

export interface Account {
  id: string
  address: string
  local_part: string
  display_name: string | null
  /** Copies of incoming mail go to `to`; with keep_copy false they are not kept here. */
  forwarding: { to: string[]; keep_copy: boolean }
  /** `local+tag@` reaches this account and it may send as it. */
  plus_addressing: boolean
  /** Undo send: JMAP submissions wait this many seconds and can be canceled meanwhile. */
  send_delay_seconds: number
  /** Storage use; the limit is set by the service admin (default 1 GiB). */
  quota: {
    limit_bytes: number
    /** The account's own limit; null follows the app default. */
    quota_bytes: number | null
    used_bytes: number
    message_count: number
  }
  created_at: string
  updated_at: string
}

export type WebhookEventType =
  | 'email.sent'
  | 'email.scheduled'
  | 'email.delivered'
  | 'email.delivery_delayed'
  | 'email.bounced'
  | 'email.suppressed'
  | 'email.canceled'
  | 'email.complained'
  | 'email.opened'
  | 'email.clicked'
  | 'email.received'

export interface Invite {
  id: string
  /** First four characters of the code. */
  hint: string
  note: string | null
  local_part: string | null
  max_uses: number
  uses: number
  expires_at: string | null
  revoked_at: string | null
  created_at: string
}

export interface MagicLink {
  id: string
  email: string
  /** Outbound email that carried the link; see `emails.get`. */
  email_id: string | null
  metadata: Record<string, unknown> | null
  expires_at: string
  used_at: string | null
  created_at: string
}

export interface Domain {
  id: string
  domain: string
  status: 'pending' | 'verified'
  verified_at: string | null
  created_at: string
}

export interface DnsRecord {
  type: 'TXT' | 'MX'
  name: string
  value: string
  priority?: number
}

export interface Webhook {
  id: string
  url: string
  events: WebhookEventType[]
  enabled: boolean
  created_at: string
  updated_at: string
}

export interface WebhookEvent<T = Record<string, unknown>> {
  type: WebhookEventType
  created_at: string
  data: T
}

export interface ClientOptions {
  /** Your server's API URL, e.g. https://api.example.com. Defaults to `BIRAMAIL_BASE_URL`. */
  baseUrl?: string
  /** Custom fetch (tests, proxies). */
  fetch?: typeof fetch
}

const toBase64 = (c: Uint8Array | string) =>
  typeof c === 'string' ? c : Buffer.from(c).toString('base64')

function emailBody(o: SendEmailOptions | BatchEmailOptions) {
  const full = o as SendEmailOptions
  return {
    from: o.from,
    to: o.to,
    subject: o.subject,
    cc: o.cc,
    bcc: o.bcc,
    reply_to: o.replyTo,
    html: o.html,
    text: o.text,
    template: o.template,
    headers: o.headers,
    tags: o.tags,
    unsubscribe: o.unsubscribe,
    ttl: o.ttl,
    tracking: o.tracking,
    attachments: full.attachments?.map((a) => ({
      filename: a.filename,
      content: toBase64(a.content),
      content_type: a.contentType,
    })),
    scheduled_at:
      full.scheduledAt instanceof Date ? full.scheduledAt.toISOString() : full.scheduledAt,
  }
}

/**
 * Client for a biramail server.
 * `new Biramail(process.env.BIRAMAIL_API_KEY, { baseUrl: process.env.BIRAMAIL_BASE_URL })`.
 */
export class Biramail {
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch

  constructor(
    private readonly apiKey: string,
    opts: ClientOptions = {},
  ) {
    if (!apiKey) throw new Error('biramail: missing API key')
    const baseUrl = opts.baseUrl ?? process.env.BIRAMAIL_BASE_URL
    if (!baseUrl) {
      throw new Error(
        'biramail: missing baseUrl (or BIRAMAIL_BASE_URL), e.g. https://api.example.com',
      )
    }
    this.baseUrl = baseUrl.replace(/\/+$/, '')
    this.fetchImpl = opts.fetch ?? fetch
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    opts: RequestOptions = {},
  ): Promise<Result<T>> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.apiKey}` }
    if (body !== undefined) headers['content-type'] = 'application/json'
    if (opts.idempotencyKey) headers['idempotency-key'] = opts.idempotencyKey
    let res: Response
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    } catch (err) {
      return { data: null, error: { statusCode: 0, name: 'network_error', message: String(err) } }
    }
    if (res.status === 204) return { data: null as T, error: null }
    const json = (await res.json().catch(() => null)) as {
      error?: { code: string; message: string; details?: unknown }
    } | null
    if (!res.ok) {
      return {
        data: null,
        error: {
          statusCode: res.status,
          name: json?.error?.code ?? 'http_error',
          message: json?.error?.message ?? `HTTP ${res.status}`,
          details: json?.error?.details,
        },
      }
    }
    return { data: json as T, error: null }
  }

  readonly emails = {
    send: (email: SendEmailOptions, opts?: RequestOptions) =>
      this.request<{ id: string }>('POST', '/v1/emails', emailBody(email), opts),
    get: (id: string) => this.request<Email>('GET', `/v1/emails/${encodeURIComponent(id)}`),
    list: (q: { limit?: number; cursor?: string } = {}) => {
      const params = new URLSearchParams()
      if (q.limit) params.set('limit', String(q.limit))
      if (q.cursor) params.set('cursor', q.cursor)
      const qs = params.size ? `?${params}` : ''
      return this.request<{ object: 'list'; data: Email[]; next_cursor: string | null }>(
        'GET',
        `/v1/emails${qs}`,
      )
    },
    update: (id: string, patch: { scheduledAt: string | Date }) =>
      this.request<Email>('PATCH', `/v1/emails/${encodeURIComponent(id)}`, {
        scheduled_at:
          patch.scheduledAt instanceof Date ? patch.scheduledAt.toISOString() : patch.scheduledAt,
      }),
    cancel: (id: string) =>
      this.request<Email>('POST', `/v1/emails/${encodeURIComponent(id)}/cancel`),
  }

  readonly batch = {
    send: (emails: BatchEmailOptions[], opts?: RequestOptions) =>
      this.request<{ data: { id: string }[] }>(
        'POST',
        '/v1/emails/batch',
        emails.map(emailBody),
        opts,
      ),
  }

  readonly accounts = {
    create: (a: { localPart: string; domain?: string; displayName?: string; password?: string }) =>
      this.request<{ account: Account; password?: string }>('POST', '/v1/accounts', {
        local_part: a.localPart,
        domain: a.domain,
        display_name: a.displayName,
        password: a.password,
      }),
    list: (q: { limit?: number; cursor?: string } = {}) => {
      const params = new URLSearchParams()
      if (q.limit) params.set('limit', String(q.limit))
      if (q.cursor) params.set('cursor', q.cursor)
      const qs = params.size ? `?${params}` : ''
      return this.request<{ accounts: Account[]; next_cursor: string | null }>(
        'GET',
        `/v1/accounts${qs}`,
      )
    },
    get: (id: string) =>
      this.request<{ account: Account }>('GET', `/v1/accounts/${encodeURIComponent(id)}`),
    update: (
      id: string,
      patch: {
        displayName?: string | null
        password?: string
        /** null turns forwarding off. */
        forwarding?: { to: string[]; keepCopy?: boolean } | null
        plusAddressing?: boolean
        sendDelaySeconds?: number
      },
    ) =>
      this.request<{ account: Account }>('PATCH', `/v1/accounts/${encodeURIComponent(id)}`, {
        display_name: patch.displayName,
        password: patch.password,
        forwarding:
          patch.forwarding === undefined
            ? undefined
            : patch.forwarding && { to: patch.forwarding.to, keep_copy: patch.forwarding.keepCopy },
        plus_addressing: patch.plusAddressing,
        send_delay_seconds: patch.sendDelaySeconds,
      }),
    remove: (id: string) => this.request<null>('DELETE', `/v1/accounts/${encodeURIComponent(id)}`),
  }

  readonly invites = {
    /** The code is returned only here; store or send it right away. */
    create: (
      i: {
        note?: string
        localPart?: string
        maxUses?: number
        expiresAt?: Date | string
        /** Mail the code with the `invite` template. */
        send?: {
          email: string
          signupUrl?: string
          inviter?: string
          language?: 'tr' | 'en'
          from?: string
        }
      } = {},
    ) =>
      this.request<{ invite: Invite; code: string; email_id: string | null }>(
        'POST',
        '/v1/invites',
        {
          note: i.note,
          local_part: i.localPart,
          max_uses: i.maxUses,
          expires_at: i.expiresAt instanceof Date ? i.expiresAt.toISOString() : i.expiresAt,
          send: i.send && {
            email: i.send.email,
            signup_url: i.send.signupUrl,
            inviter: i.send.inviter,
            language: i.send.language,
            from: i.send.from,
          },
        },
      ),
    list: () => this.request<{ invites: Invite[] }>('GET', '/v1/invites'),
    get: (id: string) =>
      this.request<{ invite: Invite }>('GET', `/v1/invites/${encodeURIComponent(id)}`),
    revoke: (id: string) =>
      this.request<{ invite: Invite }>('DELETE', `/v1/invites/${encodeURIComponent(id)}`),
  }

  /** Opens an account with an invite code (the endpoint itself needs no API key). */
  signup(s: { code: string; localPart?: string; password: string; displayName?: string }) {
    return this.request<{ account: Account }>('POST', '/v1/signup', {
      code: s.code,
      local_part: s.localPart,
      password: s.password,
      display_name: s.displayName,
    })
  }

  readonly magicLinks = {
    /** Mails a sign-in link to `email`; the link is `redirectUrl` with `token=...` appended. */
    send: (m: {
      email: string
      redirectUrl: string
      from?: string
      language?: 'tr' | 'en'
      expiresInMinutes?: number
      metadata?: Record<string, unknown>
      /** Own template; text and html must contain `{{link}}`. */
      subject?: string
      text?: string
      html?: string
    }) =>
      this.request<{ magic_link: MagicLink }>('POST', '/v1/magic-links', {
        email: m.email,
        redirect_url: m.redirectUrl,
        from: m.from,
        language: m.language,
        expires_in_minutes: m.expiresInMinutes,
        metadata: m.metadata,
        subject: m.subject,
        text: m.text,
        html: m.html,
      }),
    /** Consumes the token from the link; fails with 401 if unknown, used or expired. */
    verify: (token: string) =>
      this.request<{ magic_link: MagicLink }>('POST', '/v1/magic-links/verify', { token }),
  }

  readonly domains = {
    /** Returns the DNS records to publish; then call `verify`. */
    create: (domain: string) =>
      this.request<{ domain: Domain; records: DnsRecord[] }>('POST', '/v1/domains', { domain }),
    list: () => this.request<{ domains: Domain[] }>('GET', '/v1/domains'),
    get: (id: string) =>
      this.request<{ domain: Domain; records: DnsRecord[] }>(
        'GET',
        `/v1/domains/${encodeURIComponent(id)}`,
      ),
    verify: (id: string) =>
      this.request<{
        domain: Domain
        checks: { verification: boolean; mx: boolean; spf: boolean; dkim: boolean; dmarc: boolean }
      }>('POST', `/v1/domains/${encodeURIComponent(id)}/verify`),
    remove: (id: string) => this.request<null>('DELETE', `/v1/domains/${encodeURIComponent(id)}`),
  }

  readonly templates = {
    list: () =>
      this.request<{
        templates: {
          name: TemplateName
          description: string
          languages: ('tr' | 'en')[]
          variables: { name: string; required: boolean }[]
        }[]
      }>('GET', '/v1/templates'),
    preview: (name: TemplateName, variables: Record<string, unknown>, language?: 'tr' | 'en') =>
      this.request<{ subject: string; html: string; text: string }>(
        'POST',
        `/v1/templates/${encodeURIComponent(name)}/preview`,
        { variables, language },
      ),
  }

  readonly webhooks = {
    create: (w: { url: string; events: WebhookEventType[] }) =>
      this.request<{ webhook: Webhook; secret: string }>('POST', '/v1/webhooks', w),
    list: () => this.request<{ webhooks: Webhook[] }>('GET', '/v1/webhooks'),
    get: (id: string) =>
      this.request<{ webhook: Webhook }>('GET', `/v1/webhooks/${encodeURIComponent(id)}`),
    update: (id: string, patch: { url?: string; events?: WebhookEventType[]; enabled?: boolean }) =>
      this.request<{ webhook: Webhook }>('PATCH', `/v1/webhooks/${encodeURIComponent(id)}`, patch),
    rotateSecret: (id: string) =>
      this.request<{ secret: string }>(
        'POST',
        `/v1/webhooks/${encodeURIComponent(id)}/rotate-secret`,
      ),
    remove: (id: string) => this.request<null>('DELETE', `/v1/webhooks/${encodeURIComponent(id)}`),
  }
}

type HeaderSource = Headers | Record<string, string | string[] | undefined>

function header(h: HeaderSource, name: string): string | undefined {
  if (typeof (h as Headers).get === 'function') return (h as Headers).get(name) ?? undefined
  const v = (h as Record<string, string | string[] | undefined>)[name]
  return Array.isArray(v) ? v[0] : v
}

/**
 * Verifies a webhook request and returns the parsed event. Pass the raw body exactly as received
 * and the request headers (`webhook-*` or `svix-*`). Throws if the signature is invalid or older
 * than `toleranceSeconds` (default 5 minutes).
 */
export function verifyWebhook<T = Record<string, unknown>>(
  payload: string,
  headers: HeaderSource,
  secret: string,
  opts: { toleranceSeconds?: number; now?: number } = {},
): WebhookEvent<T> {
  const id = header(headers, 'webhook-id') ?? header(headers, 'svix-id')
  const ts = header(headers, 'webhook-timestamp') ?? header(headers, 'svix-timestamp')
  const sigs = header(headers, 'webhook-signature') ?? header(headers, 'svix-signature')
  if (!id || !ts || !sigs) throw new Error('biramail webhook: missing signature headers')
  const timestamp = Number(ts)
  const now = opts.now ?? Math.floor(Date.now() / 1000)
  if (!Number.isInteger(timestamp) || Math.abs(now - timestamp) > (opts.toleranceSeconds ?? 300)) {
    throw new Error('biramail webhook: timestamp outside tolerance')
  }
  const key = Buffer.from(secret.startsWith('whsec_') ? secret.slice(6) : secret, 'base64')
  const expected = Buffer.from(
    createHmac('sha256', key).update(`${id}.${timestamp}.${payload}`).digest('base64'),
  )
  const ok = sigs.split(' ').some((part) => {
    const [version, sig] = part.split(',')
    if (version !== 'v1' || !sig) return false
    const given = Buffer.from(sig)
    return given.length === expected.length && timingSafeEqual(given, expected)
  })
  if (!ok) throw new Error('biramail webhook: invalid signature')
  return JSON.parse(payload) as WebhookEvent<T>
}

/** @deprecated Old name, kept for existing code: use `Biramail`. */
export const BiraMail = Biramail
/** @deprecated Old name, kept for existing code: use `Biramail`. */
export type BiraMail = Biramail
/** @deprecated Old name, kept for existing code: use `BiramailError`. */
export type BiraMailError = BiramailError

export default Biramail
