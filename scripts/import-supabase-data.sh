#!/usr/bin/env bash
# One-time import of the Supabase export into the local compose Postgres + media volume.
#
#   scripts/import-supabase-data.sh [--force] [--export-dir DIR] [--local-media-dir DIR] [--skip-media]
#
# 1. Starts the `postgres` service and applies backend migrations (fresh schema, no Supabase RLS).
# 2. Loads data.sql from the export (pg_dump --data-only; `_migrations` rows are skipped).
#    Refuses when "user" already has rows unless --force (which TRUNCATEs the imported tables).
# 3. Rewrites media URLs to the local form `/api/media/<camera_id>/<file>`:
#      https://<project>.supabase.co/storage/v1/object/public/<bucket>/<path>  -> /api/media/<path>
#      http://<host>/snapshots/<path>  (old local inference URLs)             -> /api/media/<path>
# 4. Copies the referenced files into the compose `media` volume from --local-media-dir
#    (default inference/snapshots) and, when SUPABASE_URL and SUPABASE_SERVICE_KEY are set in the
#    environment for this run only, downloads Supabase Storage objects. Credentials are never stored.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT_DIR}"

FORCE=0
SKIP_MEDIA=0
EXPORT_DIR="${ROOT_DIR}/backend/db/supabase-export"
LOCAL_MEDIA_DIR="${ROOT_DIR}/inference/snapshots"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --force) FORCE=1 ;;
    --skip-media) SKIP_MEDIA=1 ;;
    --export-dir) EXPORT_DIR="$(cd "$2" && pwd)"; shift ;;
    --local-media-dir) LOCAL_MEDIA_DIR="$(cd "$2" && pwd)"; shift ;;
    -h | --help) sed -n '2,17p' "$0"; exit 0 ;;
    *) echo "[import] unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done

log() { echo "[import] $*"; }
die() { echo "[import] error: $*" >&2; exit 1; }

DATA_SQL="${EXPORT_DIR}/data.sql"
[[ -f "${DATA_SQL}" ]] || die "missing ${DATA_SQL} (pg_dump --data-only export)"
[[ -f "${ROOT_DIR}/.env" ]] || die "missing root .env — run scripts/generate-docker-env.sh first"

read_env_val() {
  grep -E "^$1=" "${ROOT_DIR}/.env" 2>/dev/null | head -n1 | cut -d= -f2- || true
}

PG_USER="$(read_env_val POSTGRES_USER)"; PG_USER="${PG_USER:-ppe}"
PG_DB="$(read_env_val POSTGRES_DB)"; PG_DB="${PG_DB:-ppe}"
PG_PASSWORD="$(read_env_val POSTGRES_PASSWORD)"
PG_PUBLISH_PORT="$(read_env_val POSTGRES_PUBLISH_PORT)"; PG_PUBLISH_PORT="${PG_PUBLISH_PORT:-5432}"
[[ -n "${PG_PASSWORD}" ]] || die "POSTGRES_PASSWORD is empty in .env"
# Compose prefers shell variables over .env; pin them so a stale export (e.g. old Supabase
# credentials) cannot initialise the database with the wrong role.
export POSTGRES_USER="${PG_USER}" POSTGRES_DB="${PG_DB}" POSTGRES_PASSWORD="${PG_PASSWORD}"
export POSTGRES_PUBLISH_PORT="${PG_PUBLISH_PORT}"

psql_local() {
  docker compose exec -T postgres \
    psql -v ON_ERROR_STOP=1 -X -q -U "${PG_USER}" -d "${PG_DB}" "$@"
}

start_postgres() {
  log "starting postgres service"
  docker compose up -d postgres >/dev/null
  for _ in $(seq 1 60); do
    if docker compose exec -T postgres pg_isready -U "${PG_USER}" -d "${PG_DB}" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  die "postgres did not become ready"
}

run_migrations() {
  log "applying backend migrations"
  if [[ -d "${ROOT_DIR}/backend/node_modules" ]] && command -v npx >/dev/null; then
    (
      cd "${ROOT_DIR}/backend"
      DATABASE_URL="" DATABASE_SSL=false POSTGRES_HOST=127.0.0.1 POSTGRES_PORT="${PG_PUBLISH_PORT}" \
        POSTGRES_USER="${PG_USER}" POSTGRES_PASSWORD="${PG_PASSWORD}" POSTGRES_DB="${PG_DB}" \
        npx tsx scripts/migrate.ts
    )
  else
    docker compose run --rm --no-deps backend node --input-type=module -e \
      "const m = await import('./dist/backend/src/db/migrate.js'); await m.runMigrations(); process.exit(0)"
  fi
}

