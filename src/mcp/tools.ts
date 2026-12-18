import type { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { featurePatchSchema } from '../lib/features.js'
import { createPassSchema, updatePassSchema } from '../services/passes.js'
import { setupInputSchema } from '../services/setup.js'
import { WEBHOOK_EVENTS } from '../webhooks/events.js'

/** Who is connected: the admin, a guest (pass holder) or one app (its API key). */
export type McpScope = 'admin' | 'guest' | 'app'

/** Calls the service's own HTTP API as the connected identity. */
export type ApiCall = (
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
) => Promise<{ ok: boolean; status: number; body: unknown }>

type ToolResult = {
  content: { type: 'text'; text: string }[]
  structuredContent?: Record<string, unknown>
  isError?: boolean
}

const asResult = (r: { ok: boolean; status: number; body: unknown }): ToolResult => {
  const body = r.body ?? { ok: true }
  return {
    content: [{ type: 'text', text: JSON.stringify(body, null, 2) }],
    ...(body && typeof body === 'object' && !Array.isArray(body)
      ? { structuredContent: body as Record<string, unknown> }
      : {}),
    ...(r.ok ? {} : { isError: true }),
  }
}

const qs = (o: Record<string, unknown>) => {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null) p.set(k, String(v))
  const s = p.toString()
  return s ? `?${s}` : ''
}

const uuid = z.uuid()
const appId = z.object({ app_id: uuid.describe('The app id (see list_apps)') })

interface ToolDef<S extends z.ZodObject> {
  description: string
  input: S
  /** Changes nothing. */
  readOnly?: boolean
  /** Cannot be undone (delete, revoke): clients ask before calling. */
  destructive?: boolean
  run: (args: z.infer<S>, call: ApiCall) => ReturnType<ApiCall>
}

function define<S extends z.ZodObject>(def: ToolDef<S>): ToolDef<z.ZodObject> {
  return def as unknown as ToolDef<z.ZodObject>
}

