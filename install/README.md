# Self-hosting biramail

One command on a fresh Linux server (2 GB RAM, Docker or nothing yet):

```sh
curl -fsSL https://raw.githubusercontent.com/batuyilmazer/birapizza-mail/main/install.sh | sudo sh
```

The installer checks the server (Docker, memory, disk, free ports, outbound port 25), installs
the `biramail` command, and starts the setup wizard. The wizard asks for your domain and writes
the install folder (`/opt/biramail`). Without questions, for scripts and AI agents:

```sh
curl -fsSL .../install.sh | sudo sh -s -- --domain example.com --yes
```

## What you need

- A domain whose DNS you control. `biramail dns` prints every record; with a Cloudflare API
  token (`Zone.DNS` edit) `biramail dns --cloudflare-token <token>` creates them.
- Reverse DNS (PTR) of the server's IP set to the mail host (`mail.example.com`), at your
  hosting provider.
- Outbound port 25. Many providers block it until you ask.
- Free ports 25, 80, 443, 465, 587, 993, 995 (or an existing Traefik, see below).

## The `biramail` command

| Command | What it does |
| --- | --- |
| `biramail setup` | Asks again (Enter keeps the current value) and rewrites the config; secrets stay |
| `biramail up` / `down` / `restart` | Start or stop the stack |
| `biramail status` / `logs [service]` | Containers and their logs |
| `biramail doctor` | Checks DNS, reverse DNS, ports, TLS, HTTPS and blocklists, says how to fix each problem |
| `biramail dns` | DNS records: table, `--format zone` (BIND) or `--json` |
| `biramail update [--tag T]` | Pulls the image, refreshes the compose files, restarts; rolls back if unhealthy |
| `biramail backup` | Database, mail store and config into `/opt/biramail/backups/<time>` (keeps 7) |
| `biramail restore <folder>` | Puts a backup back |
| `biramail admin-token` | Prints the token for the panel at `https://<api host>/console` |

`setup`, `dns` and `doctor` take `--json`: one JSON document on stdout for scripts and agents.

## Install folder

```
/opt/biramail
├── .env                 compose settings: image, host names, proxy (COMPOSE_FILE)
├── app.env              service settings (see .env.example in the repository)
├── db.env               PostgreSQL password
├── docker-compose.yml   app, PostgreSQL, Rspamd + Unbound + Redis
├── compose.caddy.yml    built-in HTTPS (default)
├── compose.traefik.yml  an existing Traefik instead
├── compose.none.yml     your own proxy instead
└── Caddyfile
```

Your own compose changes go into `compose.override.yml`; the next `biramail setup` adds it to
`COMPOSE_FILE`. `update` replaces the shipped compose files and keeps changed ones as `.bak`.

## Proxy modes

- **caddy** (default): Caddy gets Let's Encrypt certificates for the API host, the mail host and
  `autoconfig`/`autodiscover`/`mta-sts.<domain>`; the mail ports use the same certificate.
- **traefik**: `biramail setup --proxy traefik --traefik-network proxy --traefik-entrypoint websecure
  --traefik-certresolver letsencrypt --traefik-acme-dir /path/to/traefik`. The mail ports reuse
  the certificate from Traefik's `acme.json`.
- **none**: the API listens on `127.0.0.1:3000`; put `cert.pem`/`key.pem` of the mail host into
  the `certs` volume yourself.

The mail ports wait for the certificate, so the first start works before DNS is ready; they open
a minute after the proxy gets the certificate.