# Emits the transformed SQL on stdout and the media manifest (key<TAB>kind<TAB>source) to $1.
build_import_sql() {
  MANIFEST="$1" DATA_SQL="${DATA_SQL}" python3 <<'PY'
import os
import re
import sys

URL_RE = re.compile(
    r"^https?://[^/]+/(?:storage/v1/object/public/(?P<bucket>[^/]+)|snapshots)/(?P<key>[^\t\n]+)$"
)
URL_COLUMNS = {
    "violation": ("snapshot_url", "thumbnail_url", "video_url"),
    "violation_session": ("thumbnail_url", "video_url"),
    "violation_event": ("snapshot_url",),
}
COPY_RE = re.compile(r"^COPY public\.(\"?[a-z_]+\"?) \((?P<cols>[^)]*)\) FROM stdin;$")

tables: list[str] = []
manifest: dict[str, tuple[str, str]] = {}
body: list[str] = []
skip_block = False
current_cols: list[str] | None = None
current_table = ""

for raw in open(os.environ["DATA_SQL"], encoding="utf-8"):
    line = raw.rstrip("\n")
    if line.startswith("\\restrict") or line.startswith("\\unrestrict"):
        continue
    match = COPY_RE.match(line)
    if match:
        current_table = match.group(1).strip('"')
        if current_table == "_migrations":
            skip_block = True
            continue
        tables.append(match.group(1))
        current_cols = [c.strip().strip('"') for c in match.group("cols").split(",")]
        body.append(line)
        continue
    if skip_block:
        if line == "\\.":
            skip_block = False
        continue
    if current_cols is not None:
        if line == "\\.":
            current_cols = None
        else:
            values = line.split("\t")
            for col in URL_COLUMNS.get(current_table, ()):
                if col not in current_cols:
                    continue
                url_match = URL_RE.match(values[current_cols.index(col)])
                if url_match:
                    key = url_match.group("key")
                    bucket = url_match.group("bucket")
                    manifest.setdefault(
                        key, ("supabase", f"{bucket}/{key}") if bucket else ("local", key)
                    )
    body.append(line)

if not tables:
    sys.exit("no COPY blocks found in data.sql")

print("BEGIN;")
print(f"TRUNCATE {', '.join('public.' + t for t in tables)} CASCADE;")
print("\n".join(body))
print("SET search_path = public;")
print(
    """
-- Re-enable triggers disabled by pg_dump --disable-triggers (also runs if the dump aborted early).
UPDATE violation SET resolved_by = NULL
  WHERE resolved_by IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "user" u WHERE u.id = violation.resolved_by);
UPDATE violation_session SET resolved_by = NULL
  WHERE resolved_by IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "user" u WHERE u.id = violation_session.resolved_by);
UPDATE system_setting SET updated_by = NULL
  WHERE updated_by IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "user" u WHERE u.id = system_setting.updated_by);
"""
)
pattern = r"^https?://[^/]+/(storage/v1/object/public/[^/]+|snapshots)/"
for table, cols in URL_COLUMNS.items():
    for col in cols:
        print(
            f"UPDATE {table} SET {col} = regexp_replace({col}, '{pattern}', '/api/media/') "
            f"WHERE {col} ~ '{pattern}';"
        )
print("COMMIT;")

with open(os.environ["MANIFEST"], "w", encoding="utf-8") as fh:
    for key, (kind, source) in sorted(manifest.items()):
        fh.write(f"{key}\t{kind}\t{source}\n")
PY
}

