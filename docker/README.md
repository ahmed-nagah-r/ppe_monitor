# Docker stack (local Postgres + microservices)

Compose file: **`docker-compose.yml`** in the repository root.

## Architecture

- **`postgres`** (`postgres:17-alpine`): local PostgreSQL database stored in the **`pgdata`** named volume, published on loopback only (`127.0.0.1:${POSTGRES_PUBLISH_PORT:-5432}:5432`).
- **`redis`** (`redis:7-alpine`): local container for the ingestion frame queue.
- **`backend`** (`node:26-alpine`): Express 5 API, runs SQL migrations on startup, serves `/api/media/*` from the **`media`** volume, runs the daily retention job and 60s model reconciler.
- **`inference`** (`python:3.12-slim`): FastAPI + PyTorch CPU / Ultralytics detector; writes snapshots/clips to the shared **`media`** volume (`/data/media`) and reads `.pt` checkpoints from `./inference/weights` mounted read-only at `/app/weights`.
- **`ingestion`** (`python:3.12-slim`): RTSP → Redis → inference → backend violations.
- **`frontend`** (`nginx:1.30-alpine`): serves the built React 19 / Vite 8 SPA.

## Startup order

1. **`postgres`** — healthy (`pg_isready`).
2. **`redis`** — healthy (`redis-cli ping`).
3. **`backend`** — starts after `postgres` is healthy; applies migrations and exposes `GET /api/health`.
4. **`inference`** — loads weights from `/app/weights` and exposes `GET /health`.
5. **`frontend`** — starts after `backend` is healthy.
6. **`ingestion`** — starts after `redis`, `backend`, and `inference` are healthy.

## Configure

**Recommended** (reuses secrets from `backend/.env`, merges `env.docker.overlay`, and generates `DATA_ENCRYPTION_KEY` if missing):

```bash
./scripts/generate-docker-env.sh
```

Manual alternative:

```bash
cp .env.docker.example .env
# Fill POSTGRES_PASSWORD, JWT_SECRET, PPE_INTERNAL_API_SECRET, DATA_ENCRYPTION_KEY, EMAIL_SMTP_* …
```

Key settings in root **`.env`**:

1. **`POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB`** — credentials for the local `postgres` container (`DATABASE_URL` is left empty in Compose so the backend uses `POSTGRES_*` directly).
2. **`JWT_SECRET`** — strong random string for user sessions.
3. **`PPE_INTERNAL_API_SECRET`** — shared secret used by ingestion → backend (`X-PPE-Internal-Api-Secret`) and backend → inference `/models/*` (`X-Internal-Secret`). Never expose in frontend env.
4. **`DATA_ENCRYPTION_KEY`** — 64 hex characters (`openssl rand -hex 32`) used to encrypt webhook secrets at rest with AES-256-GCM. Keep it stable and back it up.
5. **`VITE_API_BASE_URL`** and **`VITE_INFERENCE_URL`** — browser-reachable URLs baked into the frontend build (`http://localhost:3000/api` and `http://localhost:8000` by default).
6. **`EMAIL_SMTP_*` / `EMAIL_FROM`** — optional SMTP credentials (e.g. Gmail) for user invites and password-reset emails.
7. **Weights & media** — drop `.pt` files into `./inference/weights/` (mounted read-only at `/app/weights`); snapshots/clips are stored in the named `media` volume at `/data/media`.

## Run & bootstrap admin

```bash
docker compose up --build -d

# Create the first admin user
./scripts/create-admin.sh --email admin@example.com --name "Site Admin"
```

- **UI:** `http://localhost:8080`
- **API:** `http://localhost:3000/api` (Swagger: `http://localhost:3000/api-docs`)

## Optional: one-time Supabase import

To migrate an existing Supabase `pg_dump --data-only` export into the local `postgres` container and `media` volume:

```bash
./scripts/import-supabase-data.sh [--force] [--export-dir DIR] [--local-media-dir DIR] [--skip-media]
```

## Operational notes

- Rotate `PPE_INTERNAL_API_SECRET` with a coordinated `backend` + `inference` + `ingestion` restart.
- Back up the `pgdata` volume, `media` volume, and `DATA_ENCRYPTION_KEY`.
- See [`docs/privacy.md`](../docs/privacy.md) for retention windows, audit logging, and GDPR endpoints.
