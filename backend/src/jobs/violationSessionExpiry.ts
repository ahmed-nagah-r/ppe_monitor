import type { Pool } from 'pg'

import pool from '../config/db.js'
import { violationSessionSweepIntervalMs } from '../config/violationEnv.js'
import { logStructured, serializeError } from '../lib/logger.js'
import {
  expireStaleSessionsForScope,
  sessionExpiryLimitsFromEnv,
  type SessionExpiryLimits,
} from '../services/violationSession.js'

/**
 * Ends idle / over-long sessions in every zone, including zones that no longer receive reports
 * (the ingest-path sweep only covers the zone being reported). Sessions stay unresolved.
 */
export const runViolationSessionExpiry = async (
  db: Pool = pool,
  limits: SessionExpiryLimits = sessionExpiryLimitsFromEnv(),
): Promise<string[]> => {
  const expiredIds = await expireStaleSessionsForScope(db, { zoneIds: null, ...limits })
  if (expiredIds.length > 0) {
    logStructured('info', 'violation_sessions_expired', {
      session_ids: expiredIds,
      source: 'sweep',
      ...limits,
    })
  }
  return expiredIds
}

export const startViolationSessionExpiryJob = (db: Pool = pool): void => {
  const intervalMs = violationSessionSweepIntervalMs()
  const limits = sessionExpiryLimitsFromEnv()
  let running = false

  const run = (): void => {
    if (running) return
    running = true
    void runViolationSessionExpiry(db, limits)
      .catch((error) => {
        logStructured('error', 'violation_session_expiry_failed', serializeError(error))
      })
      .finally(() => {
        running = false
      })
  }

  run()
  setInterval(run, intervalMs).unref()
  logStructured('info', 'violation_session_expiry_enabled', { interval_ms: intervalMs, ...limits })
}
