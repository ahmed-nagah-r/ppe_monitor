import { describe, expect, it } from 'vitest'

import { recordSessionDeltas, type RecordDeltaInput } from '../services/violationSession.js'

const ZONE = '00000000-0000-4000-a001-000000000001'
const CAM = '00000000-0000-4000-a002-00000000000a'
const SESSION_A = '11111111-1111-4111-8111-111111111111'
const SESSION_B = '22222222-2222-4222-8222-222222222222'
const PERSON = 'site-a:trk_cam_ns_1'

type SessionRow = {
  id: string
  zone_id: string
  person_key: string
  state: string
  owner_camera_id: string | null
  active_missing_ppe: string[]
  canonical_inference_event_id: string | null
  identity_fingerprint: string | null
  opened_at: string
  last_seen_at: string
}

type EventRow = { id: string; session_id: string; violation_type: string; idempotency_key: string }

/**
 * In-memory stand-in for the tables recordSessionDeltas touches. It enforces
 * violation_session_zone_person_active_uidx, honours ON CONFLICT DO NOTHING, and
 * implements pg_advisory_xact_lock as a real async mutex. Every statement yields
 * to the event loop so concurrent calls interleave like separate connections.
 */
class FakeDb {
  sessions = new Map<string, SessionRow>()
  events: EventRow[] = []
  private lockTail = new Map<string, Promise<void>>()

  constructor(private readonly advisoryLocks = true) {}

  seedSession(row: Partial<SessionRow> & { id: string }): void {
    const now = new Date().toISOString()
    this.sessions.set(row.id, {
      zone_id: ZONE,
      person_key: PERSON,
      state: 'UPDATED',
      owner_camera_id: CAM,
      active_missing_ppe: [],
      canonical_inference_event_id: 'evt-old',
      identity_fingerprint: null,
      opened_at: now,
      last_seen_at: now,
      ...row,
    })
  }

  activeSessions(): SessionRow[] {
    return [...this.sessions.values()].filter((s) => s.state === 'ACTIVE' || s.state === 'UPDATED')
  }

  connect() {
    let releaseLock: (() => void) | null = null
    const query = async (sql: string, params: unknown[] = []): Promise<{ rows: unknown[] }> => {
      await new Promise((resolve) => setImmediate(resolve))
      if (sql === 'BEGIN') return { rows: [] }
      if (sql === 'COMMIT' || sql === 'ROLLBACK') {
        releaseLock?.()
        releaseLock = null
        return { rows: [] }
      }
      if (sql.includes('pg_advisory_xact_lock')) {
        if (this.advisoryLocks) releaseLock = await this.acquire(String(params[0]))
        return { rows: [] }
      }
      return { rows: this.execute(sql, params) }
    }
    return { query }
  }

  private async acquire(key: string): Promise<() => void> {
    const previous = this.lockTail.get(key) ?? Promise.resolve()
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    this.lockTail.set(key, previous.then(() => held))
    await previous
    return release
  }

  private execute(sql: string, params: unknown[]): unknown[] {
    if (sql.includes("SET state = 'EXPIRED'")) return []
    if (sql.includes('INNER JOIN zone z')) {
      return this.activeSessions().filter((s) => (params[0] as string[]).includes(s.zone_id))
    }
    if (sql.includes('INSERT INTO violation_session (')) return this.insertSession(sql, params)
    if (sql.includes('FOR UPDATE') && sql.includes('person_key = $2')) {
      return this.activeSessions().filter((s) => s.zone_id === params[0] && s.person_key === params[1])
    }
    if (sql.includes('FOR UPDATE') && sql.includes('WHERE id = $1::uuid')) {
      const row = this.sessions.get(String(params[0]))
      return row ? [row] : []
    }
    if (sql.includes('FROM violation_event ve') && sql.includes('ve.violation_type = $2')) {
      const activeIds = new Set(this.activeSessions().map((s) => s.id))
      const hit = this.events.find((e) => e.violation_type === params[1] && activeIds.has(e.session_id))
      return hit ? [{ id: hit.id, session_id: hit.session_id }] : []
    }
    if (sql.includes('INSERT INTO violation_event')) {
      const key = String(params[7])
      if (this.events.some((e) => e.idempotency_key === key)) return []
      const row = {
        id: `evt-row-${this.events.length + 1}`,
        session_id: String(params[0]),
        violation_type: String(params[1]),
        idempotency_key: key,
      }
      this.events.push(row)
      return [{ id: row.id }]
    }
    if (sql.includes('WHERE ve.id = $1::uuid')) {
      const event = this.events.find((e) => e.id === params[0])
      return event ? [{ id: event.id, missing_ppe: [event.violation_type] }] : []
    }
    if (sql.includes('RETURNING canonical_inference_event_id')) {
      const row = this.sessions.get(String(params[3]))
      if (!row) return []
      row.active_missing_ppe = params[0] as string[]
      row.canonical_inference_event_id ??= String(params[2])
      row.state = 'UPDATED'
      return [{ canonical_inference_event_id: row.canonical_inference_event_id }]
    }
    return []
  }

