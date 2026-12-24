# Deploying Last Thaw to AWS Lightsail

Last Thaw runs on its **own, dedicated Lightsail instance**. It never shares the
instance, database or Caddy config used by boatbuildlog.com.

## What exists (created 2026-10-13)

| Thing | Value |
|---|---|
| Instance | `lastthaw-prod`, Ubuntu 24.04, 4 GB / 2 vCPU (`medium_3_0`, $24/mo), us-east-1a |
| Static IP | `lastthaw-ip` = **44.221.111.218** |
| Firewall | TCP 22, 80, 443 |
| SSH | `ssh -i ~/.ssh/lastthaw-aws ubuntu@44.221.111.218` (Lightsail key pair `lastthaw-aws`) |
| DNS | Route 53 zone for lastthaw.com: `A @` and `A www` → 44.221.111.218; SES DKIM/SPF/DMARC records |
| Email | Postmark server `Last Thaw` (ID 21125344), sender domain `lastthaw.com` with DKIM (`20261016143914pm._domainkey`) and Return-Path (`pm-bounces` CNAME) verified; the server API token is `SMTP_USER` and `SMTP_PASS` in the box's `.env`, host `smtp.postmarkapp.com:587`. SES identity still exists but is unused. |
| Code on the box | bare repo `~/lastthaw.git`, working checkout `~/lastthaw`, env file `~/lastthaw/.env` |

Mailboxes: Migadu (same account as boatbuildlog.com), domain `lastthaw.com` active since 2026-10-16 with MX, three DKIM CNAMEs, SPF `include:spf.migadu.com` and client discovery records in Route 53. Mailbox `admin@lastthaw.com` (alias `postmaster@`): IMAP imap.migadu.com:993 TLS, SMTP smtp.migadu.com:465 TLS, webmail https://webmail.migadu.com, username is the full address. Postmark still sends the app's transactional mail from noreply@.

Community: public Discord server `Last Thaw` (id 1560675090151252082), owned by the Discord account with username `lastthawadmin` (display name Last Thaw, signed up with admin@lastthaw.com). Permanent invite https://discord.gg/5MTKKnh33U, linked from `apps/web/src/components/social.tsx`. Kept low-key during the beta.

Mail moved from SES to Postmark on 2026-10-16 because SES was still in the sandbox and rejected unverified recipients. The Postmark account is on the Basic tier, 10,000 messages a month, shared with boatbuildlog.com's server.

## Deploy a new version

From your machine, with the `prod` git remote (`ubuntu@44.221.111.218:lastthaw.git`):

```bash
bash deploy/push.sh
```

That pushes `main` to the server and runs `deploy/deploy.sh` there, which pulls, builds the
images, applies migrations and restarts `api`, `worker`, `web` and `caddy`. Caddy obtains the
TLS certificate for lastthaw.com automatically. Once the deploy succeeds the script also pushes `main` to
GitHub (`origin`); if only that push fails it prints a warning and the site stays deployed.

## Processes

`api` (two replicas, round-robin via Caddy), `worker` (timers, ticks, scheduler), `ai` (AI tribes' decisions on their own
cadence), `pgbouncer` (transaction pooling in front of Postgres; apps connect through it, migrations go direct), `postgres`,
`redis`, `web` (static build), `caddy` (TLS + routing). Scale the API with `--scale api=3` or by editing `replicas`.

## Useful commands on the server

```bash
cd ~/lastthaw
docker compose -f docker-compose.yml -f docker-compose.prod.yml --profile app ps
docker compose -f docker-compose.yml -f docker-compose.prod.yml logs -f api worker
docker compose -f docker-compose.yml -f docker-compose.prod.yml exec postgres psql -U lastthaw lastthaw
```

Make yourself an admin (fair-play review page at /admin):

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml exec postgres psql -U lastthaw lastthaw -c "update users set is_admin = true where email = 'you@example.com'"
```

## Backups

`deploy/backup.sh` runs nightly from cron on the server: `pg_dump`, gzip, AES-256 encryption with the key in
`~/.backup.key`, upload to the private S3 bucket named by `BACKUP_BUCKET` in `.env` (objects expire after 30 days).
`deploy/restore-check.sh` runs monthly: it pulls the newest backup, restores it into a scratch database and fails loudly
if it looks empty. Both run from `deploy/crontab`, which `deploy/deploy.sh` installs whole on every deploy
(`crontab deploy/crontab`), together with the Matomo archiving job. Add or change cron jobs in that file and deploy;
never edit the crontab on the box by hand, because the next deploy replaces it (and a hand-installed line once replaced
the whole crontab and stopped the backups for two days).

Keep a copy of `~/.backup.key` off the server (Matt has one in `~/.ssh/lastthaw-backup.key`). The upload uses the
`lastthaw-backup` IAM user, which can only write to that bucket.

## Analytics

Matomo runs on the same box at https://stats.lastthaw.com (`matomo` and `matomo-db` services in `docker-compose.prod.yml`,
`MATOMO_DB_PASSWORD` in `.env`). The site loads the tracker from there with cookies disabled and Do Not Track honoured.
First visit after deploy: open https://stats.lastthaw.com, finish the installer (database host `matomo-db`, user and
database `matomo`, password from `.env`, table prefix `matomo_`), create the site "Last Thaw" with URL https://lastthaw.com
(it must get site id 1), and set up the admin login. Nothing else needs changing.

## Secrets and firewall

`.env` on the server holds `POSTGRES_PASSWORD` and `REDIS_PASSWORD` (random); the compose files read them for Postgres,
PgBouncer, Redis and every service URL. Rotate with `openssl rand -hex 24`, `alter user lastthaw password '...'` in
Postgres, then `bash deploy/deploy.sh`. SSH (port 22) is open only to Matt's address in the Lightsail firewall; change it
with `aws lightsail put-instance-public-ports`. The API container runs as the unprivileged `node` user.

## Rebuilding from scratch

The instance, static IP, firewall, DNS and SES setup were created with small Node scripts using the
AWS SDK (default profile in `~/.aws`). Doing it by hand: create an Ubuntu 24.04 instance named
`lastthaw-prod`, attach a static IP, open 22/80/443, point the A records at it, install Docker
(`curl -fsSL https://get.docker.com | sudo sh`), create `~/lastthaw.git` as a bare repo, clone it to
`~/lastthaw`, copy `.env.example` to `.env` with production values, then run `bash deploy/deploy.sh`.
