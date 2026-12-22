import { Request, Response } from 'express'
import pool from '../config/db.js'
import { inferenceServiceUrl } from '../config/runtime.js'
import {
  violationDedupeHammingMax,
  violationDedupeWindowSec,
  violationActiveExitTimeoutSec,
  violationClusterHammingMax,
  violationMergeSingleActiveInZone,
  violationFingerprintAnchorsCap,
  violationReidClusterHammingMax,
  violationReidTemporalSec,
  violationSameCameraClusterHammingMax,
} from '../services/violationDedupe.js'
import { sendInternalError } from './_base.js'

const HEARTBEAT_STALE_SECONDS = 15
const INFERENCE_HEALTH_CACHE_TTL_MS = 2_500

let inferenceHealthCache: { ok: boolean; expiresAtMs: number } | null = null

async function inferenceHealthOk(): Promise<boolean> {
  const now = Date.now()
  if (inferenceHealthCache && inferenceHealthCache.expiresAtMs > now) {
    return inferenceHealthCache.ok
  }
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 1500)
  try {
    const res = await fetch(`${inferenceServiceUrl()}/health`, { signal: controller.signal })
    const ok = res.ok
    inferenceHealthCache = { ok, expiresAtMs: now + INFERENCE_HEALTH_CACHE_TTL_MS }
    return ok
  } catch {
    inferenceHealthCache = { ok: false, expiresAtMs: now + INFERENCE_HEALTH_CACHE_TTL_MS }
    return false
  } finally {
    clearTimeout(timeout)
  }
}

export const postServiceHeartbeat = async (req: Request, res: Response): Promise<void> => {
  try {
    const { service_name, meta } = req.body as { service_name?: string; meta?: Record<string, unknown> }
    if (!service_name || !service_name.trim()) {
      res.status(400).json({ error: 'service_name is required' })
      return
    }
    await pool.query(
      `
      INSERT INTO service_heartbeat (service_name, last_seen, meta)
      VALUES ($1, NOW(), COALESCE($2::jsonb, '{}'::jsonb))
      ON CONFLICT (service_name)
      DO UPDATE SET last_seen = NOW(), meta = EXCLUDED.meta
      `,
      [service_name.trim(), JSON.stringify(meta ?? {})],
    )
    res.status(204).send()
  } catch (err) {
    sendInternalError(req, res, err)
  }
}

async function timed<T>(work: Promise<T>): Promise<{ value: T; latencyMs: number }> {
  const startedAt = performance.now()
  const value = await work
  return { value, latencyMs: Math.round((performance.now() - startedAt) * 10) / 10 }
}

export const getSystemStatus = async (_req: Request, res: Response): Promise<void> => {
  try {
    const [inferenceOk, { value: dbState, latencyMs }] = await Promise.all([
      inferenceHealthOk(),
      timed(pool.query<{
        ingestion_ok: boolean
        active_count: number
        connected_count: number
        pipeline_idle: boolean
      }>(
        `
        SELECT
          EXISTS(
            SELECT 1
            FROM service_heartbeat
            WHERE service_name = 'ingestion'
              AND last_seen >= NOW() - ($1::text || ' seconds')::interval
          ) AS ingestion_ok,
          (
            SELECT COUNT(*)::int
            FROM camera
            WHERE status = 'active'
              AND zone_id IS NOT NULL
          ) AS active_count,
          (
            SELECT COUNT(*)::int
            FROM camera
            WHERE status = 'active'
              AND zone_id IS NOT NULL
              AND connection_status = 'connected'
          ) AS connected_count,
          COALESCE(
            (
              SELECT (meta->>'pipeline_idle')::boolean
              FROM service_heartbeat
              WHERE service_name = 'ingestion'
              ORDER BY last_seen DESC
              LIMIT 1
            ),
            false
          ) AS pipeline_idle
        `,
        [String(HEARTBEAT_STALE_SECONDS)],
      )),
    ])
    const activeCount = Number(dbState.rows[0]?.active_count ?? 0)
    const connectedCount = Number(dbState.rows[0]?.connected_count ?? 0)
    const pipelineIdle = Boolean(dbState.rows[0]?.pipeline_idle)
    const ingestionOk = Boolean(dbState.rows[0]?.ingestion_ok)
    res.json({
      db: { ok: true },
      database: { ok: true, latency_ms: latencyMs },
      inference: { ok: inferenceOk },
      ingestion: { ok: ingestionOk, pipeline_idle: pipelineIdle },
      cameras: { active_count: activeCount, connected_count: connectedCount },
      live_pipeline_ok: inferenceOk && ingestionOk && connectedCount > 0 && !pipelineIdle,
      violation_dedupe: {
        window_sec: violationDedupeWindowSec(),
        hamming_max: violationDedupeHammingMax(),
        active_exit_timeout_sec: violationActiveExitTimeoutSec(),
        cluster_hamming_max: violationClusterHammingMax(),
        same_camera_cluster_hamming_max: violationSameCameraClusterHammingMax(),
        reid_temporal_sec: violationReidTemporalSec(),
        reid_cluster_hamming_max: violationReidClusterHammingMax(),
        merge_single_active_in_zone: violationMergeSingleActiveInZone(),
        fp_anchors_cap: violationFingerprintAnchorsCap(),
      },
    })
  } catch {
    res.status(503).json({
      db: { ok: false },
      database: { ok: false },
      inference: { ok: false },
      ingestion: { ok: false, pipeline_idle: true },
      cameras: { active_count: 0, connected_count: 0 },
      live_pipeline_ok: false,
      violation_dedupe: {
        window_sec: violationDedupeWindowSec(),
        hamming_max: violationDedupeHammingMax(),
        active_exit_timeout_sec: violationActiveExitTimeoutSec(),
        cluster_hamming_max: violationClusterHammingMax(),
        same_camera_cluster_hamming_max: violationSameCameraClusterHammingMax(),
        reid_temporal_sec: violationReidTemporalSec(),
        reid_cluster_hamming_max: violationReidClusterHammingMax(),
        merge_single_active_in_zone: violationMergeSingleActiveInZone(),
        fp_anchors_cap: violationFingerprintAnchorsCap(),
      },
    })
  }
}
