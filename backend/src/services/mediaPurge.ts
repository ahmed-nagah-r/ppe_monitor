import type { Pool, PoolClient } from 'pg'

import { MEDIA_URL_PREFIX, mediaKeyFromUrl, purgeCameraMediaDir } from './mediaStorage.js'

export type MediaPurgeScope = { cameraId: string } | { zoneId: string }

export type MediaPurgeResult = {
  camera_ids: string[]
  rows_cleared: number
  files_deleted: number
}

type PurgeTarget = {
  table: 'violation' | 'violation_event' | 'violation_session'
  columns: readonly string[]
  cameraColumn: string
  unlocked: string
}

const PURGE_TARGETS: readonly PurgeTarget[] = [
  {
    table: 'violation',
    columns: ['snapshot_url', 'thumbnail_url', 'video_url'],
    cameraColumn: 'camera_id',
    unlocked: 't.snapshot_locked = false',
  },
  {
    table: 'violation_event',
    columns: ['snapshot_url'],
    cameraColumn: 'camera_id',
    unlocked:
      'NOT EXISTS (SELECT 1 FROM violation_session s WHERE s.id = t.session_id AND s.snapshot_locked)',
  },
  {
    table: 'violation_session',
    columns: ['thumbnail_url', 'video_url'],
    cameraColumn: 'owner_camera_id',
    unlocked: 't.snapshot_locked = false',
  },
]

/** `$1` is the camera or zone id; `$2` is include_locked. */
export function purgeTargetSql(target: PurgeTarget, scope: 'camera' | 'zone'): string {
  const scopeColumn = scope === 'camera' ? target.cameraColumn : 'zone_id'
  const anyMedia = target.columns.map((c) => `t.${c} IS NOT NULL`).join(' OR ')
  return `
    UPDATE ${target.table} t
    SET ${target.columns.map((c) => `${c} = NULL`).join(', ')}
    WHERE t.${scopeColumn} = $1::uuid
      AND (${anyMedia})
      AND ($2::boolean OR ${target.unlocked})`
}

async function camerasInScope(db: Pool | PoolClient, scope: MediaPurgeScope): Promise<string[]> {
  if ('cameraId' in scope) return [scope.cameraId]
  const { rows } = await db.query<{ id: string }>(`SELECT id FROM camera WHERE zone_id = $1::uuid`, [
    scope.zoneId,
  ])
  return rows.map((row) => row.id)
}

/** Keys under `<cameraId>/` still referenced by any row (e.g. locked evidence). */
async function referencedKeys(db: Pool | PoolClient, cameraId: string): Promise<Set<string>> {
  const { rows } = await db.query<{ url: string }>(
    `SELECT url FROM (
       SELECT snapshot_url AS url FROM violation
       UNION ALL SELECT thumbnail_url FROM violation
       UNION ALL SELECT video_url FROM violation
       UNION ALL SELECT snapshot_url FROM violation_event
       UNION ALL SELECT thumbnail_url FROM violation_session
       UNION ALL SELECT video_url FROM violation_session
     ) refs
     WHERE url LIKE $1`,
    [`%${MEDIA_URL_PREFIX}${cameraId}/%`],
  )
  return new Set(rows.map((row) => mediaKeyFromUrl(row.url)).filter((k): k is string => !!k))
}

/**
 * Admin purge: clears media URLs for a camera or zone and deletes the files on disk.
 * Locked evidence is kept unless `includeLocked`.
 */
export async function purgeMedia(
  db: Pool,
  scope: MediaPurgeScope,
  includeLocked: boolean,
): Promise<MediaPurgeResult> {
  const scopeKind = 'cameraId' in scope ? 'camera' : 'zone'
  const scopeId = 'cameraId' in scope ? scope.cameraId : scope.zoneId
  let rowsCleared = 0
  for (const target of PURGE_TARGETS) {
    const { rowCount } = await db.query(purgeTargetSql(target, scopeKind), [scopeId, includeLocked])
    rowsCleared += rowCount ?? 0
  }

  const cameraIds = await camerasInScope(db, scope)
  let filesDeleted = 0
  for (const cameraId of cameraIds) {
    filesDeleted += await purgeCameraMediaDir(cameraId, await referencedKeys(db, cameraId))
  }
  return { camera_ids: cameraIds, rows_cleared: rowsCleared, files_deleted: filesDeleted }
}
