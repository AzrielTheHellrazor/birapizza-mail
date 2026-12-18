# biramail developer docs

Guides for running a biramail server and for developers who send and receive mail through one. They are written to be
published as-is on the project website.

| Guide | What it covers |
|---|---|
| [Self-hosting](../install/README.md) | One-command install, the `biramail` command, proxy modes, backups and updates |
| [Install with an AI agent](install-with-ai.md) | A ready prompt and the `--json` steps an agent follows to install and verify a server |
| [Quickstart](quickstart.md) | Create an app, send your first email, check delivery, receive webhooks |
| [Migrating from Resend](migrating-from-resend.md) | Use biramail as a drop-in Resend replacement: SDK, webhooks, error codes, differences |
| [OpenAPI spec](openapi.yaml) | Machine-readable reference of the app API (`/v1`) and the setup endpoints |

The OpenAPI file works with any OpenAPI 3.1 tool, for example to render a reference site
(`npx @redocly/cli build-docs docs/openapi.yaml`) or to generate a client.

Project overview and plans: [PROJECT.md](PROJECT.md) (Turkish). Full feature reference: the main
[README](../README.md) (Turkish).