/** Tools for the admin and guests: manage apps (guests: only their own, within their pass). */
function managerTools(scope: 'admin' | 'guest') {
  // The admin reaches an app's tenant routes under /apps/:id/v1, like a guest.
  const tenant = (id: string, path: string) => `/apps/${id}/v1${path}`
  const tools: Record<string, ToolDef<z.ZodObject>> = {
    setup_app: define({
      description:
        'Set up a new app in one step (the console wizard): name and slug, features and limits, ' +
        '@base-domain send addresses, own domains, an optional webhook and an API key. Returns the ' +
        'API key (shown only once), .env lines, ready code to send a first email, the DNS records ' +
        'of own domains and the MCP command for the new app. Check slugs with check_slug first.',
      input: setupInputSchema,
      run: (args, call) => call('POST', '/setup', args),
    }),
    setup_options: define({
      description:
        'What setup_app accepts here: base domain, feature names, webhook events, defaults and ' +
        '(for guests) the ceilings of the pass.',
      input: z.object({}),
      readOnly: true,
      run: (_a, call) => call('GET', '/setup/options'),
    }),
    check_slug: define({
      description: 'Whether an app slug is valid and free, and the mail domain it would get.',
      input: z.object({ slug: z.string().max(64) }),
      readOnly: true,
      run: (a, call) => call('GET', `/setup/slug${qs(a)}`),
    }),
    check_address: define({
      description: 'Whether <local_part>@<base domain> is free to claim as a send address.',
      input: z.object({ local_part: z.string().max(64) }),
      readOnly: true,
      run: (a, call) => call('GET', `/setup/address${qs(a)}`),
    }),
    list_apps: define({
      description: 'List the apps you can manage.',
      input: z.object({}),
      readOnly: true,
      run: (_a, call) => call('GET', '/apps'),
    }),
    get_app: define({
      description: 'One app: domain, status, features, limits.',
      input: appId,
      readOnly: true,
      run: (a, call) => call('GET', `/apps/${a.app_id}`),
    }),
    update_app: define({
      description:
        'Change an app: name, features, daily send limit, account limit, base domain access.',
      input: appId.extend({
        name: z.string().min(1).max(100).optional(),
        features: featurePatchSchema.optional(),
        daily_send_limit: z.number().int().min(0).optional(),
        max_accounts: z.number().int().min(0).nullable().optional(),
        base_domain_access: z.boolean().optional(),
      }),
      run: ({ app_id, ...patch }, call) => call('PATCH', `/apps/${app_id}`, patch),
    }),
    get_dns_records: define({
      description: "DNS records of the app's primary mail domain.",
      input: appId,
      readOnly: true,
      run: (a, call) => call('GET', `/apps/${a.app_id}/dns`),
    }),
    list_api_keys: define({
      description: "List an app's API keys (without secrets).",
      input: appId,
      readOnly: true,
      run: (a, call) => call('GET', `/apps/${a.app_id}/keys`),
    }),
    create_api_key: define({
      description: 'Create an API key for an app. The key is returned once.',
      input: appId.extend({ name: z.string().min(1).max(100) }),
      run: (a, call) => call('POST', `/apps/${a.app_id}/keys`, { name: a.name }),
    }),
    revoke_api_key: define({
      description: 'Revoke an API key. Code using it stops working at once.',
      input: appId.extend({ key_id: uuid }),
      destructive: true,
      run: (a, call) => call('DELETE', `/apps/${a.app_id}/keys/${a.key_id}`),
    }),
    list_accounts: define({
      description: "List an app's mailbox accounts.",
      input: appId,
      readOnly: true,
      run: (a, call) => call('GET', tenant(a.app_id, '/accounts?limit=200')),
    }),
    create_account: define({
      description:
        'Open a mailbox in an app. Without a password one is generated and returned once.',
      input: appId.extend({
        local_part: z.string().max(64),
        domain: z.string().max(253).optional(),
        display_name: z.string().max(200).optional(),
        password: z.string().min(12).max(128).optional(),
      }),
      run: ({ app_id, ...body }, call) => call('POST', tenant(app_id, '/accounts'), body),
    }),
    list_domains: define({
      description: "List an app's own domains and whether they are verified.",
      input: appId,
      readOnly: true,
      run: (a, call) => call('GET', tenant(a.app_id, '/domains')),
    }),
    add_domain: define({
      description: 'Add an own domain to an app; returns the DNS records to publish.',
      input: appId.extend({ domain: z.string().min(4).max(253) }),
      run: (a, call) => call('POST', tenant(a.app_id, '/domains'), { domain: a.domain }),
    }),
    verify_domain: define({
      description: "Check an own domain's DNS; the TXT record verifies it.",
      input: appId.extend({ domain_id: uuid }),
      run: (a, call) => call('POST', tenant(a.app_id, `/domains/${a.domain_id}/verify`)),
    }),
    list_addresses: define({
      description: '@base-domain send addresses the app holds.',
      input: appId,
      readOnly: true,
      run: (a, call) => call('GET', tenant(a.app_id, '/addresses')),
    }),
    claim_address: define({
      description: 'Claim <local_part>@<base domain> as a send address of the app.',
      input: appId.extend({ local_part: z.string().max(64) }),
      run: (a, call) => call('POST', tenant(a.app_id, '/addresses'), { local_part: a.local_part }),
    }),
    list_webhooks: define({
      description: "List an app's webhooks.",
      input: appId,
      readOnly: true,
      run: (a, call) => call('GET', tenant(a.app_id, '/webhooks')),
    }),
    create_webhook: define({
      description: 'Create a signed webhook for an app; returns its secret once.',
      input: appId.extend({
        url: z.url().max(2000),
        events: z.array(z.enum(WEBHOOK_EVENTS)).min(1),
      }),
      run: ({ app_id, ...body }, call) => call('POST', tenant(app_id, '/webhooks'), body),
    }),
    search_logs: define({
      description:
        'Search the service log, newest first. Filters: level (minimum), category, app_id, q ' +
        '(text), since/until (ISO time).',
      input: z.object({
        level: z.enum(['info', 'warn', 'error']).optional(),
        category: z.string().max(200).optional(),
        app_id: uuid.optional(),
        q: z.string().max(200).optional(),
        since: z.string().max(40).optional(),
        until: z.string().max(40).optional(),
        limit: z.number().int().min(1).max(200).default(50),
      }),
      readOnly: true,
      run: (a, call) => call('GET', `/logs${qs(a)}`),
    }),
  }
  if (scope === 'guest') {
    tools.my_pass = define({
      description: 'Your developer invite: how many apps you may open and your ceilings.',
      input: z.object({}),
      readOnly: true,
      run: (_a, call) => call('GET', '/me'),
    })
  } else {
    Object.assign(tools, {
      overview: define({
        description: 'Service overview: apps, accounts, queue, deliveries and errors in 24 hours.',
        input: z.object({}),
        readOnly: true,
        run: (_a, call) => call('GET', '/overview'),
      }),
      outbound_queue: define({
        description: 'Outgoing mail and each recipient status; filter by app_id, status, q.',
        input: z.object({
          app_id: uuid.optional(),
          status: z
            .enum(['queued', 'delivered', 'bounced', 'suppressed', 'canceled', 'expired'])
            .optional(),
          q: z.string().max(200).optional(),
        }),
        readOnly: true,
        run: (a, call) => call('GET', `/outbound${qs(a)}`),
      }),
      pause_sending: define({
        description: "Stop an app's outbound mail (queued mail waits).",
        input: appId.extend({ reason: z.string().max(500).optional() }),
        run: (a, call) => call('POST', `/apps/${a.app_id}/pause`, { reason: a.reason }),
      }),
      resume_sending: define({
        description: "Resume an app's outbound mail.",
        input: appId,
        run: (a, call) => call('POST', `/apps/${a.app_id}/resume`),
      }),
      list_passes: define({
        description: 'List developer invites (passes) with their guests and app counts.',
        input: z.object({}),
        readOnly: true,
        run: (_a, call) => call('GET', '/passes'),
      }),
      create_pass: define({
        description:
          'Create a developer invite for a friend. Returns the code once; the guest logs in at ' +
          '/console with it.',
        input: createPassSchema,
        run: (a, call) => call('POST', '/passes', a),
      }),
      update_pass: define({
        description:
          'Change a pass: ceilings, features, expiry, or status (suspended/revoked suspends its ' +
          'apps; active resumes them).',
        input: z.object({ pass_id: uuid }).extend(updatePassSchema.shape),
        destructive: true,
        run: ({ pass_id, ...patch }, call) => call('PATCH', `/passes/${pass_id}`, patch),
      }),
    })
  }
  return tools
}

