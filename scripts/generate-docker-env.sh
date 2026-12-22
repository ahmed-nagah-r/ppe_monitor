#!/usr/bin/env bash
# Build repository root `.env` for `docker compose` from backend/.env + env.docker.overlay.
# Never prints secret values; only key names.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKEND_ENV="${ROOT_DIR}/backend/.env"
OVERLAY="${ROOT_DIR}/env.docker.overlay"
DOCKER_EXAMPLE="${ROOT_DIR}/.env.docker.example"
OUT="${ROOT_DIR}/.env"

if [[ ! -f "${BACKEND_ENV}" ]]; then
  echo "[error] ${BACKEND_ENV} missing. Run: cp backend/.env.example backend/.env and set secrets."
  exit 1
fi

# shellcheck source=scripts/lib/merge_env_from_example.sh
source "${ROOT_DIR}/scripts/lib/merge_env_from_example.sh"

# Never `source` .env files — values may contain shell metacharacters.
read_env_val() {
  local file="$1" key="$2"
  [[ -f "${file}" ]] || return 0
  grep -E "^${key}=" "${file}" 2>/dev/null | head -n1 | cut -d= -f2- || true
}

set_env_val() {
  local file="$1" key="$2" value="$3" tmp
  tmp="$(mktemp)"
  grep -vE "^[[:space:]]*${key}=" "${file}" >"${tmp}" 2>/dev/null || true
  printf '%s=%s\n' "${key}" "${value}" >>"${tmp}"
  mv "${tmp}" "${file}"
}

apply_overlay() {
  local target="$1"
  local overlay="$2"
  [[ -f "${overlay}" ]] || return 0
  while IFS= read -r line || [[ -n "${line}" ]]; do
    [[ "${line}" =~ ^[[:space:]]*# ]] && continue
    [[ -z "${line//[[:space:]]/}" ]] && continue
    [[ "${line}" == *"="* ]] || continue
    local key="${line%%=*}"
    key="${key//[[:space:]]/}"
    [[ "${key}" =~ ^[A-Z][A-Z0-9_]*$ ]] || continue
    set_env_val "${target}" "${key}" "${line#*=}"
  done <"${overlay}"
}

random_hex() {
  python3 -c "import secrets,sys; print(secrets.token_hex(int(sys.argv[1])))" "$1"
}

# DATA_ENCRYPTION_KEY must stay stable: generate once into backend/.env (the source of truth).
if [[ -z "$(read_env_val "${BACKEND_ENV}" DATA_ENCRYPTION_KEY)" ]]; then
  set_env_val "${BACKEND_ENV}" DATA_ENCRYPTION_KEY "$(random_hex 32)"
  echo "[generate-docker-env] generated DATA_ENCRYPTION_KEY in backend/.env (keep it; back it up)"
fi

# Local Postgres credentials. A backend/.env still pointing at a hosted database (e.g. the old
# Supabase project) must not leak into the container, so fall back to local defaults and keep
# the generated password stable across regenerations (the pgdata volume is initialised once).
previous_pg_password="$(read_env_val "${OUT}" POSTGRES_PASSWORD)"
backend_pg_host="$(read_env_val "${BACKEND_ENV}" POSTGRES_HOST)"
case "${backend_pg_host}" in
  "" | localhost | 127.0.0.1 | postgres) use_backend_pg=1 ;;
  *) use_backend_pg=0 ;;
esac

cp "${BACKEND_ENV}" "${OUT}"
apply_overlay "${OUT}" "${OVERLAY}"

if [[ "${use_backend_pg}" -eq 0 ]]; then
  echo "[generate-docker-env] backend/.env POSTGRES_HOST is remote; using local compose Postgres (user/db 'ppe')"
  set_env_val "${OUT}" POSTGRES_USER ppe
  set_env_val "${OUT}" POSTGRES_DB ppe
  set_env_val "${OUT}" POSTGRES_PASSWORD "${previous_pg_password:-$(random_hex 24)}"
elif [[ -z "$(read_env_val "${OUT}" POSTGRES_PASSWORD)" || "$(read_env_val "${OUT}" POSTGRES_PASSWORD)" == "replace_me" ]]; then
  set_env_val "${OUT}" POSTGRES_PASSWORD "${previous_pg_password:-$(random_hex 24)}"
fi
[[ -n "$(read_env_val "${OUT}" POSTGRES_USER)" ]] || set_env_val "${OUT}" POSTGRES_USER ppe
[[ -n "$(read_env_val "${OUT}" POSTGRES_DB)" ]] || set_env_val "${OUT}" POSTGRES_DB ppe
# docker-compose.yml connects the backend via POSTGRES_*; a leftover URL would point elsewhere.
set_env_val "${OUT}" DATABASE_URL ""