# Copies/downloads manifest entries into $2 (staging dir). Prints counts.
stage_media() {
  MANIFEST="$1" STAGE="$2" LOCAL_MEDIA_DIR="${LOCAL_MEDIA_DIR}" python3 <<'PY'
import os
import shutil
import urllib.request
from pathlib import Path

stage = Path(os.environ["STAGE"])
local_root = Path(os.environ["LOCAL_MEDIA_DIR"])
supabase_url = os.environ.get("SUPABASE_URL", "").rstrip("/")
supabase_key = os.environ.get("SUPABASE_SERVICE_KEY", "")
copied = downloaded = missing = 0

for line in Path(os.environ["MANIFEST"]).read_text().splitlines():
    key, kind, source = line.split("\t")
    if ".." in key.split("/") or key.startswith("/"):
        missing += 1
        continue
    target = stage / key
    target.parent.mkdir(parents=True, exist_ok=True)
    local_file = local_root / key
    if local_file.is_file():
        shutil.copy2(local_file, target)
        copied += 1
        continue
    if kind == "supabase" and supabase_url and supabase_key:
        request = urllib.request.Request(
            f"{supabase_url}/storage/v1/object/{source}",
            headers={"Authorization": f"Bearer {supabase_key}", "apikey": supabase_key},
        )
        try:
            with urllib.request.urlopen(request, timeout=60) as response, open(target, "wb") as out:
                shutil.copyfileobj(response, out)
            downloaded += 1
            continue
        except Exception as exc:  # noqa: BLE001 — report and keep going
            print(f"[import] download failed for {key}: {exc.__class__.__name__}")
    missing += 1

print(f"[import] media: {copied} copied from {local_root}, {downloaded} downloaded, {missing} missing")
PY
}

copy_stage_into_volume() {
  local stage="$1" project volume
  project="$(docker compose config --format json | python3 -c 'import json,sys; print(json.load(sys.stdin)["name"])')"
  volume="${project}_media"
  if ! docker volume inspect "${volume}" >/dev/null 2>&1; then
    docker volume create \
      --label "com.docker.compose.project=${project}" \
      --label "com.docker.compose.volume=media" \
      "${volume}" >/dev/null
  fi
  docker run --rm -v "${volume}:/data/media" -v "${stage}:/src:ro" alpine:3 \
    sh -c 'cp -a /src/. /data/media/' >/dev/null
  log "copied staged media into volume ${volume}"
}

start_postgres
run_migrations

existing_users="$(psql_local -At -c 'SELECT count(*) FROM "user"')"
if [[ "${existing_users}" != "0" && "${FORCE}" -ne 1 ]]; then
  die "local database already has ${existing_users} user(s); re-run with --force to replace imported tables"
fi

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "${WORK_DIR}"' EXIT
MANIFEST="${WORK_DIR}/media-manifest.tsv"

log "loading ${DATA_SQL}"
build_import_sql "${MANIFEST}" >"${WORK_DIR}/import.sql"
psql_local -o /dev/null <"${WORK_DIR}/import.sql"

log "row counts after import:"
psql_local -At -F $'\t' -c "
  SELECT 'user', count(*) FROM \"user\" UNION ALL
  SELECT 'zone', count(*) FROM zone UNION ALL
  SELECT 'camera', count(*) FROM camera UNION ALL
  SELECT 'violation', count(*) FROM violation UNION ALL
  SELECT 'violation_session', count(*) FROM violation_session UNION ALL
  SELECT 'violation_event', count(*) FROM violation_event UNION ALL
  SELECT 'alert_webhook', count(*) FROM alert_webhook UNION ALL
  SELECT 'system_setting', count(*) FROM system_setting" | sed 's/^/[import]   /'
log "media URLs now in local form: $(psql_local -At -c "
  SELECT (SELECT count(*) FROM violation WHERE snapshot_url LIKE '/api/media/%' OR thumbnail_url LIKE '/api/media/%' OR video_url LIKE '/api/media/%')
       + (SELECT count(*) FROM violation_session WHERE thumbnail_url LIKE '/api/media/%' OR video_url LIKE '/api/media/%')
       + (SELECT count(*) FROM violation_event WHERE snapshot_url LIKE '/api/media/%')") row(s)"

if [[ "${SKIP_MEDIA}" -eq 1 ]]; then
  log "skipping media copy (--skip-media)"
elif [[ ! -s "${MANIFEST}" ]]; then
  log "no media referenced by the export"
else
  STAGE="${WORK_DIR}/media"
  mkdir -p "${STAGE}"
  stage_media "${MANIFEST}" "${STAGE}"
  copy_stage_into_volume "${STAGE}"
fi

log "done. Webhook secrets are encrypted on next backend start (DATA_ENCRYPTION_KEY)."
