import { afterEach, describe, expect, it, vi } from 'vitest'

import { runViolationSessionExpiry } from '../jobs/violationSessionExpiry.js'
import {
  expireStaleSessionsForScope,
  pickCrossCameraCanonicalSessionId,
  recordSessionDeltas,
  type RecordDeltaInput,
  type ZoneSessionPeer,
} from '../services/violationSession.js'

const ZONE = '00000000-0000-4000-a001-000000000001'
const CAM_A = '00000000-0000-4000-a002-00000000000a'
const CAM_B = '00000000-0000-4000-a002-00000000000b'
const CANON_SESSION = '11111111-1111-4111-8111-111111111111'
const INCOMING_SESSION = '22222222-2222-4222-8222-222222222222'

type SessionRow = {
  id: string
  state: string
  owner_camera_id: string | null
  active_missing_ppe: string[]
  canonical_inference_event_id: string | null
}

type Call = { sql: string; params?: unknown[] }

function makeClient(opts: {
  peers?: ZoneSessionPeer[]
  session?: SessionRow | null
  expired?: string[]
  failOn?: string
}) {
  const calls: Call[] = []
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params })
    if (opts.failOn && sql.includes(opts.failOn)) throw new Error('boom')
    if (sql.includes("SET state = 'EXPIRED'")) {
      return { rows: (opts.expired ?? []).map((id) => ({ id })) }
    }
    if (sql.includes('INNER JOIN zone z')) return { rows: opts.peers ?? [] }
    if (sql.includes('INSERT INTO violation_session (')) return { rows: [{ id: params?.[0] }] }
    if (sql.includes('FOR UPDATE')) return { rows: opts.session ? [opts.session] : [] }
    if (sql.includes('INSERT INTO violation_event')) return { rows: [{ id: 'evt-row-1' }] }
    if (sql.includes('WHERE ve.id = $1::uuid')) {
      return { rows: [{ id: 'evt-row-1', missing_ppe: ['vest'] }] }
    }
    if (sql.includes('RETURNING canonical_inference_event_id')) {
      return {
        rows: [
          { canonical_inference_event_id: opts.session?.canonical_inference_event_id ?? params?.[2] },
        ],
      }
    }
    return { rows: [] }
  })
  const sqls = () => calls.map((c) => c.sql)
  return { client: { query } as never, calls, sqls }
}

function input(overrides: Partial<RecordDeltaInput> = {}): RecordDeltaInput {
  return {
    sessionId: INCOMING_SESSION,
    zoneId: ZONE,
    logicalZoneIds: [ZONE],
    dedupeGroupKey: 'site-a',
    personKey: 'site-a:trk_1',
    cameraId: CAM_A,
    deltaMissingPpe: ['helmet'],
    snapshotUrl: '/api/media/cam/snap.jpg',
    confidence: 0.9,
    detectedAt: new Date().toISOString(),
    inferenceEventId: 'evt-merged',
    identityFingerprint: 'd79e3e3e6e4ede08',
    ...overrides,
  }
}

function peer(overrides: Partial<ZoneSessionPeer> = {}): ZoneSessionPeer {
  const now = new Date().toISOString()
  return {
    id: CANON_SESSION,
    identity_fingerprint: 'd79e3e3e6e4ede08',
    owner_camera_id: CAM_A,
    last_seen_at: now,
    opened_at: now,
    person_key: 'site-a:trk_0',
    ...overrides,
  }
}

