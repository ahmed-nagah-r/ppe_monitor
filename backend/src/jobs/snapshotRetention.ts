import type { Pool } from 'pg'

import pool from '../config/db.js'
import { logStructured, serializeError } from '../lib/logger.js'
import { auditLogRepository } from '../repositories/auditLogRepository.js'
import { recordAudit } from '../services/auditLog.js'
import { deleteMediaByUrl } from '../services/mediaStorage.js'

const DEFAULT_IDENTITY_RETENTION_DAYS = 30
const DEFAULT_AUDIT_LOG_RETENTION_DAYS = 365

type RetentionPeriod = 'snapshot' | 'video'

export type RetentionPeriods = {
  snapshotDays: number
  videoDays: number
  identityDays: number
  auditLogDays: number
}

type MediaPruneSpec = {
  table: 'violation' | 'violation_event' | 'violation_session'
  column: 'snapshot_url' | 'thumbnail_url' | 'video_url'
  ageColumn: 'detected_at' | 'last_seen_at'
  unlockedPredicate: string
  period: RetentionPeriod
}

const SESSION_UNLOCKED = 't.snapshot_locked = false'
const EVENT_SESSION_UNLOCKED =
  'NOT EXISTS (SELECT 1 FROM violation_session s WHERE s.id = t.session_id AND s.snapshot_locked)'

/** Every column that can point at a file in MEDIA_DIR. Locked evidence is never pruned. */
const MEDIA_PRUNE_SPECS: readonly MediaPruneSpec[] = [
  { table: 'violation', column: 'snapshot_url', ageColumn: 'detected_at', unlockedPredicate: SESSION_UNLOCKED, period: 'snapshot' },
  { table: 'violation', column: 'thumbnail_url', ageColumn: 'detected_at', unlockedPredicate: SESSION_UNLOCKED, period: 'snapshot' },
  { table: 'violation', column: 'video_url', ageColumn: 'detected_at', unlockedPredicate: SESSION_UNLOCKED, period: 'video' },
  { table: 'violation_event', column: 'snapshot_url', ageColumn: 'detected_at', unlockedPredicate: EVENT_SESSION_UNLOCKED, period: 'snapshot' },
  { table: 'violation_session', column: 'thumbnail_url', ageColumn: 'last_seen_at', unlockedPredicate: SESSION_UNLOCKED, period: 'snapshot' },
  { table: 'violation_session', column: 'video_url', ageColumn: 'last_seen_at', unlockedPredicate: SESSION_UNLOCKED, period: 'video' },
]

