# Install biramail with an AI agent

biramail's installer is built so an AI agent with a shell on your server (Claude Code, Codex,
Cursor, or any agent that can run commands over SSH) can do the whole install and verify it.
Every step has a non-interactive form and prints one JSON document with `--json`, so the agent
reads results instead of guessing from text.

The agent does the server work. You stay in charge of the things only you can do: DNS at your
provider (unless you give a Cloudflare token), reverse DNS at your hosting provider, and asking
the provider to open outbound port 25 if it is blocked.

## The prompt

Copy this into your agent, after filling in the first lines.

```text
Install biramail (self-hosted mail server, https://github.com/batuyilmazer/birapizza-mail) on
this server.

Domain: example.com
Mail host: mail.example.com      (default mail.<domain>)
API host: api.example.com        (default api.<domain>)
Let's Encrypt email: me@example.org
Proxy: caddy                     (caddy = built in; traefik if one already runs here; none)
Cloudflare API token: <optional, Zone.DNS edit for the domain; leave empty to get a list>

Follow docs/install-with-ai.md in that repository:
1. Run the installer non-interactively with my answers and --json, and read its result.
2. Create the DNS records with the Cloudflare token if I gave one; otherwise show me the
   records as a table and wait until I say they are added.
3. Start the stack and wait until it is healthy.
4. Run `biramail doctor --json` and fix what you can on this server. For anything that needs me
   (DNS, reverse DNS, port 25 at the provider), tell me exactly what to set, then run doctor
   again until it has no failures.
5. Give me the panel URL and tell me how to read the admin token. Do not print the token or
   any other secret in the chat.
```

## Steps for the agent

### 1. Install and configure

```sh
curl -fsSL https://raw.githubusercontent.com/batuyilmazer/birapizza-mail/main/install.sh \
  | sudo sh -s -- --no-start --domain example.com --acme-email me@example.org --proxy caddy --yes --json
```

- `--yes` means nothing is asked; missing answers get defaults (`mail.<domain>`,
  `api.<domain>`, detected public IPs). Pass `--install-docker` to install Docker without asking.
- With `--json`, the setup step prints a JSON document on stdout (the installer's checks are
  on stderr). Its shape:

```json
{
  "ok": true,
  "dir": "/opt/biramail",
  "answers": { "domain": "example.com", "mailHost": "mail.example.com", "apiHost": "api.example.com", "proxy": "caddy", "publicIps": ["203.0.113.7"] },
  "files": [{ "path": ".env", "status": "written" }],
  "dns": [{ "type": "MX", "name": "example.com", "value": "mail.example.com", "priority": 10, "purpose": "receive mail for the domain" }],
  "ptr": [{ "ip": "203.0.113.7", "value": "mail.example.com" }],
  "panel_url": "https://api.example.com/console",
  "next_steps": ["..."]
}
```

  On bad answers: `{ "ok": false, "error": { "problems": ["domain: \"x\" is not a domain"] } }`
  and exit code 1.
- Re-running `biramail setup ... --yes --json` is safe: secrets and hand-made settings stay.
  The answers are in `/opt/biramail/.env` and `/opt/biramail/app.env`.
- If `publicIps` is empty or wrong (NAT, several interfaces), run setup again with
  `--ip <address>` (repeatable).

### 2. DNS

```sh
biramail dns --json                                  # records + ptr + dkim_ready
biramail dns --cloudflare-token "$CF_TOKEN" --json   # create/update them on Cloudflare
biramail dns --format zone                           # BIND zone file for other providers
```

- Records marked `"optional": true` are nice to have (mail client discovery, MTA-STS, SRV).
- The DKIM record exists only after the first app is created (`dkim_ready: false` before).
  Run `biramail dns` again after step 4.
- Cloudflare: records are created unproxied (DNS only). Only TXT records of the same kind
  (SPF, DMARC, DKIM, MTA-STS) are replaced; other TXT records stay. The result lists
  `created`, `updated` (with the old value), `unchanged` and `skipped` per record.
- Reverse DNS (PTR) is not in the zone: the user sets it in the hosting provider's panel.

### 3. Start

```sh
biramail up        # exit code 0 once /health/ready answers
biramail status
biramail logs app  # follow logs (Ctrl-C to stop)
```

HTTPS certificates are issued once DNS points to the server; the mail ports (25, 465, 587, 993,
995) open about a minute later. Starting before DNS is ready is fine.

### 4. Verify

```sh
biramail doctor --json
```

```json
{
  "ok": false, "failed": 1, "warned": 0,
  "checks": [
    { "id": "dns.ptr.203.0.113.7", "title": "Reverse DNS of 203.0.113.7", "status": "fail",
      "detail": "is static.7.113.0.203.example.net",
      "fix": "Ask your hosting provider (or use its panel) to set the PTR of 203.0.113.7 to mail.example.com." }
  ]
}
```

- `status` is `ok`, `warn`, `fail` or `skip`; every `warn`/`fail` has a `fix`. Exit code is 1
  while anything fails.
- Check ids: `dns.host.<host>`, `dns.mx`, `dns.spf`, `dns.dkim`, `dns.dmarc`, `dns.ptr.<ip>`,
  `net.outbound25`, `net.port25|465|587|993`, `tls.mail`, `http.health`,
  `reputation.blocklists`.
- DNS changes can take minutes to show up; wait and run doctor again rather than changing
  records twice.

### 5. Hand over

- Panel: `https://<api host>/console`. The admin token is printed by `biramail admin-token`;
  tell the user to run it themselves, or put it straight into a password manager. Never paste
  it into a chat or a log.
- After the user creates the first app in the panel (or via the MCP server below), run
  `biramail dns` again and add the DKIM record.

## After the install: the MCP server

The running service has its own MCP server at `https://<api host>/mcp`. An agent connected to
it can create apps, domains, API keys and webhooks, and wire email into a codebase (see the
`add_email_to_project` prompt it serves). Connect with OAuth (sign in through the panel) or with
`claude mcp add --transport http biramail https://<api host>/mcp`.

## Day two

```sh
biramail update               # pulls the image, refreshes compose files, rolls back if unhealthy
biramail backup               # database + mail store + config, keeps 7 in /opt/biramail/backups
biramail restore <folder>
```
