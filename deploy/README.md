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

Until the MX cutover the mail ports are published only on 127.0.0.1 high ports
(12525, 12587, 12465, 12143, 12993), so Stalwart keeps 25/465/587/143/993 and
Traefik keeps 80/443. Inbound SMTP (`SMTP_INBOUND_PORT=0`) and outbound
delivery (`OUTBOUND_ENABLED=false`) start switched off.

## MX cutover

Every step needs Batu's approval. MX stays `mail.bira.pizza`; only the owner of
the host ports changes.

1. Certificates: in `.env` set `COMPOSE_PROFILES=certs` and `TRAEFIK_ACME_DIR`
   (the folder holding Traefik's `acme.json`). The `certs` service writes
   `/var/lib/biramail-certs/<domain>/cert.pem` and `key.pem`; the app re-reads
   them hourly.
2. `app.env`:

   ```sh
   SMTP_HOSTNAME=mail.bira.pizza
   SMTP_TLS_KEY_FILE=/var/lib/biramail-certs/mail.bira.pizza/key.pem
   SMTP_TLS_CERT_FILE=/var/lib/biramail-certs/mail.bira.pizza/cert.pem
   SMTP_INBOUND_PORT=2525
   SUBMISSION_PORT=2587
   SUBMISSIONS_PORT=2465
   IMAP_PORT=2143
   IMAPS_PORT=2993
   POP3_PORT=2110      # optional
   POP3S_PORT=2995     # optional
   OUTBOUND_ENABLED=true
   ```

   `docker compose up -d` and test on the local ports first
   (`openssl s_client -starttls smtp -connect 127.0.0.1:12525`).
3. Cut over: stop Stalwart (`docker compose stop` in its folder), then in
   `.env` set `PUBLISH_SMTP=25`, `PUBLISH_SUBMISSION=587`,
   `PUBLISH_SUBMISSIONS=465`, `PUBLISH_IMAP=143`, `PUBLISH_IMAPS=993`
   (with POP3 also `PUBLISH_POP3=110`, `PUBLISH_POP3S=995`) and
   `MAIL_HTTP_HOST=mail.bira.pizza` (after removing Stalwart's Traefik router
   for that host), and `docker compose up -d`.
4. Check that the logs show the real client IP for both an IPv4 and an IPv6
   connection (the app sits on the IPv6 `mail` network for this).

Rollback: clear the `PUBLISH_*` values, `docker compose up -d`, start Stalwart.

### Mail client discovery and MTA-STS (after the cutover)

The app answers Thunderbird autoconfig, Outlook autodiscover, Apple
`.mobileconfig` (`/mobileconfig?email=`), the MTA-STS policy and HTTPS TLS
reports (`/tlsrpt`) on any host that reaches it. To publish them for
`bira.pizza` (needs Batu's approval, DNS changes):

1. DNS (proxy off): `autoconfig`, `autodiscover` and `mta-sts` `.bira.pizza`
   A/AAAA → the server, like `api.mail.bira.pizza`.
2. `.env`: ``DISCOVERY_RULE=Host(`autoconfig.bira.pizza`) || Host(`autodiscover.bira.pizza`) || Host(`mta-sts.bira.pizza`)``,
   then `docker compose up -d` and wait for the certificates.
3. DNS TXT: `_mta-sts.bira.pizza` = `v=STSv1; id=<id>` (any new id whenever
   the policy changes) and `_smtp._tls.bira.pizza` =
   `v=TLSRPTv1; rua=mailto:tls-reports@bira.pizza,https://api.mail.bira.pizza/tlsrpt`.
   Optional SRV records per domain are listed with the domain's DNS records.
4. Start with `MTA_STS_MODE=testing` (default) and switch to `enforce` once
   the TLS reports are clean for a couple of weeks.

Thunderbird also finds `autoconfig.bira.pizza` for `<slug>.bira.pizza` and
custom domains through their MX, so one host covers every domain.
Outbound, the worker honours other domains' MTA-STS policies
(`OUTBOUND_MTA_STS=true`); `false` only logs mismatches.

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

## Backups and alerts

`install-backups.sh` (as root, once; safe to re-run) copies the scripts below
next to the stack and writes `/etc/cron.d/biramail-backup`. Alerts go to ntfy
when `NTFY_URL` and `NTFY_TOPIC` (and `NTFY_TOKEN` for a protected topic) are
set in `app.env`; without them they are only written to the logs.

| Script | When | What |
| --- | --- | --- |
| `backup.sh` | daily 04:45 | `pg_dump -Fc` into `/server/backups/biramail/snapshots/<UTC time>/db.dump`, then new blobs into the shared mirror `/server/backups/biramail/blobs/` and a check that every blob the dump references is there. Snapshots older than 14 days (`KEEP_DAYS`) are deleted; the blob mirror only grows. |
| `offsite.sh` | after `backup.sh` | Copies new blobs and snapshots to Cloudflare R2 (see below). |
| `restore-test.sh` | Sundays 05:30 | Restores the newest dump into a throwaway `postgres:16-alpine` container without network, checks the tables and verifies the SHA-256 of every referenced blob. Fails if the newest snapshot is older than 2 days. Sends a low-priority "ok" too, so silence means something is wrong. |
| `watchdog.sh` | every 5 minutes | Alerts when `app` or `db` is not running and healthy or `https://<host>/health/ready` fails; reminds hourly while it stays down and reports the recovery. |

Logs: `/var/log/biramail-backup.log`, `/var/log/biramail-watchdog.log`.

Restoring by hand:

```sh
cd /server/services/biramail
SNAP=/server/backups/biramail/snapshots/<time>
docker compose stop app
docker compose exec -T db sh -c 'dropdb -U "$POSTGRES_USER" "$POSTGRES_DB" && createdb -U "$POSTGRES_USER" "$POSTGRES_DB"'
docker compose exec -T db sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner' < "$SNAP/db.dump"
cp -a -n /server/backups/biramail/blobs/. "$(docker volume inspect -f '{{.Mountpoint}}' biramail-data)/blobs/"
docker compose start app
```

### Off-site copies (Cloudflare R2)

`offsite.sh` runs at the end of `backup.sh` when
`/server/services/biramail/offsite.env` exists (root, mode 600; variables are
listed at the top of the script). It only sends PUT requests with
`If-None-Match: *`: no listing, reading or deleting, and nothing is
overwritten. What was uploaded is remembered in
`/server/backups/biramail/offsite/`, so each file goes up once. With
`OFFSITE_ENCRYPTION_KEY_FILE` set, files are encrypted with
`openssl enc -aes-256-cbc -pbkdf2 -iter 200000` first and get a `.enc` suffix.
Keep a copy of that key somewhere other than the server, or the off-site copy
cannot be read.

Retention lives in the bucket, not in the script:

| Bucket rule | Prefix | Setting |
| --- | --- | --- |
| Lifecycle `snapshots-35d` | `snapshots/` | delete 35 days after upload |
| Lock `snapshots-30d` | `snapshots/` | no delete or overwrite for 30 days |
| Lock `blobs-90d` | `blobs/` | no delete or overwrite for 90 days |

Blobs are never deleted, the same as in the local mirror.

Staying inside the R2 free tier (10 GB-month storage, 1M Class A and 10M
Class B operations a month, free egress): the bucket must use the Standard
storage class (Infrequent Access has no free tier). The script refuses to
upload, and alerts, when blobs plus 35 daily dumps would pass
`OFFSITE_MAX_BYTES` (8 GiB), and makes at most `OFFSITE_MAX_PUTS` (20000)
PUTs a run, about 620k a month at most.

Restoring from R2: download the files with any S3 client (an R2 token with
read access), decrypt each `.enc` file with
`openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass file:<key> -in <f>.enc -out <f>`,
put them back under `/server/backups/biramail/` and follow the steps above.

## Manual operations

```sh
cd /server/services/biramail
docker compose ps
docker compose logs -f app
# roll back by hand to an earlier commit:
sed -i 's/^BIRAMAIL_TAG=.*/BIRAMAIL_TAG=<sha>/' .env && docker compose up -d --wait
```

Re-run the last deploy from GitHub: Actions → Deploy → Run workflow (main only).
