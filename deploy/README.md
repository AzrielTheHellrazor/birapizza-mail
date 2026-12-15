# Deploying biramail

`main` is production: every push to `main` runs the full CI, builds an image
(`ghcr.io/batuyilmazer/birapizza-mail:<commit sha>` and `:main`) and deploys it
to the devserver. Development happens on `dev`; `main` only moves through a
release PR (`dev` → `main`).

## Branch flow

| Branch | Who pushes | What runs |
| --- | --- | --- |
| `feat/*`, `fix/*`, ... | developers / agents | CI on the PR |
| `dev` | merged PRs only | CI (`ci.yml`) |
| `main` | release PR from `dev`, merged by Batu | `deploy.yml`: CI → image → deploy |

Never push or merge anything else into `main`: whatever lands there goes live.

## What runs on the server

`/server/services/biramail` holds a Compose project with two containers:

- `app`: this service, on the internal Compose network plus Traefik's `proxy`
  network. Traefik serves it at `https://api.mail.bira.pizza` (Let's Encrypt).
- `db`: its own PostgreSQL 16, reachable only from `app`.

No host ports are published, so Stalwart keeps 25/465/587/143/993/4190 and
Traefik keeps 80/443. Inbound SMTP (`SMTP_INBOUND_PORT=0`) and outbound
delivery (`OUTBOUND_ENABLED=false`) start switched off; turn them on in
`app.env` when the MX cutover is planned.

| File | Content | Changed by |
| --- | --- | --- |
| `docker-compose.yml` | copy of `deploy/docker-compose.yml` from the deployed commit | each deploy |
| `.env` | `BIRAMAIL_HOST`, `TRAEFIK_ENTRYPOINT`, `BIRAMAIL_TAG` | `BIRAMAIL_TAG` by each deploy |
| `app.env` | `DATABASE_URL`, `ADMIN_TOKEN`, feature switches | by hand only |
| `db.env` | Postgres user, db name and password | by hand only |
| `deploy.sh` | copy of `deploy/remote-deploy.sh` | `server-setup.sh` |

Data lives in the named volumes `biramail-data` (blobs) and `biramail-pg`.

## How a deploy works

1. The workflow connects as `root` with a dedicated key. In
   `authorized_keys` that key is bound to `deploy.sh` as a forced command with
   `restrict`, so it cannot open a shell or forward anything.
2. It sends `deploy <sha>`, a short-lived GHCR token and the compose file.
3. `deploy.sh` pulls the image, runs `docker compose up -d --wait` and waits
   for the health checks (`/health/ready`, Postgres `pg_isready`).
4. If the new version does not become healthy, it restores the previous
   compose file and tag and starts that again; the workflow fails.

Migrations run when the app starts. A rollback restarts the old image, so
migrations must stay backward compatible (add, don't rename or drop in the
same release).

## One-time setup

### 1. Server (as root on the devserver)

```sh
git clone https://github.com/batuyilmazer/birapizza-mail /tmp/biramail-setup   # or copy deploy/
sh /tmp/biramail-setup/deploy/server-setup.sh "<deploy public key>" api.mail.bira.pizza
```

It creates the folder, generates the Postgres password and `ADMIN_TOKEN`,
installs `deploy.sh` and adds the deploy key. Check that `TRAEFIK_ENTRYPOINT`
in `.env` matches Traefik's HTTPS entrypoint name (`https` on the devserver).

### 2. DNS

`api.mail.bira.pizza` A → 178.105.247.37 and AAAA → 2a01:4f8:c015:18db::1,
proxy off (Cloudflare's free certificate does not cover a second-level
subdomain; Traefik gets its own Let's Encrypt certificate).

### 3. GitHub

- Settings → Environments → New environment `production`:
  - Deployment branches: *Selected branches* → `main`.
  - Secret `DEPLOY_SSH_KEY`: the deploy private key.
  - Secret `DEPLOY_KNOWN_HOSTS`: output of `ssh-keyscan -t ed25519 178.105.247.37`.
- Settings → Secrets and variables → Actions → Variables:
  - `DEPLOY_ENABLED` = `true` (the kill switch: anything else skips deploys).
  - `DEPLOY_PUBLIC_HOST` = `api.mail.bira.pizza` (enables the public health check).
  - Optional: `DEPLOY_SSH_HOST`, `DEPLOY_SSH_USER`, `DEPLOY_PLATFORM`
    (`linux/arm64` on an ARM server).
- Settings → Branches → protect `main`: require a pull request and the
  `check` status; protect `dev` the same way.

## Manual operations

```sh
cd /server/services/biramail
docker compose ps
docker compose logs -f app
# roll back by hand to an earlier commit:
sed -i 's/^BIRAMAIL_TAG=.*/BIRAMAIL_TAG=<sha>/' .env && docker compose up -d --wait
```

Re-run the last deploy from GitHub: Actions → Deploy → Run workflow (main only).
