/**
 * Typed, centralized reads for violation / dedupe-related environment variables.
 * Semantics match the historical `violationDedupe.ts` helpers (clamp + defaults).
 * `validateEnv.ts` still performs fail-fast checks when variables are set.
 */

/** Legacy no-zone_id fingerprint window (seconds). */
export function violationDedupeWindowSec(): number {
  return Math.min(600, Math.max(10, Number(process.env.VIOLATION_DEDUPE_WINDOW_SEC ?? 180)))
}

/** Legacy no-zone_id Hamming cap. */
export function violationDedupeHammingMax(): number {
  return Math.min(64, Math.max(0, Number(process.env.VIOLATION_DEDUPE_HAMMING_MAX ?? 14)))
}

/**
 * After this many seconds without a merge touch, a new violation row may open
 * for the same zone + missing_ppe (person treated as having left the zone).
 */
export function violationActiveExitTimeoutSec(): number {
  return Math.min(86_400, Math.max(30, Number(process.env.VIOLATION_ACTIVE_EXIT_TIMEOUT_SEC ?? 900)))
}

/**
 * Max Hamming distance for matching a new detection to an **open** violation's
 * anchor set when cameras may differ (stricter).
 */
export function violationClusterHammingMax(): number {
  const raw = process.env.VIOLATION_CLUSTER_HAMMING_MAX?.trim()
  if (raw) {
    const n = Number(raw)
    if (Number.isFinite(n)) return Math.min(64, Math.max(0, n))
  }
  return 30
}

/**
 * Max Hamming when the incoming `camera_id` matches the candidate row's owner camera
 * (same physical stream / track): looser tolerance for angle, lighting, and dHash drift.
 * Defaults to cluster max + 8 if unset.
 */
export function violationSameCameraClusterHammingMax(): number {
  const raw = process.env.VIOLATION_SAME_CAMERA_CLUSTER_HAMMING_MAX?.trim()
  if (raw) {
    const n = Number(raw)
    if (Number.isFinite(n)) return Math.min(64, Math.max(0, n))
  }
  return Math.min(64, violationClusterHammingMax() + 8)
}

/**
 * When the reporting camera differs from the candidate row's camera, still allow
 * re-identification if the new frame falls within this many seconds after the row's
 * `last_seen_at` and Hamming is within `violationReidClusterHammingMax()`.
 */
export function violationReidTemporalSec(): number {
  return Math.min(600, Math.max(0, Number(process.env.VIOLATION_REID_TEMPORAL_SEC ?? 180)))
}

/** Window for treating the same PPE type in a zone as one real-world event (cross-session). */
export function violationZoneTypeDedupeSec(): number {
  const raw = process.env.VIOLATION_ZONE_TYPE_DEDUPE_SEC?.trim()
  if (raw) {
    const n = Number(raw)
    if (Number.isFinite(n)) return Math.min(600, Math.max(30, n))
  }
  return violationReidTemporalSec()
}

export function violationReidClusterHammingMax(): number {
  const raw =
    process.env.VIOLATION_REID_CLUSTER_HAMMING_MAX?.trim() ||
    process.env.VIOLATION_REID_CROSS_CAMERA_HAMMING_MAX?.trim()
  if (raw) {
    const n = Number(raw)
    if (Number.isFinite(n)) return Math.min(64, Math.max(0, n))
  }
  const cluster = violationClusterHammingMax()
  const sameCam = violationSameCameraClusterHammingMax()
  return Math.min(64, Math.max(sameCam, cluster + 14))
}

/**
 * When true and exactly one open violation exists in the zone+missing_ppe window,
 * merge every POST into that row even if fingerprints disagree.
 * Unsafe with multiple simultaneous people — see startup warning in `validateEnv.ts`.
 */
export function violationMergeSingleActiveInZone(): boolean {
  const raw = process.env.VIOLATION_MERGE_SINGLE_ACTIVE_IN_ZONE?.trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes'
}

export function violationFingerprintAnchorsCap(): number {
  return Math.min(32, Math.max(4, Number(process.env.VIOLATION_FP_ANCHORS_CAP ?? 16)))
}

/** When `VIOLATION_LOG_DEDUPE=1`, emit structured merge logs (historically strict `=== '1'`). */
export function violationLogDedupeEnabled(): boolean {
  return process.env.VIOLATION_LOG_DEDUPE?.trim() === '1'
}

/** When true (default), zoned POSTs with track_id use violation_session + violation_event deltas. */
export function violationUseSessionEvents(): boolean {
  const raw = process.env.VIOLATION_USE_SESSION_EVENTS?.trim().toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'no') return false
  return true
}

/**
 * When false (production default), violations stay open until a user resolves them.
 * Disables timeout-based auto-resolve on legacy `violation` rows. Session EXPIRED sweeps are not
 * gated: they end tracking without setting `resolved_at`, so the session still needs review.
 */
export function violationAutoExpireEnabled(): boolean {
  const raw = process.env.VIOLATION_AUTO_EXPIRE_ENABLED?.trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes'
}

function boundedNumberEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim()
  const n = raw ? Number(raw) : fallback
  return Math.min(max, Math.max(min, Number.isFinite(n) ? n : fallback))
}

/**
 * An open session with no report for this long stops tracking (state EXPIRED, still unresolved).
 * Default matches inference `EVENT_ZONE_SESSION_IDLE_SEC`.
 */
export function violationSessionIdleTimeoutSec(): number {
  return boundedNumberEnv('VIOLATION_SESSION_IDLE_TIMEOUT_SEC', 900, 30, 86_400)
}

/** Hard cap on how long one session may absorb reports before it is EXPIRED (still unresolved). */
export function violationSessionMaxDurationSec(): number {
  return boundedNumberEnv('VIOLATION_SESSION_MAX_DURATION_SEC', 3600, 60, 86_400)
}

export function violationSessionSweepIntervalMs(): number {
  return boundedNumberEnv('VIOLATION_SESSION_SWEEP_INTERVAL_MS', 60_000, 5_000, 3_600_000)
}
