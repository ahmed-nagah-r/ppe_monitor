# PPE Monitor

Self-hosted **personal protective equipment (PPE) monitoring** stack: RTSP (or file/webcam) frames flow through **Redis** → **Python inference** (detection + compliance + local media) → **Node backend** (local PostgreSQL, session-delta deduplication, auth, audit log, model management) → **React dashboard** (violations, analytics, settings, live WebSocket updates).

Everything runs on your own hosts with **local PostgreSQL (`postgres:17-alpine`)** and a shared **`media`** volume—no third-party database, storage, or identity provider is required.

---

## Table of contents

1. [System architecture](#system-architecture)
2. [Tech stack](#tech-stack)
3. [Quick start (Docker)](#quick-start-docker)
4. [Local development](#local-development)
5. [Changing the detection model](#changing-the-detection-model)
6. [PPE detection & violation lifecycle](#ppe-detection--violation-lifecycle)
7. [Offline video file analysis](#offline-video-file-analysis)
8. [Authentication, security & webhooks](#authentication-security--webhooks)
9. [Media storage, retention & privacy](#media-storage-retention--privacy)
10. [Database & migrations](#database--migrations)
11. [Environment variables](#environment-variables)
12. [API & WebSockets](#api--websockets)
13. [Migrating from Supabase (historical)](#migrating-from-supabase-historical)
14. [Testing & repository layout](#testing--repository-layout)

---

## System architecture

```mermaid
flowchart LR
  subgraph sources [Video sources]
    RTSP[RTSP NVR / cameras]
    FILE[File / webcam / upload]
  end

  subgraph ingestion [ingestion · Python 3.12]
    SM[Stream manager]
    RD[(Redis 7 queue)]
    IW[Inference workers]
  end

  subgraph inference [inference · FastAPI]
    DET[Detector + ByteTrack]
    EM[EventManager + privacy blur]
    WT[(inference/weights · ro)]
  end

  subgraph storage [Local volumes]
    MV[(media volume · /data/media)]
    PG[(PostgreSQL 17 · pgdata)]
  end

  subgraph backend [backend · Node 26 / Express 5]
    API[REST API + /api/media/*]
    DED[Session-delta dedupe + reconciler]
    WS[WebSocket /ws/violations]
    SMTP[SMTP · Nodemailer]
  end

  subgraph ui [frontend · React 19 / nginx 1.30]
    UI[Dashboard, Settings, Audit Log]
  end

  RTSP --> SM
  FILE --> SM
  SM --> RD --> IW
  IW -->|POST /detect| DET
  WT -.->|read-only .pt| DET
  DET --> EM
  EM -->|write snapshots/clips| MV
  EM -->|started_events| API
  API --> DED --> PG
  API -->|GET /api/media/* + retention| MV
  API -->|POST /models/* · X-Internal-Secret| DET
  API --> SMTP
  API --> WS --> UI
  UI -->|HTTP + JWT / cookie| API
```

**Startup order** (managed automatically by `docker-compose.yml` healthchecks):

1. **PostgreSQL (`postgres:17-alpine`)** and **Redis (`redis:7-alpine`)**.
2. **Backend** — runs SQL migrations on boot, starts the 60s model reconciler and retention job, exposes `/api/health`.
3. **Inference** — loads weights from `WEIGHTS_DIR`, exposes `/health`.
4. **Frontend** — nginx serving the built SPA after backend is healthy.
5. **Ingestion** — starts after Redis, backend, and inference are healthy.

---

## Tech stack

| Service | Stack |
|---------|-------|
| **Backend** | Node 26 (`node:26-alpine`), Express 5, TypeScript 6, `pg`, `ws`, `nodemailer`, `bcrypt`, `jsonwebtoken`, `express-rate-limit`, Swagger (`/api-docs`) |
| **Frontend** | React 19, React Router 7, Vite 8, Recharts 3, TypeScript 7, nginx 1.30 (`nginx:1.30-alpine`) |
| **Inference** | Python 3.12 (`python:3.12-slim`), FastAPI, NumPy 2, PyTorch CPU + Ultralytics, OpenCV, FFmpeg |
| **Ingestion** | Python 3.12 (`python:3.12-slim`), Redis 7 queue, OpenCV, FFmpeg, Pydantic Settings |
| **Database** | PostgreSQL 17 (`postgres:17-alpine`, `pgdata` named volume, loopback port via `POSTGRES_PUBLISH_PORT`) |

---

## Quick start (Docker)

See [`docker/README.md`](docker/README.md) for full Compose details.

```bash
# 1. Bootstrap local env templates (optional if you already configured backend/.env)
./scripts/bootstrap.sh

# 2. Generate root .env from backend/.env + env.docker.overlay
#    (auto-generates DATA_ENCRYPTION_KEY if missing)
./scripts/generate-docker-env.sh

# 3. Build and start the stack
docker compose up --build -d

# 4. Create the first admin account
./scripts/create-admin.sh --email admin@example.com --name "Site Admin"
```

- **UI**: `http://localhost:8080`
- **API**: `http://localhost:3000/api` (Swagger: `http://localhost:3000/api-docs`)

---

## Local development

Prerequisites: **Node 24+** (26 in Docker), **Python 3.12**, **PostgreSQL 17** (or `docker compose up -d postgres redis`), **Redis 7**, **FFmpeg**.

```bash
# Install JS dependencies
(cd backend && npm ci)
(cd frontend && npm ci)

# Apply migrations
(cd backend && npm run migrate)

# Create an admin user locally
./scripts/create-admin.sh --email admin@example.com --name "Site Admin"
```

Helper scripts in `scripts/`:

```bash
./scripts/bootstrap.sh
./scripts/start_all.sh
./scripts/status_all.sh
./scripts/logs.sh
./scripts/stop_all.sh
```

---

## Changing the detection model

Detection weights are managed without rebuilding images:

1. **Drop `.pt` weights** into `inference/weights/` (configured via `WEIGHTS_DIR`, mounted read-only at `/app/weights` in Docker).
2. **Map custom class names (optional):** point `CLASS_ALIASES_FILE` to a JSON alias map if your checkpoint uses non-standard PPE class labels.
3. **Activate from the UI (admin only):** open **Settings → Model** in the dashboard, choose a `.pt` file, and click **Activate** (or **Rollback** to revert to the previous model).

How it works under the hood:

- Backend admin endpoints: `GET /api/system/models`, `POST /api/system/models/activate`, `POST /api/system/models/rollback`.
- Inference management endpoints (`/models/available`, `/models`, `/models/load`, `/models/activate`, `/models/rollback`, `/models/{version}`) require the `X-Internal-Secret` header matching `PPE_INTERNAL_API_SECRET`.
- The selected filename is persisted in `system_setting` under key `active_model`. A backend reconciler checks every **60 seconds** (`MODEL_RECONCILE_INTERVAL_MS=60000`) and re-applies the persisted model if the inference container restarts.

---

## PPE detection & violation lifecycle

1. **Ingestion** polls active cameras from the backend (`GET /api/cameras` with `X-PPE-Internal-Api-Secret`), probes RTSP streams via `ffprobe`, encodes frames, and enqueues jobs in Redis. When no active camera is connected, ingestion marks `ppe:pipeline:idle=1` and workers sleep (`WORKER_IDLE_POLL_SEC`).
2. **Inference** runs `POST /detect` (detector + ByteTrack + compliance rules). `EventManager` tracks per-camera events, merges track flicker, and suppresses cross-camera duplicates per zone. Snapshots/clips are written to `MEDIA_DIR/<camera_id>/<file>` and returned as `/api/media/<camera_id>/<file>`.
3. **Backend** persists violations through the **session-delta path** (`recordSessionDeltas` in `backend/src/services/violationSession.ts`), writing to **`violation_session`** and **`violation_event`** (alongside legacy `violation` rows) under a per-`(zone_id, missing_ppe)` PostgreSQL advisory lock.
4. **Auto-expire default:** `VIOLATION_AUTO_EXPIRE_ENABLED` is **off (`0`) by default** in production—violations remain open until an admin or supervisor resolves them manually. Set `VIOLATION_AUTO_EXPIRE_ENABLED=1` (dev only) to auto-close stale open incidents after `VIOLATION_ACTIVE_EXIT_TIMEOUT_SEC`.
5. **Media patch:** once clip encoding finishes, ingestion calls `PATCH /api/violations/by-event/:event_id/media`.

---

## Offline video file analysis

Route **`/video-analysis`** (navbar: **Video scan**) supports browser uploads and server-side paths (`VIDEO_ANALYZE_ALLOWED_ROOTS`):

- Browser upload mode posts sampled frames to `POST /api/video/process-frame`.
- Server path mode streams progress via `POST /api/video/analyze/stream` (SSE).
- **Both modes ingest detected violations through the backend** (`backend/src/lib/violationIngest.ts` → internal `POST /api/violations`), so results appear on the dashboard using the same deduplication rules as live cameras.

---

## Authentication, security & webhooks

- **Local email + password only** (Google sign-in has been removed).
- **Account flows:** admin invite + account setup (`POST /api/auth/setup-account`, `POST /api/auth/resend-invite`), email verification (`POST /api/auth/verify-email`), password reset (`POST /api/auth/request-password-reset`, `POST /api/auth/reset-password`), and password change (`POST /api/auth/change-password`).
- **Password policy & lockout:** minimum `PASSWORD_MIN_LENGTH` characters (at least 10) with common-password denylist; accounts lock for `AUTH_LOCKOUT_MINUTES` after `AUTH_LOCKOUT_MAX_ATTEMPTS` consecutive failed logins. Sessions are revoked on role change, deactivation, erasure, or password reset.
- **Email (SMTP):** invite and password-reset emails are sent via Nodemailer using `EMAIL_SMTP_HOST`, `EMAIL_SMTP_PORT`, `EMAIL_SMTP_USER`, `EMAIL_SMTP_PASS`, and `EMAIL_FROM` (e.g. Gmail SMTP).
- **Webhooks:** outbound HTTP alerts signed with HMAC; webhook secrets are encrypted at rest with AES-256-GCM using `DATA_ENCRYPTION_KEY` (64 hex chars, required in production).
- **Audit log:** insert-only `audit_log` table recording auth, user, violation, settings, model, media, and retention events. Admins can query `GET /api/audit-log` or view **Settings → Audit log**.

---

## Media storage, retention & privacy

See **[`docs/privacy.md`](docs/privacy.md)** for the full privacy, retention, audit, and GDPR guide.

- **Local media:** inference writes snapshots, thumbnails, and MP4 clips to the shared `media` volume (`MEDIA_DIR`, `/data/media` in Docker) and stores paths as `/api/media/<camera_id>/<file>`.
- **Authenticated serving:** backend serves `GET /api/media/*` only to authenticated users (Bearer JWT or `access_token` cookie) or internal services (`X-PPE-Internal-Api-Secret`), with path traversal checks and `Cache-Control: private`.
- **Face blurring:** set `BLUR_FACES=true` on the inference service to blur faces before saving snapshots, thumbnails, and clips.
- **Automated retention:** daily job (`SNAPSHOT_RETENTION_INTERVAL_MS`) prunes unlocked evidence using `SNAPSHOT_RETENTION_DAYS` (default 90), `VIDEO_RETENTION_DAYS` (default 90), `IDENTITY_RETENTION_DAYS` (default 30), and `AUDIT_LOG_RETENTION_DAYS` (default 365). Locked evidence (`snapshot_locked`) is never auto-pruned.
- **GDPR / data subject endpoints (admin):**
  - `GET /api/users/:id/export` — JSON export of user record, audit entries, and resolved violations.
  - `POST /api/users/:id/erase` — anonymizes user PII, revokes sessions, strips IP from their audit rows.
  - `POST /api/system/media/purge` — deletes stored media for a `camera_id` or `zone_id` (optional `include_locked: true`).

---

## Database & migrations

Canonical SQL migrations live in `backend/src/db/migrations/` and run automatically on backend startup (or manually via `(cd backend && npm run migrate)`):

- `0000_baseline.sql` — full initial schema for fresh local Postgres installs.
- `0001`–`0014` — heartbeats, camera confidence/connection status, `system_setting`, `violation_session` / `violation_event`, snapshot lock, zone dedupe group.
- `0015_drop_supabase_rls.sql` — removes legacy Supabase RLS policies.
- `0016_integrity.sql` — relational integrity constraints.
- `0017_user_lockout_and_sessions.sql` — login lockout counters and session revocation.
- `0018_audit_log.sql` — append-only `audit_log` table and trigger.

---

## Environment variables

Never commit real `.env` files. Copy from `*.env.example` or run `./scripts/generate-docker-env.sh`.

### Backend (`backend/.env.example` / `.env.docker.example`)

| Variable | Purpose |
|----------|---------|
| `POSTGRES_HOST`, `POSTGRES_PORT`, `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_PUBLISH_PORT` | Local Postgres connection and loopback host port |
| `DATABASE_URL`, `DATABASE_SSL`, `PG_POOL_MAX`, `PG_IDLE_TIMEOUT_MS` | Alternative connection URI, TLS toggle (off for local), pool tuning |
| `JWT_SECRET`, `AUTH_JWT_EXPIRES_IN` | JWT signing secret and token TTL |
| `AUTH_INVITE_EXPIRES_MINUTES`, `AUTH_PASSWORD_RESET_EXPIRES_MINUTES` | Invite and password-reset token TTLs |
| `AUTH_LOCKOUT_MAX_ATTEMPTS`, `AUTH_LOCKOUT_MINUTES`, `PASSWORD_MIN_LENGTH` | Login lockout and password policy |
| `DATA_ENCRYPTION_KEY` | 64-hex-char AES-256-GCM key for webhook secrets (required in production) |
| `PPE_INTERNAL_API_SECRET`, `PPE_INTERNAL_SERVICE_USER_ID`, `PPE_INTERNAL_SERVICE_EMAIL` | Shared internal service secret and attribution identity |
| `MEDIA_DIR`, `MEDIA_CACHE_MAX_AGE_SEC`, `MEDIA_AUDIT_SAMPLE_MINUTES` | Local media directory, cache header, and `media.access` audit sampling |
| `SNAPSHOT_RETENTION_DAYS`, `VIDEO_RETENTION_DAYS`, `IDENTITY_RETENTION_DAYS`, `AUDIT_LOG_RETENTION_DAYS` | Retention windows (days) |
| `SNAPSHOT_RETENTION_INTERVAL_MS`, `SNAPSHOT_RETENTION_FIRST_RUN_MS` | Retention job schedule |
| `INFERENCE_URL`, `MODEL_RECONCILE_INTERVAL_MS`, `INFERENCE_MODEL_ACTIVATE_TIMEOUT_MS` | Inference health/model calls and 60s reconciler |
| `VIOLATION_AUTO_EXPIRE_ENABLED`, `VIOLATION_ACTIVE_EXIT_TIMEOUT_SEC` | Stale-incident auto-expire (off by default) |
| `VIOLATION_CLUSTER_HAMMING_MAX`, `VIOLATION_SAME_CAMERA_CLUSTER_HAMMING_MAX`, `VIOLATION_REID_TEMPORAL_SEC`, `VIOLATION_REID_CLUSTER_HAMMING_MAX`, `VIOLATION_FP_ANCHORS_CAP`, `VIOLATION_MERGE_SINGLE_ACTIVE_IN_ZONE`, `VIOLATION_LOG_DEDUPE` | Violation deduplication and re-ID tuning |
| `VIDEO_ANALYZE_ALLOWED_ROOTS`, `VIDEO_ANALYZE_MAX_FRAMES`, `VIDEO_DETECT_TIMEOUT_MS`, `VIDEO_DETECT_RETRIES` | Offline video analysis limits |
| `EMAIL_SMTP_HOST`, `EMAIL_SMTP_PORT`, `EMAIL_SMTP_USER`, `EMAIL_SMTP_PASS`, `EMAIL_FROM` | Outbound SMTP (e.g. Gmail) for invites and password resets |
| `PORT`, `APP_BASE_URL`, `CORS_ORIGINS`, `SWAGGER_SERVER_URL`, `TRUST_PROXY` | HTTP server, CORS, Swagger, reverse-proxy IP trust |
| `RATE_LIMIT_AUTH_*`, `RATE_LIMIT_API_*` | Per-IP rate limiting windows and ceilings |

### Inference (`inference/.env.example`)

| Variable | Purpose |
|----------|---------|
| `WEIGHTS_DIR`, `MODEL_CLASS`, `ACTIVE_MODEL_FILE`, `CLASS_ALIASES_FILE` | Weights directory, detector class, initial file, class alias map |
| `DETECTION_CONFIDENCE`, `DEFAULT_REQUIRED_PPE`, `ALLOW_HEURISTIC_FALLBACK`, `GENERIC_MODEL_ASSUME_PPE_MISSING`, `TORCH_FORCE_NO_WEIGHTS_ONLY_LOAD` | Detection and compliance defaults |
| `PPE_INTERNAL_API_SECRET` | Required for `/models/*` endpoints via `X-Internal-Secret` |
| `MEDIA_DIR`, `BLUR_FACES` | Local media output directory and optional face blurring |
| `EVIDENCE_*`, `PRE_RECORD_SEC`, `POST_RECORD_*`, `EVENT_*`, `SWEEP_INTERVAL_SEC` | Clip recording and `EventManager` zone-session dedupe |
| `INFERENCE_CORS_ORIGINS`, `LOG_LEVEL`, `LOG_FORMAT` | CORS and structured logging |

### Ingestion (`ingestion/.env.example`)

| Variable | Purpose |
|----------|---------|
| `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD`, `FRAME_QUEUE_NAME` | Redis frame queue |
| `INFERENCE_URL`, `BACKEND_URL`, `PPE_INTERNAL_API_SECRET` | Service targets and shared internal secret |
| `VIDEO_SOURCE`, `VIDEO_PATH`, `RTSP_URL`, `WORKER_CONCURRENCY` | Input mode (`rtsp`, `file`, `webcam`) and worker parallelism |
| `RTSP_PROBE_TIMEOUT_SEC`, `RTSP_FRAME_TIMEOUT_SEC`, `RTSP_RECONNECT_MAX_DELAY_SEC`, `CONNECTION_REPORT_DEBOUNCE_SEC`, `WORKER_IDLE_POLL_SEC` | RTSP health probing, reconnect backoff, and idle polling |
| `LOG_LEVEL`, `LOG_FORMAT`, `INGESTION_LOG_BACKEND_DEDUPE` | Logging and dedupe tracing |

### Frontend (`frontend/.env.example`)

| Variable | Purpose |
|----------|---------|
| `VITE_API_BASE_URL` | Backend REST base URL (include `/api`) |
| `VITE_WS_URL` | Optional WebSocket base URL (derived from `VITE_API_BASE_URL` if unset) |
| `VITE_INFERENCE_URL` | Inference URL for browser-side video analysis |
| `VITE_ENABLE_DEMO_PAGES` | Set `true` to enable mock/demo pages (off by default) |

---

## API & WebSockets

- **Swagger UI:** `/api-docs`
- **Health:** `GET /api/health` (backend + Postgres), `GET /health` (inference), `GET /api/system/status` (full pipeline health)
- **Core REST:** `/api/auth/*`, `/api/violations/*`, `/api/cameras/*`, `/api/zones/*`, `/api/users/*`, `/api/video/*`, `/api/media/*`, `/api/audit-log`, `/api/system/models*`, `/api/system/media/purge`
- **WebSocket:** `/ws/violations?token=<JWT>` — broadcasts `violation.created`, `violation.updated`, and `camera.updated`. Unauthorized, invalid-token, or non-`admin`/`supervisor` connections are closed with WebSocket close code **`1008`**.

---

## Migrating from Supabase (historical)

Earlier versions of PPE Monitor used Supabase Postgres, Supabase Storage, and Google OAuth. Those integrations have been removed in favor of local Postgres, the local `media` volume, and local email+password authentication.

If you have an existing `pg_dump --data-only` export from Supabase, run the one-time import helper:

```bash
./scripts/import-supabase-data.sh [--force] [--export-dir DIR] [--local-media-dir DIR] [--skip-media]
```

It starts local Postgres, applies migrations, loads `data.sql`, rewrites legacy storage URLs to `/api/media/<camera_id>/<file>`, and copies media files into the `media` volume. See `scripts/import-supabase-data.sh` for details.

---

## Testing & repository layout

```bash
(cd backend && npm test)
(cd inference && pytest)
(cd ingestion && pytest)
```

```
backend/          Node 26 / Express 5 API, migrations, CLI scripts
frontend/         React 19 / Vite 8 SPA + nginx 1.30
inference/        FastAPI detector, EventManager, privacy blur, weights/
ingestion/        RTSP readers + Redis workers
shared/           Shared TypeScript DTOs
docs/             Privacy & data protection documentation (docs/privacy.md)
scripts/          Bootstrap, Docker env generator, create-admin, Supabase import
docker/           Docker Compose guide
```
