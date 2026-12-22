import type { Pool, PoolClient } from 'pg'

import { logStructured } from '../lib/logger.js'
import {
  violationMergeSingleActiveInZone,
  violationReidClusterHammingMax,
  violationReidTemporalSec,
  violationSessionIdleTimeoutSec,
  violationSessionMaxDurationSec,
  violationZoneTypeDedupeSec,
} from '../config/violationEnv.js'
import { hammingU64Hex } from './violationDedupe.js'
import {
  fetchViolationEventDto,
  findZoneCanonicalEventForType,
} from './violationSessionQuery.js'
import type { ViolationDto } from '../../../shared/dto.js'

export type { ZoneCanonicalEvent } from './violationSessionQuery.js'
export { fetchViolationEventDto, findZoneCanonicalEventForType } from './violationSessionQuery.js'

export type ZoneSessionPeer = {
  id: string
  identity_fingerprint: string | null
  owner_camera_id: string | null
  last_seen_at: string
  opened_at: string
  person_key: string
}

export type ViolationSessionState = 'ACTIVE' | 'UPDATED' | 'RESOLVED' | 'EXPIRED'

export type RecordDeltaInput = {
  sessionId: string
  zoneId: string
  /** Zones sharing dedupe_group_key (logical area); defaults to [zoneId]. */
  logicalZoneIds: string[]
  dedupeGroupKey: string
  personKey: string
  cameraId: string | null
  deltaMissingPpe: string[]
  snapshotUrl: string
  confidence: number | null
  detectedAt: string | Date | null
  inferenceEventId: string
  identityFingerprint: string | null
}

export type RecordDeltaResult = {
  sessionId: string
  createdEvents: ViolationDto[]
  skippedTypes: string[]
  /** PPE type → canonical violation_event.id when suppressed as cross-camera duplicate. */
  duplicateOfEventId: Record<string, string>
  sessionState: ViolationSessionState
  /** First inference event id of the target session; media PATCHes should be keyed by it. */
  canonicalEventId: string | null
}

function normalizePpeList(raw: string[]): string[] {
  const allowed = new Set(['helmet', 'vest', 'gloves', 'goggles', 'boots'])
  return [...new Set(raw.map((x) => x.trim().toLowerCase()).filter((x) => allowed.has(x)))].sort()
}

/** Report time capped at server NOW(), so a skewed clock cannot keep a session alive. */
function clampedSeenAtSql(param: string): string {
  return `LEAST(COALESCE(${param}::timestamptz, NOW()), NOW())`
}

function personKeyFor(zoneId: string, trackId: string): string {
  return `${zoneId.trim()}:${trackId.trim()}`
}

