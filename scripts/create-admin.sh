#!/usr/bin/env bash
# Create or recover an admin account (see backend/src/cli/createAdmin.ts).
#   scripts/create-admin.sh --email admin@example.com --name "Site Admin"
# Prompts for anything not given. Uses the running compose backend when available,
# otherwise runs locally against backend/.env.
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT_DIR}"

if docker compose ps --status running --services 2>/dev/null | grep -qx backend; then
  exec docker compose exec backend node dist/backend/src/cli/createAdmin.js "$@"
fi

cd "${ROOT_DIR}/backend"
exec npx tsx scripts/createAdmin.ts "$@"
