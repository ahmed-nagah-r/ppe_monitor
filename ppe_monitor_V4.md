# PPE Compliance Monitoring System (V4)

## Overview

Self-hosted AI-powered safety monitoring system that detects Personal Protective Equipment (PPE) compliance in real time from RTSP camera streams and offline video files.

All persistence runs locally: **PostgreSQL 17** (`pgdata` volume) for relational data and a shared **`media`** volume for snapshots, thumbnails, and MP4 evidence clips. No third-party cloud database, storage, or OAuth provider is required.

---

## System architecture

```mermaid
flowchart LR
  CAM[RTSP Cameras / Video Files] --> ING[Ingestion · Python 3.12]
  ING --> REDIS[(Redis 7 Queue)]
  REDIS --> ING
  ING -->|POST /detect| INF[Inference · FastAPI / PyTorch CPU]
  WEIGHTS[(inference/weights · ro)] -.-> INF
  INF -->|write /data/media| MEDIA[(media volume)]
  INF -->|started_events| API[Backend · Node 26 / Express 5]
  API -->|session-delta dedupe| PG[(PostgreSQL 17 · pgdata)]
  API -->|GET /api/media/* + retention| MEDIA
  API -->|POST /models/* · X-Internal-Secret| INF
  API -->|Nodemailer SMTP| MAIL[SMTP Server]
  API -->|REST + WS /ws/violations| UI[Frontend · React 19 / nginx 1.30]
```

### Key runtime flows

- **Live ingestion:** `ingestion` reads active cameras from `GET /api/cameras` (`X-PPE-Internal-Api-Secret`), probes RTSP streams (`ffprobe`), enqueues frames in Redis, and posts frames to `inference` `POST /detect`.
- **Detection & media:** `inference` runs the active YOLO/PPE detector + ByteTrack + `EventManager` (with optional `BLUR_FACES=true`), writes evidence to `MEDIA_DIR/<camera_id>/<file>`, and returns `/api/media/<camera_id>/<file>` paths.
- **Violation persistence:** `backend` persists incidents via the session-delta path (`recordSessionDeltas` into `violation_session` and `violation_event`) under a per-`(zone_id, missing_ppe)` PostgreSQL advisory lock. `VIOLATION_AUTO_EXPIRE_ENABLED` defaults to off (`0`) so violations stay open until resolved manually.
- **Offline video analysis (`/video-analysis`):** browser uploads (`POST /api/video/process-frame`) and server-path scans (`POST /api/video/analyze/stream`) both post detected violations through the backend (`POST /api/violations`).
- **Real-time updates:** WebSocket server at `/ws/violations?token=<JWT>` broadcasts `violation.created`, `violation.updated`, and `camera.updated`, closing unauthorized or non-`admin`/`supervisor` connections with close code `1008`.

---

## Tech stack (as implemented)

- **Backend:** Node 26 (`node:26-alpine`), Express 5, TypeScript 6, `pg`, `ws`, `nodemailer`, `bcrypt`, `jsonwebtoken`, `express-rate-limit`, Swagger (`/api-docs`).
- **Frontend:** React 19, React Router 7, Vite 8, Recharts 3, TypeScript 7, nginx 1.30 (`nginx:1.30-alpine`).
- **Inference:** Python 3.12 (`python:3.12-slim`), FastAPI, NumPy 2, PyTorch CPU + Ultralytics, OpenCV, FFmpeg.
- **Ingestion:** Python 3.12 (`python:3.12-slim`), Redis 7, OpenCV, FFmpeg, Pydantic Settings.
- **Database & storage:** PostgreSQL 17 (`postgres:17-alpine`, `pgdata` volume) + local `media` volume (`/data/media`).

---

## Authentication, privacy & hardening

- **Local auth only:** email + password (Google OAuth removed), with invite/setup, email verification, and password-reset flows sent over SMTP (`EMAIL_SMTP_*`, `EMAIL_FROM`).
- **Account security:** configurable `PASSWORD_MIN_LENGTH` (≥ 10) + common-password denylist, login lockout (`AUTH_LOCKOUT_MAX_ATTEMPTS`, `AUTH_LOCKOUT_MINUTES`), and session revocation on role change, deactivation, erasure, or password reset.
- **Encrypted webhooks:** outbound HTTP + HMAC webhooks with secrets encrypted at rest (AES-256-GCM via `DATA_ENCRYPTION_KEY`).
- **Audit log & GDPR:** append-only `audit_log` (`GET /api/audit-log`, **Settings → Audit log**), automated retention (`SNAPSHOT_RETENTION_DAYS`, `VIDEO_RETENTION_DAYS`, `IDENTITY_RETENTION_DAYS`, `AUDIT_LOG_RETENTION_DAYS`), plus admin endpoints `GET /api/users/:id/export`, `POST /api/users/:id/erase`, and `POST /api/system/media/purge`. Full details in [`docs/privacy.md`](docs/privacy.md).

---

## Model management

- Place `.pt` checkpoints in `inference/weights/` (`WEIGHTS_DIR`, mounted read-only at `/app/weights`).
- Optionally configure `CLASS_ALIASES_FILE` to map custom checkpoint class labels to canonical PPE classes.
- Admins activate or roll back models from **Settings → Model** (`GET /api/system/models`, `POST /api/system/models/activate`, `POST /api/system/models/rollback`).
- Backend proxies to inference `/models/*` using `X-Internal-Secret`, persists `active_model` in `system_setting`, and reconciles every 60s (`MODEL_RECONCILE_INTERVAL_MS`).

---

## Setup & operations

```bash
./scripts/bootstrap.sh
./scripts/generate-docker-env.sh
docker compose up --build -d
./scripts/create-admin.sh --email admin@example.com --name "Site Admin"
```

For full environment variable tables, API routes, and one-time Supabase data import (`scripts/import-supabase-data.sh`), see [`README.md`](README.md) and [`docker/README.md`](docker/README.md).