/** Tools for one app's code (API key): what the /v1 API does. */
function appTools() {
  return {
    get_app: define({
      description: 'The app this key belongs to: domain, features, limits.',
      input: z.object({}),
      readOnly: true,
      run: (_a, call) => call('GET', '/app'),
    }),
    send_email: define({
      description:
        'Send an email (Resend compatible). Give html and/or text, or a built-in template ' +
        '({ name, variables, language }); see list_templates.',
      input: z.object({
        from: z.string().max(320),
        to: z.union([z.string(), z.array(z.string()).max(50)]),
        subject: z.string().max(998).optional(),
        html: z.string().optional(),
        text: z.string().optional(),
        cc: z.union([z.string(), z.array(z.string())]).optional(),
        bcc: z.union([z.string(), z.array(z.string())]).optional(),
        reply_to: z.union([z.string(), z.array(z.string())]).optional(),
        template: z
          .object({
            name: z.string(),
            variables: z.record(z.string(), z.unknown()).optional(),
            language: z.enum(['tr', 'en']).optional(),
          })
          .optional(),
        scheduled_at: z.string().optional(),
      }),
      run: (a, call) => call('POST', '/emails', a),
    }),
    get_email: define({
      description: 'Status of a sent email, per recipient.',
      input: z.object({ email_id: uuid }),
      readOnly: true,
      run: (a, call) => call('GET', `/emails/${a.email_id}`),
    }),
    list_emails: define({
      description: 'Recently sent emails, newest first.',
      input: z.object({ limit: z.number().int().min(1).max(100).default(20) }),
      readOnly: true,
      run: (a, call) => call('GET', `/emails${qs(a)}`),
    }),
    list_templates: define({
      description: 'Built-in templates and their variables.',
      input: z.object({}),
      readOnly: true,
      run: (_a, call) => call('GET', '/templates'),
    }),
    list_accounts: define({
      description: 'Mailbox accounts of the app.',
      input: z.object({}),
      readOnly: true,
      run: (_a, call) => call('GET', '/accounts?limit=200'),
    }),
    create_account: define({
      description: 'Open a mailbox. Without a password one is generated and returned once.',
      input: z.object({
        local_part: z.string().max(64),
        domain: z.string().max(253).optional(),
        display_name: z.string().max(200).optional(),
        password: z.string().min(12).max(128).optional(),
      }),
      run: (a, call) => call('POST', '/accounts', a),
    }),
    update_account: define({
      description: 'Change display name, password or forwarding ({ to: [...], keep_copy }).',
      input: z.object({
        account_id: uuid,
        display_name: z.string().max(200).nullable().optional(),
        password: z.string().min(12).max(128).optional(),
        forwarding: z
          .object({ to: z.array(z.string()), keep_copy: z.boolean().optional() })
          .nullable()
          .optional(),
      }),
      run: ({ account_id, ...patch }, call) => call('PATCH', `/accounts/${account_id}`, patch),
    }),
    delete_account: define({
      description: 'Delete a mailbox with all its mail.',
      input: z.object({ account_id: uuid }),
      destructive: true,
      run: (a, call) => call('DELETE', `/accounts/${a.account_id}`),
    }),
    list_messages: define({
      description: "Messages in an account's mailbox (default inbox), newest first.",
      input: z.object({
        account_id: uuid,
        mailbox: z
          .string()
          .max(64)
          .optional()
          .describe('Mailbox role or name, e.g. inbox, sent, junk'),
        limit: z.number().int().min(1).max(100).default(20),
      }),
      readOnly: true,
      run: ({ account_id, ...q }, call) => call('GET', `/accounts/${account_id}/messages${qs(q)}`),
    }),
    get_message: define({
      description: 'One message with its text and html body.',
      input: z.object({ account_id: uuid, message_id: uuid }),
      readOnly: true,
      run: (a, call) => call('GET', `/accounts/${a.account_id}/messages/${a.message_id}`),
    }),
    list_domains: define({
      description: "The app's own domains.",
      input: z.object({}),
      readOnly: true,
      run: (_a, call) => call('GET', '/domains'),
    }),
    add_domain: define({
      description: 'Add an own domain; returns the DNS records to publish.',
      input: z.object({ domain: z.string().min(4).max(253) }),
      run: (a, call) => call('POST', '/domains', a),
    }),
    verify_domain: define({
      description: "Check an own domain's DNS.",
      input: z.object({ domain_id: uuid }),
      run: (a, call) => call('POST', `/domains/${a.domain_id}/verify`),
    }),
    list_webhooks: define({
      description: "The app's webhooks.",
      input: z.object({}),
      readOnly: true,
      run: (_a, call) => call('GET', '/webhooks'),
    }),
    create_webhook: define({
      description: 'Create a signed webhook; returns its secret once.',
      input: z.object({ url: z.url().max(2000), events: z.array(z.enum(WEBHOOK_EVENTS)).min(1) }),
      run: (a, call) => call('POST', '/webhooks', a),
    }),
    delete_webhook: define({
      description: 'Delete a webhook.',
      input: z.object({ webhook_id: uuid }),
      destructive: true,
      run: (a, call) => call('DELETE', `/webhooks/${a.webhook_id}`),
    }),
    send_magic_link: define({
      description: 'Mail a one-time sign-in link to one of your users.',
      input: z.object({
        email: z.string().max(320),
        redirect_url: z.url(),
        language: z.enum(['tr', 'en']).optional(),
      }),
      run: (a, call) => call('POST', '/magic-links', a),
    }),
    verify_magic_link: define({
      description: 'Consume a magic link token; returns whose it was.',
      input: z.object({ token: z.string().min(16).max(200) }),
      run: (a, call) => call('POST', '/magic-links/verify', a),
    }),
    create_invite: define({
      description: 'Create an invite code that lets someone open a mailbox (/v1/signup).',
      input: z.object({
        note: z.string().max(200).optional(),
        local_part: z.string().max(64).optional(),
        max_uses: z.number().int().min(1).max(10_000).optional(),
      }),
      run: (a, call) => call('POST', '/invites', a),
    }),
    list_addresses: define({
      description: '@base-domain send addresses the app holds.',
      input: z.object({}),
      readOnly: true,
      run: (_a, call) => call('GET', '/addresses'),
    }),
    claim_address: define({
      description: 'Claim <local_part>@<base domain> as a send address (needs base domain access).',
      input: z.object({ local_part: z.string().max(64) }),
      run: (a, call) => call('POST', '/addresses', a),
    }),
  }
}

/** Registers the scope's tools; each calls the HTTP API as the connected identity. */
export function registerTools(server: McpServer, scope: McpScope, call: ApiCall): void {
  const tools: Record<string, ToolDef<z.ZodObject>> = scope === 'app'
    ? appTools()
    : managerTools(scope)
  for (const [name, t] of Object.entries(tools)) {
    server.registerTool(
      name,
      {
        description: t.description,
        inputSchema: t.input,
        annotations: {
          readOnlyHint: t.readOnly ?? false,
          destructiveHint: t.destructive ?? false,
          openWorldHint: false,
        },
      },
      async (args: unknown) => asResult(await t.run(args as Record<string, unknown>, call)),
    )
  }
}