  private insertSession(sql: string, params: unknown[]): unknown[] {
    const [id, zoneId, personKey, ownerCameraId, , fingerprint, canonicalEventId] = params as string[]
    const clash = this.activeSessions().some((s) => s.zone_id === zoneId && s.person_key === personKey)
    if (clash) {
      if (sql.includes('ON CONFLICT (zone_id, person_key)')) return []
      throw new Error(
        'duplicate key value violates unique constraint "violation_session_zone_person_active_uidx"',
      )
    }
    const now = new Date().toISOString()
    this.sessions.set(id, {
      id,
      zone_id: zoneId,
      person_key: personKey,
      state: 'ACTIVE',
      owner_camera_id: ownerCameraId,
      active_missing_ppe: [],
      canonical_inference_event_id: canonicalEventId,
      identity_fingerprint: fingerprint,
      opened_at: now,
      last_seen_at: now,
    })
    return [{ id }]
  }
}

function input(overrides: Partial<RecordDeltaInput> = {}): RecordDeltaInput {
  return {
    sessionId: SESSION_A,
    zoneId: ZONE,
    logicalZoneIds: [ZONE],
    dedupeGroupKey: 'site-a',
    personKey: PERSON,
    cameraId: CAM,
    deltaMissingPpe: ['helmet'],
    snapshotUrl: '/api/media/cam/snap.jpg',
    confidence: 0.9,
    detectedAt: new Date().toISOString(),
    inferenceEventId: 'evt-a',
    identityFingerprint: null,
    ...overrides,
  }
}

const record = (db: FakeDb, overrides: Partial<RecordDeltaInput>) =>
  recordSessionDeltas(db.connect() as never, input(overrides))

describe('recordSessionDeltas opening the same (zone, person) session', () => {
  it('merges a reopen into the still-active session instead of violating the unique index', async () => {
    const db = new FakeDb()
    const stale = new Date(Date.now() - 20 * 60_000).toISOString()
    db.seedSession({ id: SESSION_A, active_missing_ppe: ['helmet'], opened_at: stale })

    const result = await record(db, {
      sessionId: SESSION_B,
      inferenceEventId: 'evt-b',
      deltaMissingPpe: ['helmet', 'vest'],
    })

    expect(result.sessionId).toBe(SESSION_A)
    expect(result.canonicalEventId).toBe('evt-old')
    expect(result.skippedTypes).toEqual(['helmet'])
    expect(result.createdEvents.map((e) => e.missing_ppe)).toEqual([['vest']])
    expect(db.activeSessions().map((s) => s.id)).toEqual([SESSION_A])
  })

  it('serializes concurrent opens with different inference sessions into one session', async () => {
    const db = new FakeDb()

    const [first, second] = await Promise.all([
      record(db, { sessionId: SESSION_A, inferenceEventId: 'evt-a' }),
      record(db, { sessionId: SESSION_B, inferenceEventId: 'evt-b' }),
    ])

    expect(db.activeSessions()).toHaveLength(1)
    expect(second.sessionId).toBe(first.sessionId)
    expect(first.createdEvents).toHaveLength(1)
    expect(second.createdEvents).toEqual([])
    expect(second.skippedTypes).toEqual(['helmet'])
  })

  it('still merges when the opens interleave without the advisory lock', async () => {
    const db = new FakeDb(false)

    const results = await Promise.all([
      record(db, { sessionId: SESSION_A, inferenceEventId: 'evt-a', deltaMissingPpe: ['helmet'] }),
      record(db, { sessionId: SESSION_B, inferenceEventId: 'evt-b', deltaMissingPpe: ['vest'] }),
    ])

    expect(db.activeSessions()).toHaveLength(1)
    expect(new Set(results.map((r) => r.sessionId)).size).toBe(1)
    expect(db.events.map((e) => e.violation_type).sort()).toEqual(['helmet', 'vest'])
  })

  it('records both types when one inference session posts them concurrently', async () => {
    const db = new FakeDb()

    const results = await Promise.all([
      record(db, { deltaMissingPpe: ['helmet'] }),
      record(db, { deltaMissingPpe: ['vest'] }),
    ])

    expect(results.map((r) => r.sessionId)).toEqual([SESSION_A, SESSION_A])
    expect(db.activeSessions()).toHaveLength(1)
    expect(db.activeSessions()[0].active_missing_ppe).toEqual(['helmet', 'vest'])
  })
})
