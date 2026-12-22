import 'dotenv/config'

import { logStructured } from '../lib/logger.js'
import { violationAutoExpireEnabled, violationMergeSingleActiveInZone } from './violationEnv.js'

/**
 * Fail fast on missing configuration so the process never serves half-configured.
 */
export function validateRequiredEnv(): void {
  const required = [
    'JWT_SECRET',
    'CORS_ORIGINS',
    'SWAGGER_SERVER_URL',
    'PORT',
    'PG_POOL_MAX',
    'PG_IDLE_TIMEOUT_MS',
  ] as const

  const missing = required.filter((name) => !process.env[name]?.trim())
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`)
  }

  const databaseUrl = process.env.DATABASE_URL?.trim()
  const hasDiscrete =
    Boolean(process.env.POSTGRES_HOST?.trim()) &&
    Boolean(process.env.POSTGRES_USER?.trim()) &&
    Boolean(process.env.POSTGRES_PASSWORD?.trim()) &&
    Boolean(process.env.POSTGRES_DB?.trim()) &&
    Boolean(process.env.POSTGRES_PORT?.trim())
  if (!databaseUrl && !hasDiscrete) {
    throw new Error(
      'Database not configured: set DATABASE_URL or POSTGRES_HOST, POSTGRES_PORT, POSTGRES_USER, POSTGRES_PASSWORD, POSTGRES_DB',
    )
  }

  const jwt = process.env.JWT_SECRET!.trim()
  if (jwt.length < 16) {
    throw new Error('JWT_SECRET must be at least 16 characters')
  }

  const internal = process.env.PPE_INTERNAL_API_SECRET?.trim()
  if (internal && internal.length < 8) {
    throw new Error('PPE_INTERNAL_API_SECRET must be at least 8 characters when set')
  }

  const boundedInt = (name: string, low: number, high: number): void => {
    const raw = process.env[name]?.trim()
    if (!raw) return
    const n = Number(raw)
    if (!Number.isFinite(n) || n < low || n > high) {
      throw new Error(`${name} must be a number between ${low} and ${high}`)
    }
  }

  boundedInt('VIOLATION_ACTIVE_EXIT_TIMEOUT_SEC', 30, 86_400)
  boundedInt('VIOLATION_CLUSTER_HAMMING_MAX', 0, 64)
  boundedInt('VIOLATION_SAME_CAMERA_CLUSTER_HAMMING_MAX', 0, 64)
  boundedInt('VIOLATION_REID_TEMPORAL_SEC', 0, 600)
  boundedInt('VIOLATION_REID_CLUSTER_HAMMING_MAX', 0, 64)
  boundedInt('VIOLATION_FP_ANCHORS_CAP', 4, 32)
  boundedInt('VIOLATION_DEDUPE_WINDOW_SEC', 10, 600)
  boundedInt('VIOLATION_DEDUPE_HAMMING_MAX', 0, 64)
  boundedInt('VIOLATION_SESSION_IDLE_TIMEOUT_SEC', 30, 86_400)
  boundedInt('VIOLATION_SESSION_MAX_DURATION_SEC', 60, 86_400)
  boundedInt('VIOLATION_SESSION_SWEEP_INTERVAL_MS', 5_000, 3_600_000)

  if (violationMergeSingleActiveInZone()) {
    logStructured('warn', 'violation_config_merge_single_active_enabled', {
      note:
        'VIOLATION_MERGE_SINGLE_ACTIVE_IN_ZONE merges into the sole open row when only one exists; with multiple people in the same zone+violation type, identity rules still apply but review carefully.',
    })
  }

  if (violationAutoExpireEnabled()) {
    logStructured('warn', 'violation_config_auto_expire_enabled', {
      note: 'Violations may close without manual review. Leave VIOLATION_AUTO_EXPIRE_ENABLED unset in production.',
    })
  } else {
    logStructured('info', 'violation_config_manual_resolution_only', {
      note: 'Violations remain open until an admin or supervisor resolves them.',
    })
  }
}

validateRequiredEnv()