export function parseSessionUuid(sessionId: string): string {
  const h = sessionId.trim().replace(/-/g, '').toLowerCase()
  if (!/^[0-9a-f]{32}$/.test(h)) {
    throw new Error('session_id must be a UUID')
  }
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

export function idempotencyKeyFor(
  inferenceEventId: string,
  sessionId: string,
  violationType: string,
): string {
  return `${inferenceEventId.trim()}:${parseSessionUuid(sessionId)}:${violationType.trim().toLowerCase()}`
}

/** Pick an existing zone session for the same physical person (cross-camera). */
export function pickCrossCameraCanonicalSessionId(
  peers: ZoneSessionPeer[],
  incomingSessionId: string,
  incomingFp: string | null,
  incomingAt: Date | null,
): string | null {
  const reidMax = violationReidClusterHammingMax()
  const reidSec = violationReidTemporalSec()
  const mergeSingle = violationMergeSingleActiveInZone()
  const incomingMs = incomingAt?.getTime() ?? Date.now()

  const others = peers.filter(
    (p) =>
      p.id !== incomingSessionId &&
      incomingMs - new Date(p.opened_at).getTime() <= reidSec * 1000,
  )
  if (others.length === 0) return null

  if (mergeSingle && others.length === 1) {
    return others[0].id
  }

  let bestId: string | null = null
  let bestDist = 65

  for (const peer of others) {
    const peerMs = new Date(peer.last_seen_at).getTime()
    const withinTemporal = Math.abs(incomingMs - peerMs) <= reidSec * 1000

    if (!incomingFp || !peer.identity_fingerprint) continue
    const dist = hammingU64Hex(incomingFp, peer.identity_fingerprint)
    if (dist > reidMax || !withinTemporal) continue

    if (dist < bestDist) {
      bestDist = dist
      bestId = peer.id
    }
  }

  return bestId
}

export type SessionExpiryLimits = {
  idleTimeoutSec: number
  maxDurationSec: number
}

export function sessionExpiryLimitsFromEnv(): SessionExpiryLimits {
  return {
    idleTimeoutSec: violationSessionIdleTimeoutSec(),
    maxDurationSec: violationSessionMaxDurationSec(),
  }
}

/**
 * Ends tracking (state EXPIRED) for open sessions that went idle or exceeded the max duration.
 * Never sets `resolved_at`: expired sessions still await manual supervisor review.
 * `zoneIds = null` sweeps every zone.
 */
export async function expireStaleSessionsForScope(
  client: Pool | PoolClient,
  input: { zoneIds: string[] | null } & SessionExpiryLimits,
): Promise<string[]> {
  if (input.zoneIds !== null && input.zoneIds.length === 0) return []
  const { rows } = await client.query<{ id: string }>(
    `UPDATE violation_session s
     SET state = 'EXPIRED'
     WHERE ($1::uuid[] IS NULL OR s.zone_id = ANY($1::uuid[]))
       AND s.state IN ('ACTIVE', 'UPDATED')
       AND s.resolved_at IS NULL
       AND (
         s.last_seen_at < NOW() - ($2::double precision * INTERVAL '1 second')
         OR s.opened_at < NOW() - ($3::double precision * INTERVAL '1 second')
       )
     RETURNING s.id`,
    [input.zoneIds, input.idleTimeoutSec, input.maxDurationSec],
  )
  return rows.map((r) => r.id)
}

async function rememberInferenceEvent(
  client: Pool | PoolClient,
  inferenceEventId: string,
  sessionId: string,
): Promise<void> {
  await client.query(
    `INSERT INTO violation_session_inference_event (inference_event_id, session_id)
     VALUES ($1, $2::uuid)
     ON CONFLICT (inference_event_id) DO NOTHING`,
    [inferenceEventId, sessionId],
  )
}

type LockedSessionRow = {
  id: string
  zone_id: string
  state: ViolationSessionState
  owner_camera_id: string | null
  active_missing_ppe: string[]
  canonical_inference_event_id: string | null
}

const LOCKED_SESSION_COLUMNS = `id, zone_id::text AS zone_id, state, owner_camera_id, active_missing_ppe,
            canonical_inference_event_id`

async function lockSessionById(
  client: Pool | PoolClient,
  sessionId: string,
): Promise<LockedSessionRow[]> {
  const { rows } = await client.query<LockedSessionRow>(
    `SELECT ${LOCKED_SESSION_COLUMNS}
     FROM violation_session
     WHERE id = $1::uuid
     FOR UPDATE`,
    [sessionId],
  )
  return rows
}

type OpenSessionInput = {
  sessionUuid: string
  zoneId: string
  personKey: string
  cameraId: string | null
  detectedAt: string | Date | null
  fpValue: string | null
  inferenceEventId: string
}

type OpenSessionOutcome = { created: true } | { created: false; row: LockedSessionRow }

/** Attempts before giving up when the conflicting active session closes between INSERT and SELECT. */
const OPEN_SESSION_ATTEMPTS = 3

/**
 * Open a new session, or lock the session already active for (zone, person).
 *
 * Inference issues a fresh session_id whenever it reopens an event for a track it
 * retired moments earlier, while the backend session for that track is still open.
 * ON CONFLICT on violation_session_zone_person_active_uidx turns that into a merge.
 */
async function openSessionOrLockActiveForPerson(
  client: Pool | PoolClient,
  input: OpenSessionInput,
): Promise<OpenSessionOutcome> {
  for (let attempt = 0; attempt < OPEN_SESSION_ATTEMPTS; attempt += 1) {
    const { rows: inserted } = await client.query<{ id: string }>(
      `INSERT INTO violation_session (
         id, zone_id, person_key, owner_camera_id, state, active_missing_ppe,
         last_seen_at, opened_at, identity_fingerprint, canonical_inference_event_id
       )
       VALUES ($1::uuid, $2::uuid, $3, $4::uuid, 'ACTIVE', '{}'::text[],
               ${clampedSeenAtSql('$5')}, ${clampedSeenAtSql('$5')}, $6, $7)
       ON CONFLICT (zone_id, person_key) WHERE state IN ('ACTIVE', 'UPDATED') DO NOTHING
       RETURNING id`,
      [
        input.sessionUuid,
        input.zoneId,
        input.personKey,
        input.cameraId,
        input.detectedAt,
        input.fpValue,
        input.inferenceEventId,
      ],
    )
    if (inserted.length > 0) return { created: true }

    const { rows: active } = await client.query<LockedSessionRow>(
      `SELECT ${LOCKED_SESSION_COLUMNS}
       FROM violation_session
       WHERE zone_id = $1::uuid AND person_key = $2 AND state IN ('ACTIVE', 'UPDATED')
       FOR UPDATE`,
      [input.zoneId, input.personKey],
    )
    if (active.length > 0) return { created: false, row: active[0] }
  }
  throw new Error(`could not open or merge violation session for person ${input.personKey}`)
}

/**
 * Persist only delta missing-PPE types for a session (immutable violation_event rows).
 * Idempotent on idempotency_key = {event_id}:{session_id}:{violation_type}.
 * Owns its transaction: any failure rolls back before the error propagates.
 */
export async function recordSessionDeltas(
  client: Pool | PoolClient,
  input: RecordDeltaInput,
): Promise<RecordDeltaResult> {
  try {
    return await recordSessionDeltasInTransaction(client, input)
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  }
}

async function recordSessionDeltasInTransaction(
  client: Pool | PoolClient,
  input: RecordDeltaInput,
): Promise<RecordDeltaResult> {
  const sessionUuid = parseSessionUuid(input.sessionId)
  const zoneId = input.zoneId.trim()
  const scopeZoneIds =
    input.logicalZoneIds.length > 0 ? input.logicalZoneIds : [zoneId]
  const dedupeGroupKey = input.dedupeGroupKey.trim()
  const personKey = input.personKey.trim()
  const delta = normalizePpeList(input.deltaMissingPpe)
  const cameraId = input.cameraId?.trim() || null
  const detectedAt = input.detectedAt ?? null
  const inferenceEventId = input.inferenceEventId.trim()
  const fp = input.identityFingerprint?.trim().toLowerCase() || null
  const fpValue = fp && /^[0-9a-f]{16}$/.test(fp) ? fp : null

  if (!zoneId || !personKey) {
    throw new Error('zoneId and personKey are required')
  }
  if (delta.length === 0) {
    throw new Error('deltaMissingPpe must be non-empty')
  }
  if (!input.snapshotUrl?.trim()) {
    throw new Error('snapshotUrl is required')
  }

  await client.query('BEGIN')
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('vs_dedupe'), hashtext($1::text))`, [
    dedupeGroupKey || zoneId,
  ])

  const expiredIds = await expireStaleSessionsForScope(client, {
    zoneIds: scopeZoneIds,
    ...sessionExpiryLimitsFromEnv(),
  })
  if (expiredIds.length > 0) {
    logStructured('info', 'violation_sessions_expired', {
      zone_id: zoneId,
      session_ids: expiredIds,
      source: 'ingest',
    })
  }

  const incomingAt =
    detectedAt instanceof Date ? detectedAt : detectedAt ? new Date(detectedAt) : new Date()

  const { rows: zonePeers } = await client.query<ZoneSessionPeer>(
    `SELECT s.id, s.identity_fingerprint, s.owner_camera_id, s.last_seen_at::text, s.opened_at::text, s.person_key
     FROM violation_session s
     INNER JOIN zone z ON z.id = s.zone_id AND z.is_active = true
     WHERE s.zone_id = ANY($1::uuid[]) AND s.state IN ('ACTIVE', 'UPDATED')
     ORDER BY s.opened_at ASC`,
    [scopeZoneIds],
  )

  const canonicalFromPeer = pickCrossCameraCanonicalSessionId(
    zonePeers,
    sessionUuid,
    fpValue,
    incomingAt,
  )
  let targetSessionId = canonicalFromPeer ?? sessionUuid
  let existing = await lockSessionById(client, targetSessionId)
  let openedNewSession = false

  if (existing.length === 0 && targetSessionId === sessionUuid) {
    const opened = await openSessionOrLockActiveForPerson(client, {
      sessionUuid,
      zoneId,
      personKey,
      cameraId,
      detectedAt,
      fpValue,
      inferenceEventId,
    })
    if (opened.created) {
      openedNewSession = true
    } else {
      existing = [opened.row]
      targetSessionId = opened.row.id
      logStructured('info', 'violation_session_person_merged', {
        zone_id: zoneId,
        person_key: personKey,
        canonical_session_id: targetSessionId,
        inference_session_id: sessionUuid,
        camera_id: cameraId,
      })
    }
  }

  const persistedZoneId = existing[0]?.zone_id ?? zoneId
  let sessionState: ViolationSessionState = 'ACTIVE'
  const activeSet = new Set(existing[0]?.active_missing_ppe ?? [])
  let canonicalEventId: string | null = existing[0]?.canonical_inference_event_id ?? null

  if (existing.length > 0) {
    const row = existing[0]
    sessionState = row.state
    const ownerCameraId = row.owner_camera_id
    await rememberInferenceEvent(client, inferenceEventId, targetSessionId)

    if (row.state === 'EXPIRED' || row.state === 'RESOLVED') {
      await client.query('COMMIT')
      return {
        sessionId: targetSessionId,
        createdEvents: [],
        skippedTypes: delta,
        duplicateOfEventId: {},
        sessionState: row.state,
        canonicalEventId,
      }
    }

    if (ownerCameraId && cameraId && ownerCameraId !== cameraId) {
      const pendingFromObserver = delta.filter((t) => !activeSet.has(t))
      if (pendingFromObserver.length === 0) {
        await client.query(
          `UPDATE violation_session
           SET last_seen_at = GREATEST(last_seen_at, opened_at, ${clampedSeenAtSql('$1')}),
               state = CASE WHEN state = 'ACTIVE' THEN 'UPDATED' ELSE state END
           WHERE id = $2::uuid`,
          [detectedAt, targetSessionId],
        )
        await client.query('COMMIT')
        if (canonicalFromPeer) {
          logStructured('info', 'violation_session_cross_camera_observer', {
            zone_id: zoneId,
            canonical_session_id: targetSessionId,
            inference_session_id: sessionUuid,
            camera_id: cameraId,
            owner_camera_id: ownerCameraId,
          })
        }
        return {
          sessionId: targetSessionId,
          createdEvents: [],
          skippedTypes: delta,
          duplicateOfEventId: {},
          sessionState,
          canonicalEventId,
        }
      }
      logStructured('info', 'violation_session_cross_camera_observer_writes_pending', {
        zone_id: zoneId,
        canonical_session_id: targetSessionId,
        inference_session_id: sessionUuid,
        camera_id: cameraId,
        owner_camera_id: ownerCameraId,
        pending_types: pendingFromObserver,
      })
    }
    if (cameraId && !ownerCameraId) {
      await client.query(
        `UPDATE violation_session SET owner_camera_id = $1::uuid WHERE id = $2::uuid`,
        [cameraId, targetSessionId],
      )
    }
  } else if (openedNewSession) {
    canonicalEventId = inferenceEventId
    await rememberInferenceEvent(client, inferenceEventId, targetSessionId)
  }

  const skipped: string[] = []
  const duplicateOfEventId: Record<string, string> = {}
  const created: ViolationDto[] = []
  const zoneDedupeSec = violationZoneTypeDedupeSec()

  for (const ppeType of delta) {
    if (activeSet.has(ppeType)) {
      skipped.push(ppeType)
      continue
    }

    const zoneCanon = await findZoneCanonicalEventForType(
      client,
      scopeZoneIds,
      ppeType,
      incomingAt,
      zoneDedupeSec,
    )
    if (zoneCanon && zoneCanon.session_id !== targetSessionId) {
      skipped.push(ppeType)
      duplicateOfEventId[ppeType] = zoneCanon.id
      activeSet.add(ppeType)
      logStructured('info', 'violation_event_zone_duplicate_suppressed', {
        zone_id: zoneId,
        violation_type: ppeType,
        canonical_event_id: zoneCanon.id,
        canonical_session_id: zoneCanon.session_id,
        inference_session_id: sessionUuid,
        target_session_id: targetSessionId,
        canonical_detected_at: zoneCanon.detected_at,
        canonical_camera_id: zoneCanon.camera_id,
        incoming_camera_id: cameraId,
      })
      continue
    }

    const idemKey = idempotencyKeyFor(inferenceEventId, targetSessionId, ppeType)
    const confNum = input.confidence ?? 0
    const snap = input.snapshotUrl.trim()

    const { rows: eventRows } = await client.query<{ id: string }>(
      `INSERT INTO violation_event (
         session_id, violation_type, zone_id, camera_id, snapshot_url, confidence,
         detected_at, idempotency_key
       )
       VALUES ($1::uuid, $2, $3::uuid, $4::uuid, $5, $6, COALESCE($7::timestamptz, NOW()), $8)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id`,
      [targetSessionId, ppeType, persistedZoneId, cameraId, snap, confNum, detectedAt, idemKey],
    )

    if (eventRows.length === 0) {
      skipped.push(ppeType)
      activeSet.add(ppeType)
      continue
    }

    activeSet.add(ppeType)
    const dto = await fetchViolationEventDto(client, eventRows[0].id)
    if (dto) created.push(dto)
  }

  const newActive = [...activeSet].sort()
  const { rows: updatedRows } = await client.query<{ canonical_inference_event_id: string | null }>(
    `UPDATE violation_session
     SET active_missing_ppe = $1::text[],
         last_seen_at = GREATEST(last_seen_at, opened_at, ${clampedSeenAtSql('$2')}),
         canonical_inference_event_id = COALESCE(canonical_inference_event_id, $3),
         state = CASE WHEN state IN ('ACTIVE', 'UPDATED') THEN 'UPDATED' ELSE state END
     WHERE id = $4::uuid
     RETURNING canonical_inference_event_id`,
    [newActive, detectedAt, inferenceEventId, targetSessionId],
  )
  canonicalEventId = updatedRows[0]?.canonical_inference_event_id ?? canonicalEventId

  await client.query('COMMIT')

  if (canonicalFromPeer) {
    logStructured('info', 'violation_session_cross_camera_merged', {
      zone_id: zoneId,
      canonical_session_id: targetSessionId,
      inference_session_id: sessionUuid,
      identity_fingerprint: fpValue,
    })
  }

  if (skipped.length > 0) {
    logStructured('debug', 'violation_session_delta_skipped', {
      session_id: targetSessionId,
      zone_id: zoneId,
      person_key: personKey,
      skipped_types: skipped,
    })
  }

  return {
    sessionId: targetSessionId,
    createdEvents: created,
    skippedTypes: skipped,
    duplicateOfEventId,
    sessionState,
    canonicalEventId,
  }
}

export async function setViolationSessionSnapshotLock(
  client: Pool | PoolClient,
  eventRowId: string,
  locked: boolean,
): Promise<ViolationDto | null> {
  const { rows } = await client.query<{ id: string }>(
    `UPDATE violation_session s
     SET snapshot_locked = $1
     FROM violation_event ve
     WHERE ve.id = $2::uuid AND ve.session_id = s.id
     RETURNING ve.id AS id`,
    [locked, eventRowId],
  )
  if (!rows.length) return null
  return fetchViolationEventDto(client, rows[0].id)
}

/** Resolve the parent session for a violation_event row (manual dashboard review only). */
export async function reviewViolationEvent(
  client: Pool | PoolClient,
  eventRowId: string,
  resolvedByUserId: string,
): Promise<ViolationDto | null> {
  const { rows } = await client.query<{ id: string }>(
    `UPDATE violation_session s
     SET state = 'RESOLVED',
         resolved_at = NOW(),
         resolved_by = $2::uuid
     FROM violation_event ve
     WHERE ve.id = $1::uuid
       AND ve.session_id = s.id
       AND s.resolved_at IS NULL
     RETURNING ve.id AS id`,
    [eventRowId, resolvedByUserId],
  )
  if (!rows.length) return null
  return fetchViolationEventDto(client, rows[0].id)
}

export async function bulkReviewViolationEvents(
  client: Pool | PoolClient,
  eventRowIds: string[],
  resolvedByUserId: string,
): Promise<ViolationDto[]> {
  const { rows } = await client.query<{ id: string }>(
    `UPDATE violation_session s
     SET state = 'RESOLVED',
         resolved_at = NOW(),
         resolved_by = $2::uuid
     FROM violation_event ve
     WHERE ve.id = ANY($1::uuid[])
       AND ve.session_id = s.id
       AND s.resolved_at IS NULL
     RETURNING ve.id AS id`,
    [eventRowIds, resolvedByUserId],
  )
  const out: ViolationDto[] = []
  for (const row of rows) {
    const dto = await fetchViolationEventDto(client, row.id)
    if (dto) out.push(dto)
  }
  return out
}

export { personKeyFor }
