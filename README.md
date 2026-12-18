# biramail

A self-hosted, multi-tenant mail server with a Resend-compatible API.

biramail gives each of your apps its own isolated mail tenant: an API key, a sub-domain
(`shop.example.com`), mailboxes, custom domains and webhooks. Apps send transactional mail
through an HTTP API that speaks Resend's shapes. People read their mail in any client over IMAP,
POP3 or JMAP. biramail runs the whole engine itself (inbound MX, outbound queue with DKIM and
direct delivery, storage, protocols) and does not wrap another mail server.

One command installs it on a Linux server:

```sh
curl -fsSL https://raw.githubusercontent.com/batuyilmazer/birapizza-mail/main/install.sh | sudo sh
```

## Features

- **Apps as tenants.** Each app is isolated: its own API keys, accounts, domains, limits and
  logs. Apps get `<slug>.<your domain>` with no extra DNS, and can add custom domains (TXT
  verification, per-domain DKIM).
- **Send API.** `POST /v1/emails` with Resend's request and error shapes, batch send,
  idempotency keys, scheduled send and cancel, delivery TTL, open and click tracking, ready-made
  templates (verification code, magic link, notice). The official `resend` SDK works by pointing
  it at biramail.
- **Outbound delivery.** Queue with retries, per-domain DKIM, direct MX delivery, bounce and
  complaint handling, suppression list, IP warm-up and per-provider pacing, outbound spam guard,
  List-Unsubscribe.
- **Inbound mail.** SMTP MX with SPF, DKIM and DMARC checks, Rspamd spam filtering, per-IP
  limits, forwarding with SRS, plus addressing, catch-all, auto-replies and rules.
- **Signed webhooks** for delivery, bounce, complaint, open, click and inbound events.
- **Mail clients.** IMAP (with IDLE, QUOTA and more), POP3, SMTP submission and JMAP (RFC 8620 and
  8621, push). Autoconfig, Autodiscover, Apple profiles and MTA-STS are served for you.
- **App building blocks.** Magic links and invite codes for your apps' own users.
- **Admin console** at `/console`: apps, accounts, domains, webhooks, logs, outbound queue and
  developer passes for friends who build on your server.
- **MCP server** at `/mcp`, with OAuth, so AI assistants can set up apps and send mail.
- **English and Turkish** UI and templates (`DEFAULT_LANGUAGE`).

## Install

You need a Linux server with 2 GB of RAM, a domain whose DNS you control, outbound port 25 and
reverse DNS for the server's IP. The installer checks these, installs Docker if you want, and
asks for your domain:

```sh
curl -fsSL https://raw.githubusercontent.com/batuyilmazer/birapizza-mail/main/install.sh | sudo sh
biramail dns        # the DNS records to add (or --cloudflare-token to create them)
biramail up
biramail doctor     # checks DNS, ports, TLS and blocklists, and says how to fix problems
```

Non-interactive, for scripts and AI agents:

```sh
curl -fsSL .../install.sh | sudo sh -s -- --domain example.com --yes --json
```

HTTPS comes from a bundled Caddy by default; `--proxy traefik` uses an existing Traefik instead.
Details: [install/README.md](install/README.md). Installing with an AI agent:
[docs/install-with-ai.md](docs/install-with-ai.md).

## Use it from an app

Create an app in the console (or with `biramail` over MCP), then:

```ts
import { Biramail } from 'biramail'

const mail = new Biramail(process.env.BIRAMAIL_API_KEY, { baseUrl: 'https://api.example.com' })

await mail.emails.send({
  from: 'Shop <hello@shop.example.com>',
  to: 'customer@example.org',
  subject: 'Your order shipped',
  html: '<p>It is on the way.</p>',
})
```

Or with plain HTTP:

```sh
curl https://api.example.com/v1/emails \
  -H "Authorization: Bearer $BIRAMAIL_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"from":"hello@shop.example.com","to":"customer@example.org","subject":"Hi","text":"Hello"}'
```

## Documentation

| Guide | |
| --- | --- |
| [Quickstart](docs/quickstart.md) | Create an app, send, check delivery, receive webhooks |
| [Migrating from Resend](docs/migrating-from-resend.md) | Drop-in replacement: SDK, webhooks, differences |
| [OpenAPI spec](docs/openapi.yaml) | Reference of the app API (`/v1`) and setup endpoints |
| [Self-hosting](install/README.md) | Install folder, `biramail` command, proxy modes, backups |
| [Install with AI](docs/install-with-ai.md) | Ready prompt and JSON contract for AI agents |
| [MCP server](docs/mcp.md) | Connecting AI assistants, tools, OAuth |
| [SDK](sdk/README.md) | TypeScript client |
| [Turkish reference](docs/tr/reference.md) | The full feature reference, in Turkish |

All service settings are environment variables, documented in [.env.example](.env.example).

## Development

```sh
cp .env.example .env    # set DATABASE_URL, ADMIN_TOKEN and MAIL_BASE_DOMAIN
npm ci
npm run dev             # applies migrations on startup
npm run lint && npm run typecheck && npm test   # tests need PostgreSQL in TEST_DATABASE_URL
```

See [CONTRIBUTING.md](CONTRIBUTING.md). Security issues: [SECURITY.md](SECURITY.md).

## License

The service is licensed under the [GNU Affero General Public License v3.0](LICENSE)
(AGPL-3.0-only). If you modify it and offer it to others over a network, you must offer them the
source of your modified version. The SDK in [`sdk/`](sdk/) is [MIT](sdk/LICENSE) licensed, so apps
that use it can pick any license.
