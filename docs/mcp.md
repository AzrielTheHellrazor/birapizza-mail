# MCP server

Every biramail server is also a remote [MCP](https://modelcontextprotocol.io) server at
`https://<api host>/mcp` (Streamable HTTP, stateless). AI assistants can use it to set up apps,
send mail, read logs and manage accounts. MCP adds no new permissions: each tool calls the
service's own HTTP API with the caller's credentials.

## Credentials and tools

| Credential | Scope | Example tools |
| --- | --- | --- |
| `ADMIN_TOKEN` | operator | `setup_app`, `list_apps`, `update_app`, keys, domains, addresses, webhooks, `search_logs`, `overview`, `outbound_queue`, `pause_sending`, `create_pass` |
| `bmg_...` guest key (made on the console's MCP page) | guest | the operator's app tools, limited to the guest's own apps and pass limits, `my_pass` |
| `bm_...` app API key | one app | `send_email`, `get_email`, `list_templates`, accounts, messages, domains, webhooks, magic links, invite codes, addresses |
| `bmo_...` OAuth access token | what the user granted | same as the identity behind it |

Destructive tools (delete, cancel) carry `destructiveHint`. The resource `biramail://guide` is
a short developer guide, and the prompt `add_email_to_project` walks an assistant through adding
email to a codebase.

## Connecting

With a key, for example in Claude Code:

```sh
claude mcp add --transport http biramail https://api.example.com/mcp \
  --header "Authorization: Bearer <key>"
```

Without a key, through OAuth: add `https://api.example.com/mcp` as a custom connector in your
client (claude.ai, Claude Desktop or mobile, or `claude mcp add --transport http biramail
https://api.example.com/mcp` and then Authenticate in `/mcp`). The server signs you in through
the console and asks whether to grant access to everything or to one app.

## OAuth details

biramail is its own OAuth 2.1 authorization server.

- Discovery: an unauthenticated request to `/mcp` returns `401` with
  `WWW-Authenticate: Bearer resource_metadata=...`; metadata is served at
  `/.well-known/oauth-protected-resource[/mcp]` (RFC 9728) and
  `/.well-known/oauth-authorization-server` (RFC 8414).
- Client registration: dynamic registration (`POST /oauth/register`, public clients only, 30 per
  hour per IP) or a Client ID Metadata Document (an https `client_id`, fetched and cached for 24
  hours). Loopback redirect URIs match on any port.
- `POST /oauth/token` supports `authorization_code` (S256 PKCE required, codes live 5 minutes and
  are single use; reuse revokes the grant) and `refresh_token` (rotated on every use). Access
  tokens last 1 hour, refresh tokens 30 days. `POST /oauth/revoke` follows RFC 7009.
- Grants are listed on the console's MCP page and can be revoked there.

## Installing biramail with an AI agent

That is a different flow, through the `biramail` CLI rather than this server: see
[install-with-ai.md](install-with-ai.md).
