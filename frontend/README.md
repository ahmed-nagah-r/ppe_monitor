# PPE Monitor — Frontend

React SPA for the self-hosted PPE Compliance Monitoring System.

## Tech stack

| Layer | Technology |
|-------|------------|
| Framework | React 19 + TypeScript 7 |
| Routing | React Router 7 (`react-router`) |
| Charts | Recharts 3 |
| Icons | Lucide React |
| Build | Vite 8 |
| Production server | nginx 1.30 (`nginx:1.30-alpine`) |

## Getting started

```bash
cp .env.example .env
# Set VITE_API_BASE_URL=http://localhost:3000/api
npm ci
npm run dev
# → http://localhost:5173
```

Build & typecheck:

```bash
npm run typecheck
npm run build
```

## Environment variables (`frontend/.env.example`)

| Variable | Purpose |
|----------|---------|
| `VITE_API_BASE_URL` | Backend REST base URL (include `/api`, e.g. `http://localhost:3000/api`) |
| `VITE_WS_URL` | Optional WebSocket base URL (derived from `VITE_API_BASE_URL` if unset) |
| `VITE_INFERENCE_URL` | Inference URL for browser-side video analysis (`http://localhost:8000`) |
| `VITE_ENABLE_DEMO_PAGES` | Set `true` to enable mock/demo pages (off by default) |

## Routes & pages

| Route | Description |
|-------|-------------|
| `/login`, `/setup-account`, `/reset-password` | Local email + password sign-in, invite setup, and password reset |
| `/dashboard` | KPIs, live violations feed, zone compliance, trend chart |
| `/violations` | Filterable, searchable violation log with authenticated media playback (`AuthedMedia`) and resolve/lock actions |
| `/cameras` | Camera management and RTSP connection status |
| `/zones` | Zone configuration and required PPE rules |
| `/analytics` | Compliance trends and breakdown charts |
| `/video-analysis` | Offline video file scan (posts detected violations to the backend) |
| `/settings` | System settings, user management, webhooks, **Model** tab (admin `.pt` activation/rollback), and **Audit log** tab (admin) |

## Real-time & media

- **WebSocket:** connects to `/ws/violations?token=<JWT>` for `violation.created`, `violation.updated`, and `camera.updated` events (server closes unauthorized connections with code `1008`).
- **Media:** snapshots, thumbnails, and clips are served from `GET /api/media/<camera_id>/<file>` using authenticated requests (`src/components/ui/AuthedMedia.tsx`).
