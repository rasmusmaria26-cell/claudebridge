# Production deployment

## Render + Supabase

For a low-cost public deployment, run the API as a Render Docker Web Service,
the dashboard as a Render Static Site, and PostgreSQL on Supabase.

### Backend Web Service

Set the Render service root directory to `backend`, Docker build context to `.`,
and Dockerfile path to `Dockerfile`. Use `/api/v1/health` as the health-check
path. On Render's free tier, use this Docker Command to migrate before starting:

```sh
/bin/sh -c alembic upgrade head && exec uvicorn app.main:app --host 0.0.0.0 --port $PORT
```

Set `DATABASE_URL` to Supabase's **Session pooler** URI with the SQLAlchemy
driver prefix and TLS enabled:

```text
postgresql+psycopg://postgres.PROJECT_REF:URL_ENCODED_PASSWORD@POOLER_HOST:5432/postgres?sslmode=require
```

Do not include brackets around the password. Percent-encode special password
characters. Set `APP_ENV=production`, a generated `JWT_SECRET`,
`TRUST_PROXY_HEADERS=true`, and `MCP_ALLOWED_HOSTS` to the Render API hostname.

### Security headers (CSP)

- **API (FastAPI):** every `/api/` and `/mcp` response carries
  `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'` automatically.
- **Docker Compose dashboard:** `frontend/nginx.conf` sets the dashboard CSP.
- **Render Static Site:** Render does not read `nginx.conf`. In the static site's
  **Settings > Headers** add these (path `/*`), replacing the API host if yours differs:

  | Header | Value |
  |---|---|
  | `Content-Security-Policy` | `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self' https://claudebridge-backend-sg.onrender.com wss://claudebridge-backend-sg.onrender.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'` |
  | `X-Content-Type-Options` | `nosniff` |
  | `X-Frame-Options` | `DENY` |
  | `Referrer-Policy` | `no-referrer` |
  | `Permissions-Policy` | `camera=(), microphone=(), geolocation=()` |

  `'unsafe-inline'` is for styles only (Framer Motion writes inline `style` attributes); scripts
  are same-origin only. The two Google origins exist because `index.html` loads Google Fonts;
  self-hosting the fonts would let you drop them.
- Verify after deploy: `curl -sI https://<dashboard>.onrender.com/ | grep -i content-security`,
  then open the site with the browser console visible and confirm there are no CSP violations
  (sign-in, WebSocket status and fonts all working).

### Database connection settings

Defaults need no configuration. All of these are optional:

| Variable | Default | Purpose |
|---|---|---|
| `DB_POOL_SIZE` / `DB_MAX_OVERFLOW` | `5` / `10` | API connection pool. Keep `size + overflow` below the pooler's client limit. |
| `DB_POOL_RECYCLE` | `1800` | Seconds before a pooled connection is replaced. |
| `DIRECT_DATABASE_URL` | unset | Session or direct (port 5432) URL for the migration advisory lock, the `LISTEN` thread and Alembic. Falls back to `DATABASE_URL`. |
| `DB_TRANSACTION_POOLER` | `false` | Set `true` only when `DATABASE_URL` is a Supavisor **transaction** pooler (port 6543): disables psycopg prepared statements. |

Stay on the Session pooler unless connections run out. If you move the API to
port 6543, set `DB_TRANSACTION_POOLER=true` **and** `DIRECT_DATABASE_URL` to the
5432 URL, because `pg_advisory_lock` (migrations) and `LISTEN` need a
session-level connection. The code was audited for other session features:
`pg_advisory_xact_lock` and `set_config(..., true)` are transaction-scoped and safe.
`pool_pre_ping` stays on so the first request after a dropped connection still succeeds.

`GET /api/v1/health/live` answers without touching the database (process
liveness); `/api/v1/health` also checks the database. Point Render's health check
at `/health/live` only once an uptime monitor watches `/health`.

### Region and cold starts

Put the Render service and the Supabase project in the **same region**. Every
request makes several sequential database round trips, so a cross-region gap
(for example Tokyo to Singapore, about 70 ms each way) is multiplied by the
query count and dominates latency more than any code. The current deployment
runs both in Singapore (Render Singapore, Supabase `ap-southeast-1`).

Render's free tier spins a service down after about 15 minutes idle; the next
request then waits for a cold start (tens of seconds). To avoid it, add a free
external monitor (for example UptimeRobot or cron-job.org) that requests
`https://claudebridge-backend-sg.onrender.com/api/v1/health` every 5 minutes.
The monitor must not send credentials. This keeps the service warm; it does not
add capacity.

Measure before and after any change with the stdlib probe (the access token is
read from the environment, never from arguments):

```sh
python scripts/latency_probe.py --base-url https://claudebridge-backend-sg.onrender.com
CLAUDEBRIDGE_TOKEN=<access token> python scripts/latency_probe.py --base-url ... --workspace-id <uuid>
python scripts/latency_probe.py --base-url ... --cold   # idles 16 min, then times one cold start
```

### Dashboard Static Site

Create a separate Render Static Site from the same repository:

```text
Root Directory: frontend
Build Command: npm ci && npm run build
Publish Directory: dist
```

Set these build-time environment variables, replacing the hostname if the API
service uses another name:

```text
VITE_API_BASE_URL=https://claudebridge-backend-sg.onrender.com/api/v1
VITE_WS_URL=wss://claudebridge-backend-sg.onrender.com/api/v1/ws
```

After Render assigns the static-site URL, set both the backend's `CORS_ORIGINS` and `DASHBOARD_URL` to
that exact `https://...onrender.com` origin (replace the temporary `*`). `DASHBOARD_URL` tells the
ORCA plugin where **Open in Web Dashboard** should navigate when the UI is hosted separately from the API.