function positiveNumber(raw: string | undefined, name: string): number | undefined {
  const value = raw?.trim()
  if (!value) return undefined
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive number`)
  }
  return parsed
}

function requirePositiveNumberEnv(name: string): number {
  const parsed = positiveNumber(process.env[name], name)
  if (parsed === undefined) {
    throw new Error(`${name} is required`)
  }
  return parsed
}

export function retentionPeriodsFromEnv(env: NodeJS.ProcessEnv = process.env): RetentionPeriods {
  const snapshotDays = positiveNumber(env.SNAPSHOT_RETENTION_DAYS, 'SNAPSHOT_RETENTION_DAYS')
  if (snapshotDays === undefined) {
    throw new Error('SNAPSHOT_RETENTION_DAYS is required')
  }
  return {
    snapshotDays,
    videoDays: positiveNumber(env.VIDEO_RETENTION_DAYS, 'VIDEO_RETENTION_DAYS') ?? snapshotDays,
    identityDays:
      positiveNumber(env.IDENTITY_RETENTION_DAYS, 'IDENTITY_RETENTION_DAYS') ??
      DEFAULT_IDENTITY_RETENTION_DAYS,
    auditLogDays:
      positiveNumber(env.AUDIT_LOG_RETENTION_DAYS, 'AUDIT_LOG_RETENTION_DAYS') ??
      DEFAULT_AUDIT_LOG_RETENTION_DAYS,
  }
}

export function pruneMediaSql(spec: MediaPruneSpec): string {
  return `
    WITH expired AS (
      SELECT t.id, t.${spec.column} AS old_url
      FROM ${spec.table} t
      WHERE t.${spec.column} IS NOT NULL
        AND ${spec.unlockedPredicate}
        AND t.${spec.ageColumn} < NOW() - ($1::int * INTERVAL '1 day')
      FOR UPDATE OF t
    )
    UPDATE ${spec.table} u
    SET ${spec.column} = NULL
    FROM expired e
    WHERE u.id = e.id
    RETURNING e.old_url`
}

/** URLs from `urls` that no row references any more (safe to delete from disk). */
export async function unreferencedMediaUrls(db: Pool, urls: readonly string[]): Promise<string[]> {
  if (urls.length === 0) return []
  const { rows } = await db.query<{ url: string }>(
    `SELECT DISTINCT url
     FROM unnest($1::text[]) AS url
     WHERE NOT EXISTS (
             SELECT 1 FROM violation v
             WHERE v.snapshot_url = url OR v.thumbnail_url = url OR v.video_url = url)
       AND NOT EXISTS (SELECT 1 FROM violation_event ve WHERE ve.snapshot_url = url)
       AND NOT EXISTS (
             SELECT 1 FROM violation_session s
             WHERE s.thumbnail_url = url OR s.video_url = url)`,
    [urls],
  )
  return rows.map((row) => row.url)
}

export async function deleteUnreferencedMedia(db: Pool, urls: readonly string[]): Promise<number> {
  let deleted = 0
  for (const url of await unreferencedMediaUrls(db, urls)) {
    try {
      if (await deleteMediaByUrl(url)) deleted += 1
    } catch (error) {
      logStructured('warn', 'retention_media_delete_failed', { url, ...serializeError(error) })
    }
  }
  return deleted
}

async function pruneMedia(db: Pool, periods: RetentionPeriods): Promise<{ cleared: number; files: number }> {
  const prunedUrls: string[] = []
  for (const spec of MEDIA_PRUNE_SPECS) {
    const days = spec.period === 'video' ? periods.videoDays : periods.snapshotDays
    const { rows } = await db.query<{ old_url: string }>(pruneMediaSql(spec), [days])
    prunedUrls.push(...rows.map((row) => row.old_url))
  }
  const files = await deleteUnreferencedMedia(db, prunedUrls)
  return { cleared: prunedUrls.length, files }
}

async function clearIdentityFingerprints(db: Pool, days: number): Promise<number> {
  const violations = await db.query(
    `UPDATE violation
     SET identity_fingerprint = NULL, identity_fp_anchors = '[]'::jsonb
     WHERE (identity_fingerprint IS NOT NULL OR identity_fp_anchors <> '[]'::jsonb)
       AND last_seen_at < NOW() - ($1::int * INTERVAL '1 day')`,
    [days],
  )
  const sessions = await db.query(
    `UPDATE violation_session
     SET identity_fingerprint = NULL
     WHERE identity_fingerprint IS NOT NULL
       AND last_seen_at < NOW() - ($1::int * INTERVAL '1 day')`,
    [days],
  )
  return (violations.rowCount ?? 0) + (sessions.rowCount ?? 0)
}

export type RetentionSummary = {
  media_cleared: number
  files_deleted: number
  fingerprints_cleared: number
  audit_rows_purged: number
}

export const runSnapshotRetention = async (
  db: Pool = pool,
  periods: RetentionPeriods = retentionPeriodsFromEnv(),
): Promise<RetentionSummary> => {
  const media = await pruneMedia(db, periods)
  const summary: RetentionSummary = {
    media_cleared: media.cleared,
    files_deleted: media.files,
    fingerprints_cleared: await clearIdentityFingerprints(db, periods.identityDays),
    audit_rows_purged: await auditLogRepository.purgeOlderThan(db, periods.auditLogDays),
  }
  const changed = Object.values(summary).some((count) => count > 0)
  if (changed) {
    logStructured('info', 'retention_run', summary)
    await recordAudit({ actorType: 'system', action: 'retention.run', metadata: summary }, db)
  }
  return summary
}

export const startSnapshotRetentionJob = (): void => {
  const scheduleMs = requirePositiveNumberEnv('SNAPSHOT_RETENTION_INTERVAL_MS')
  const firstRunMs = requirePositiveNumberEnv('SNAPSHOT_RETENTION_FIRST_RUN_MS')
  const periods = retentionPeriodsFromEnv()

  const run = (phase: string): void => {
    void runSnapshotRetention(pool, periods).catch((error) => {
      logStructured('error', 'retention_run_failed', { phase, ...serializeError(error) })
    })
  }

  setTimeout(() => run('first'), firstRunMs)
  setInterval(() => run('scheduled'), scheduleMs)

  logStructured('info', 'retention_enabled', { interval_ms: scheduleMs, ...periods })
}
