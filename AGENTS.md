# AGENTS.md

Guidance for AI coding agents working in this repository, and for agents asked to install
biramail on a server.

## Installing biramail on a server

Follow [docs/install-with-ai.md](docs/install-with-ai.md). In short: run `install.sh` with
`--yes --json`, create DNS with `biramail dns` (optionally `--cloudflare-token`), `biramail up`,
then loop on `biramail doctor --json` until nothing fails. Never print secrets (`app.env`,
`db.env`, the admin token) into chats or logs.

## What this is

biramail is a self-hosted, multi-tenant mail server: a Resend-compatible HTTP API for apps,
inbound and outbound SMTP, JMAP, IMAP and POP3, webhooks and an admin panel. It does not wrap
another mail server; the engine is in this repository.

- `src/` service (Node 22, TypeScript strict, Hono, Drizzle ORM + PostgreSQL, zod, Biome)
  - `routes/` HTTP API (`/v1` for apps, `/admin`, `/console`, `/jmap`, `/mcp`)
  - `smtp/`, `imap/`, `pop3/`, `jmap/`, `outbound/` protocol engines and delivery queue
  - `services/` business logic, `db/schema.ts` tables, `cli/` the `biramail` installer CLI
- `drizzle/` SQL migrations, applied on startup
- `sdk/` TypeScript client (`biramail` on npm, MIT)
- `install/` self-host bundle (compose files, Caddyfile, the `biramail` host command)
- `docs/` developer docs (OpenAPI, quickstart, Resend migration, MCP, AI install); `docs/tr/` the
  Turkish feature reference

## Working on the code

```sh
npm ci
npm run typecheck      # service + SDK
npm run lint           # Biome; npm run format fixes formatting
npm test               # Vitest; needs PostgreSQL in TEST_DATABASE_URL
npm run cli -- --help  # the installer CLI from source
```

Tests run against a real PostgreSQL database
(`TEST_DATABASE_URL=postgres://user:pass@localhost:5432/biramail_test`); CI uses a postgres:16
service.

Conventions:

- Configuration comes from environment variables, validated in `src/config.ts`; document new
  ones in `.env.example`. Nothing install-specific (domains, brand) is hard-coded:
  `MAIL_BASE_DOMAIN` and `BRAND_NAME` come from config, technical identifiers from
  `src/lib/brand.ts`.
- Migrations stay backward compatible for one release (a deploy can roll back to the previous
  image): add columns and tables, do not drop or rename in the same release. Generate them with
  `npm run db:generate`.
- Tenant isolation is the security boundary: every query on app data is scoped to the app.
- Keep `docs/openapi.yaml` in sync when `/v1` changes.
- User-facing text is English in code, wrapped in `t()`, with a Turkish entry in `src/i18n/tr.ts`.
- PRs target `dev`; see CONTRIBUTING.md.
- Semantic commit messages (`feat:`, `fix:`, `docs:`, `refactor:`, `ci:`), one feature per PR.