ClaudeBridge runs as one Docker Compose stack: Caddy terminates HTTPS, FastAPI serves REST/MCP/WebSockets, nginx serves the React dashboard, and PostgreSQL stores persistent state. Only Caddy publishes host ports.

## Prerequisites

- Docker Engine/Desktop with Compose v2.
- A Linux host or Docker Desktop, DNS `A`/`AAAA` record, and firewall access to TCP 80/443.
- Persistent disk for Docker volumes and a separate off-host backup destination.

The checked-in stack is suitable for a single-host deployment. It does not provision a cloud VM, managed PostgreSQL, DNS, or an external backup bucket; those remain operator infrastructure choices.

## Configure and start

```bash
git clone <repository-url> ClaudeBridge
cd ClaudeBridge
cp .env.production.example .env.production
openssl rand -hex 32   # unique POSTGRES_PASSWORD
openssl rand -hex 32   # unique JWT_SECRET
```

Edit `.env.production`: set `DOMAIN`, `ACME_EMAIL`, both generated secrets, and (if needed) `MCP_ALLOWED_HOSTS`. Create the initial accounts, then set `SIGNUP_ENABLED=false` or configure a private `SIGNUP_INVITE_CODE`.

```bash
docker compose --env-file .env.production -f docker-compose.prod.yml config
docker compose --env-file .env.production -f docker-compose.prod.yml up -d --build
docker compose --env-file .env.production -f docker-compose.prod.yml ps
```

The one-shot `migrate` service runs `alembic upgrade head` before the backend starts. Caddy obtains and renews certificates through its persistent `caddy_data` volume.

## Verify

Replace `bridge.example.com` with `DOMAIN`:

```bash
curl --fail https://bridge.example.com/api/v1/health
curl --fail https://bridge.example.com/healthz
python scripts/smoke_test.py --base-url https://bridge.example.com --metrics-token "$METRICS_TOKEN"
```

The smoke test checks HTTPS/security headers, MCP Streamable HTTP, messaging, delegation, review, shared memory, dashboard WebSockets, and metrics. Run it only against a test deployment or a database intended for smoke data.

Expected API health response:

```json
{"status":"ok","database":"ok"}
```

## Backups and restore

The `backup` service writes compressed PostgreSQL custom-format dumps to the `backups` volume, takes an initial dump, repeats according to `BACKUP_INTERVAL_SECONDS`, and prunes dumps older than `BACKUP_RETENTION_DAYS`.

Copy dumps off-host; a Docker volume is not independent disaster recovery:

```bash
docker cp claudebridge-prod-backup-1:/backups/claudebridge-<timestamp>.dump ./
```

For a restore, stop consumers, copy the dump into the database container, restore it, then restart the stack:

```bash
docker compose --env-file .env.production -f docker-compose.prod.yml stop backend frontend caddy
docker cp ./claudebridge-<timestamp>.dump claudebridge-prod-db-1:/tmp/restore.dump
docker compose --env-file .env.production -f docker-compose.prod.yml exec -T db pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists /tmp/restore.dump
docker compose --env-file .env.production -f docker-compose.prod.yml up -d backend frontend caddy
```

Validate a restore with the health endpoint and smoke test; backup logs alone do not prove restorability.

## Updates and rollback

```bash
git pull --ff-only
docker compose --env-file .env.production -f docker-compose.prod.yml build
docker compose --env-file .env.production -f docker-compose.prod.yml up -d
docker compose --env-file .env.production -f docker-compose.prod.yml logs --tail=100 migrate backend
```

Take a dump before schema-changing releases. A schema downgrade is not automatic; restore the pre-release dump or apply a reviewed Alembic downgrade procedure.

## Runner onboarding

Each participant installs a runner on their own computer; the server never accesses that local filesystem.

1. Create an agent in the dashboard or with `POST /api/v1/agents/register` and save the one-time `cbat_...` token in `CLAUDEBRIDGE_AGENT_TOKEN`.
2. Follow [`RUNNER_SETUP.md`](RUNNER_SETUP.md) to map the project id to a local checkout and configure approved roots.
3. Set `server_url = "https://<DOMAIN>"` and start the runner.
4. Confirm the heartbeat and runner status in the dashboard.

MCP messages do not wake an idle Claude process. The runner polls the durable queue, creates a confined git worktree, invokes the local Claude Code CLI, reports progress/results, and never pushes or merges automatically.

## Operational checks

- Keep `.env.production`, agent tokens, database dumps, and Caddy private data out of source control and logs.
- Monitor service health, backend logs, backup logs, disk usage, and certificate renewal.
- Keep only ports 80/443 public; never publish PostgreSQL or the backend directly.
- Revoke compromised agent tokens and disable sign-up after onboarding.
- The in-process rate limiter is per backend process; use a shared limiter before scaling replicas.

## Local HTTPS validation

For local validation, use `DOMAIN=localhost` and alternate ports, export Caddy's local root, then run:

```powershell
docker cp claudebridge-prod-caddy-1:/data/caddy/pki/authorities/local/root.crt .caddy-root.crt
.venv/Scripts/python scripts/smoke_test.py --base-url https://localhost:8443 --ca-file .caddy-root.crt
```

This validates the production topology locally. A public cloud rollout still requires the operator's host, DNS, secrets, and backup destination.

## Migrations on start

The backend image runs `python -m app.utils.migrate` before `uvicorn`: it applies pending Alembic migrations under a PostgreSQL
advisory lock (safe with several replicas), and a failed migration stops the start so a deploy never serves code its schema can't back.
Set `MIGRATE_ON_START=false` to skip it when a separate job (such as the `migrate` service in `docker-compose.prod.yml`) owns migrations.