# Keys that belonged to the hosted Supabase / Google setup.
for stale in SUPABASE_URL SUPABASE_SERVICE_KEY SUPABASE_SNAPSHOT_BUCKET GOOGLE_CLIENT_ID \
  VITE_GOOGLE_CLIENT_ID VITE_GOOGLE_GSI_SCRIPT_URL DATABASE_SSL_REJECT_UNAUTHORIZED; do
  tmp="$(mktemp)"
  grep -vE "^[[:space:]]*${stale}=" "${OUT}" >"${tmp}" || true
  mv "${tmp}" "${OUT}"
done

if [[ -f "${DOCKER_EXAMPLE}" ]]; then
  merge_env_from_example "${OUT}" "${DOCKER_EXAMPLE}"
fi

# Keep per-service .env aligned for local non-Docker runs (merge only — never overwrite secrets)
for service in ingestion inference; do
  example="${ROOT_DIR}/${service}/.env.example"
  target="${ROOT_DIR}/${service}/.env"
  if [[ -f "${example}" ]]; then
    [[ -f "${target}" ]] || cp "${example}" "${target}"
    merge_env_from_example "${target}" "${example}"
  fi
done

# Local runs need the same internal secret everywhere; nothing else is copied across, so Docker
# hostnames (inference:8000, redis) never end up in per-service .env files.
backend_secret="$(read_env_val "${BACKEND_ENV}" PPE_INTERNAL_API_SECRET)"
for service in ingestion inference; do
  target="${ROOT_DIR}/${service}/.env"
  [[ -f "${target}" && -n "${backend_secret}" ]] || continue
  current="$(read_env_val "${target}" PPE_INTERNAL_API_SECRET)"
  if [[ -z "${current}" || "${current}" == replace_with_* ]]; then
    set_env_val "${target}" PPE_INTERNAL_API_SECRET "${backend_secret}"
    echo "[generate-docker-env] set PPE_INTERNAL_API_SECRET in ${service}/.env from backend/.env"
  fi
done

# Earlier versions overlaid env.docker.overlay onto ingestion/.env. Remove keys ingestion does not
# use, and restore Docker-only hostnames to the example's localhost values.
INGESTION_ENV="${ROOT_DIR}/ingestion/.env"
INGESTION_EXAMPLE="${ROOT_DIR}/ingestion/.env.example"
if [[ -f "${INGESTION_ENV}" && -f "${INGESTION_EXAMPLE}" ]]; then
  INGESTION_ENV="${INGESTION_ENV}" INGESTION_EXAMPLE="${INGESTION_EXAMPLE}" OVERLAY="${OVERLAY}" \
    python3 <<'PY'
import os
import re
from pathlib import Path

KEY = re.compile(r"^\s*([A-Z][A-Z0-9_]*)=(.*)$")
LEGACY_OVERLAY_KEYS = {
    "NODE_ENV", "PORT", "APP_BASE_URL", "CORS_ORIGINS", "SWAGGER_SERVER_URL",
    "INFERENCE_CORS_ORIGINS", "VITE_API_BASE_URL", "VITE_INFERENCE_URL",
    "VITE_GOOGLE_GSI_SCRIPT_URL", "VITE_GOOGLE_CLIENT_ID", "DATABASE_SSL",
    "DATABASE_SSL_REJECT_UNAUTHORIZED", "POSTGRES_HOST", "POSTGRES_PORT", "MEDIA_DIR",
}
DOCKER_HOST_VALUES = {
    "INFERENCE_URL": "http://inference:8000",
    "BACKEND_URL": "http://backend:3000/api",
    "REDIS_HOST": "redis",
}


def parse(path: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    for line in path.read_text().splitlines():
        match = KEY.match(line)
        if match:
            out.setdefault(match.group(1), match.group(2))
    return out


env_path = Path(os.environ["INGESTION_ENV"])
example = parse(Path(os.environ["INGESTION_EXAMPLE"]))
overlay_keys = set(parse(Path(os.environ["OVERLAY"]))) if Path(os.environ["OVERLAY"]).exists() else set()
stray = (LEGACY_OVERLAY_KEYS | overlay_keys) - set(example)

removed: list[str] = []
restored: list[str] = []
lines: list[str] = []
for line in env_path.read_text().splitlines():
    match = KEY.match(line)
    if match and match.group(1) in stray:
        removed.append(match.group(1))
        continue
    if match and DOCKER_HOST_VALUES.get(match.group(1)) == match.group(2).strip() \
            and match.group(1) in example:
        restored.append(match.group(1))
        line = f"{match.group(1)}={example[match.group(1)]}"
    lines.append(line)

if removed or restored:
    env_path.write_text("\n".join(lines) + "\n")
if removed:
    print(f"[generate-docker-env] removed stray keys from ingestion/.env: {', '.join(sorted(set(removed)))}")
if restored:
    print(f"[generate-docker-env] restored local values in ingestion/.env: {', '.join(sorted(set(restored)))}")
PY
fi

echo "[generate-docker-env] wrote ${OUT} (secrets sourced from backend/.env — do not commit)"
