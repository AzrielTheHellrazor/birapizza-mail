# Contributing to biramail

Thanks for helping. Bug reports, fixes, docs and new features are all welcome.

## Before you start

- For anything larger than a small fix, open an issue first so we can agree on the approach.
- Security problems go through [SECURITY.md](SECURITY.md), not public issues.

## Set up

You need Node 22 and PostgreSQL 16.

```sh
git clone https://github.com/batuyilmazer/birapizza-mail.git
cd birapizza-mail
npm ci
cp .env.example .env     # set DATABASE_URL, ADMIN_TOKEN and MAIL_BASE_DOMAIN
npm run dev              # applies migrations on startup
```

Tests run against a real database:

```sh
createdb biramail_test
export TEST_DATABASE_URL=postgres://user:pass@localhost:5432/biramail_test
npm run lint && npm run typecheck && npm test
```

The installer CLI runs from source with `npm run cli -- --help`; the self-host bundle is in
`install/`.

## Pull requests

- Branch from `dev` and open the PR against `dev`. `main` is the released branch.
- One feature or fix per PR, with tests for new behavior.
- Semantic commit messages: `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `ci:`.
- CI must pass: Biome, the TypeScript check for the service and the SDK, and the test suite.

## Conventions

- Configuration comes from environment variables validated in `src/config.ts`. Document new ones
  in `.env.example`. Nothing install-specific (domains, brand names) is hard-coded.
- Migrations (`npm run db:generate` after editing `src/db/schema.ts`) stay backward compatible
  for one release, because a failed deploy rolls back to the previous image: add columns and
  tables, and drop or rename only in a later release.
- Tenant isolation is the security boundary: every query on app data is scoped to its app.
- User-facing text is English in code and translated in `src/i18n/tr.ts`; a test checks that
  every `t()` string has a Turkish entry.
- When `/v1` changes, update `docs/openapi.yaml` (`npx @redocly/cli lint docs/openapi.yaml`).

[AGENTS.md](AGENTS.md) has a map of the code, also handy for humans.

## License

By contributing you agree that your contributions are licensed under the project's licenses:
AGPL-3.0-only for the service and MIT for the SDK in `sdk/`.