const openCanonSession = (overrides: Partial<SessionRow> = {}): SessionRow => ({
  id: CANON_SESSION,
  state: 'UPDATED',
  owner_camera_id: CAM_A,
  active_missing_ppe: ['helmet', 'vest'],
  canonical_inference_event_id: 'evt-first',
  ...overrides,
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('recordSessionDeltas merge into existing session', () => {
  it('returns the session canonical_event_id when every delta is already active', async () => {
    const { client, calls } = makeClient({ peers: [peer()], session: openCanonSession() })

    const result = await recordSessionDeltas(client, input())

    expect(result.sessionId).toBe(CANON_SESSION)
    expect(result.createdEvents).toEqual([])
    expect(result.skippedTypes).toEqual(['helmet'])
    expect(result.canonicalEventId).toBe('evt-first')
    const remembered = calls.find((c) => c.sql.includes('INSERT INTO violation_session_inference_event'))
    expect(remembered?.params).toEqual(['evt-merged', CANON_SESSION])
  })

  it('returns its own event id as canonical for a brand-new session', async () => {
    const { client, sqls } = makeClient({ session: null })

    const result = await recordSessionDeltas(client, input({ deltaMissingPpe: ['vest'] }))

    expect(result.sessionId).toBe(INCOMING_SESSION)
    expect(result.createdEvents).toHaveLength(1)
    expect(result.canonicalEventId).toBe('evt-merged')
    const insert = sqls().find((s) => s.includes('INSERT INTO violation_session ('))
    expect(insert).toContain('LEAST(COALESCE($5::timestamptz, NOW()), NOW())')
  })

  it('expires stale sessions in the zone scope before selecting merge peers', async () => {
    const { client, sqls } = makeClient({ session: null, expired: ['old-session'] })

    await recordSessionDeltas(client, input())

    const all = sqls()
    const expiryIdx = all.findIndex((s) => s.includes("SET state = 'EXPIRED'"))
    const peersIdx = all.findIndex((s) => s.includes('INNER JOIN zone z'))
    expect(expiryIdx).toBeGreaterThan(0)
    expect(expiryIdx).toBeLessThan(peersIdx)
  })

  it('does not throw when a second camera reports on a session another camera owns', async () => {
    const { client, sqls } = makeClient({
      peers: [peer()],
      session: openCanonSession({ owner_camera_id: CAM_A }),
    })

    const result = await recordSessionDeltas(client, input({ cameraId: CAM_B }))

    expect(result.sessionId).toBe(CANON_SESSION)
    expect(result.createdEvents).toEqual([])
    expect(result.canonicalEventId).toBe('evt-first')
    const touch = sqls().find((s) => s.includes('GREATEST(last_seen_at, opened_at,'))
    expect(touch).toBeDefined()
    expect(sqls()).toContain('COMMIT')
  })

  it('lets an observer camera write a pending type on another camera’s session', async () => {
    const { client } = makeClient({
      peers: [peer()],
      session: openCanonSession({ owner_camera_id: CAM_A, active_missing_ppe: ['helmet'] }),
    })

    const result = await recordSessionDeltas(
      client,
      input({ cameraId: CAM_B, deltaMissingPpe: ['vest'] }),
    )

    expect(result.createdEvents).toHaveLength(1)
    expect(result.canonicalEventId).toBe('evt-first')
  })

  it('rolls back the transaction and rethrows when a write fails', async () => {
    const { client, sqls } = makeClient({ session: null, failOn: 'INSERT INTO violation_event' })

    await expect(recordSessionDeltas(client, input())).rejects.toThrow('boom')

    expect(sqls()).toContain('BEGIN')
    expect(sqls()).toContain('ROLLBACK')
    expect(sqls()).not.toContain('COMMIT')
  })
})

describe('session expiry', () => {
  it('expires on idle timeout or max duration without resolving', async () => {
    const { client, calls } = makeClient({ expired: ['s1'] })

    const ids = await expireStaleSessionsForScope(client, {
      zoneIds: [ZONE],
      idleTimeoutSec: 900,
      maxDurationSec: 3600,
    })

    expect(ids).toEqual(['s1'])
    expect(calls[0].sql).toContain('s.last_seen_at < NOW()')
    expect(calls[0].sql).toContain('s.opened_at < NOW()')
    expect(calls[0].sql).toContain('s.resolved_at IS NULL')
    expect(calls[0].sql).not.toMatch(/resolved_at\s*=/)
    expect(calls[0].params).toEqual([[ZONE], 900, 3600])
  })

  it('runs even in manual-resolution mode (VIOLATION_AUTO_EXPIRE_ENABLED unset)', async () => {
    vi.stubEnv('VIOLATION_AUTO_EXPIRE_ENABLED', '')
    const { client } = makeClient({ expired: ['s1'] })

    const ids = await expireStaleSessionsForScope(client, {
      zoneIds: [ZONE],
      idleTimeoutSec: 900,
      maxDurationSec: 3600,
    })

    expect(ids).toEqual(['s1'])
  })

  it('skips the query for an empty zone scope', async () => {
    const { client, calls } = makeClient({})

    expect(
      await expireStaleSessionsForScope(client, { zoneIds: [], idleTimeoutSec: 900, maxDurationSec: 3600 }),
    ).toEqual([])
    expect(calls).toHaveLength(0)
  })

  it('periodic sweep covers every zone with env limits', async () => {
    vi.stubEnv('VIOLATION_SESSION_IDLE_TIMEOUT_SEC', '120')
    vi.stubEnv('VIOLATION_SESSION_MAX_DURATION_SEC', '600')
    const { client, calls } = makeClient({ expired: ['june-1', 'june-2'] })

    const ids = await runViolationSessionExpiry(client)

    expect(ids).toEqual(['june-1', 'june-2'])
    expect(calls[0].params).toEqual([null, 120, 600])
  })
})

describe('pickCrossCameraCanonicalSessionId re-identification window', () => {
  it('does not merge into a session opened outside the re-identification window', () => {
    const now = new Date('2026-12-18T20:50:00Z')
    const stale = peer({
      opened_at: '2026-12-18T20:03:03Z',
      last_seen_at: '2026-12-18T20:49:59Z',
    })

    expect(pickCrossCameraCanonicalSessionId([stale], INCOMING_SESSION, 'd79e3e3e6e4ede08', now)).toBeNull()
  })

  it('still merges into a recently opened session', () => {
    const now = new Date('2026-12-18T20:50:00Z')
    const fresh = peer({
      opened_at: '2026-12-18T20:49:00Z',
      last_seen_at: '2026-12-18T20:49:59Z',
    })

    expect(pickCrossCameraCanonicalSessionId([fresh], INCOMING_SESSION, 'd79e3e3e6e4ede08', now)).toBe(
      CANON_SESSION,
    )
  })

  it('applies the window before the merge-single-active shortcut', () => {
    vi.stubEnv('VIOLATION_MERGE_SINGLE_ACTIVE_IN_ZONE', '1')
    const now = new Date('2026-12-18T20:50:00Z')
    const stale = peer({ opened_at: '2026-12-18T20:03:03Z', last_seen_at: '2026-12-18T20:49:59Z' })

    expect(pickCrossCameraCanonicalSessionId([stale], INCOMING_SESSION, null, now)).toBeNull()
  })
})
