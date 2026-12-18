# biramail developer docs

Guides for developers who send and receive mail through a biramail server. They are written to be
published as-is on the project website.

| Guide | What it covers |
|---|---|
| [Quickstart](quickstart.md) | Create an app, send your first email, check delivery, receive webhooks |
| [Migrating from Resend](migrating-from-resend.md) | Use biramail as a drop-in Resend replacement: SDK, webhooks, error codes, differences |
| [OpenAPI spec](openapi.yaml) | Machine-readable reference of the app API (`/v1`) and the setup endpoints |

The OpenAPI file works with any OpenAPI 3.1 tool, for example to render a reference site
(`npx @redocly/cli build-docs docs/openapi.yaml`) or to generate a client.

Project overview and plans: [PROJECT.md](PROJECT.md) (Turkish). Full feature reference: the main
[README](../README.md) (Turkish).
