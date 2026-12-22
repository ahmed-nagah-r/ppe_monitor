import type { Request, Response } from 'express'
import { afterEach, describe, expect, it, vi } from 'vitest'

type MockRes = {
  statusCode: number
  body?: unknown
  status: (code: number) => MockRes
  json: (body: unknown) => MockRes
}

function makeRes(): MockRes {
  return {
    statusCode: 200,
    status(code) {
      this.statusCode = code
      return this
    },
    json(body) {
      this.body = body
      return this
    },
  }
}

const ZONE = '00000000-0000-4000-a001-000000000001'
const CANON_SESSION = '11111111-1111-4111-8111-111111111111'

type Call = { sql: string; params?: unknown[] }

async function load(opts: {
  recordDeltas?: () => Promise<unknown>
  mediaSession?: {
    id: string
    is_canonical: boolean
    video_url?: string | null
    thumbnail_url?: string | null
  } | null
  sessionHasEvents?: boolean
}) {
  const calls: Call[] = []
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params })
      return { rows: [] }
    }),
    release: vi.fn(),
  }
  const pool = {
    connect: vi.fn(async () => client),
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params })
      if (sql.includes('UPDATE violation_session s')) {
        return { rows: opts.mediaSession ? [opts.mediaSession] : [] }
      }
      if (sql.includes('FROM violation_event ve')) {
        if (opts.sessionHasEvents === false) return { rows: [] }
        return { rows: [{ id: 'evt-row-1', snapshot_url: '/first.jpg', video_url: '/first.mp4' }] }
      }
      return { rows: [] }
    }),
  }
  const broadcastViolationUpdated = vi.fn()
  vi.doMock('../config/db.js', () => ({ default: pool }))
  vi.doMock('../realtime/ws.js', () => ({
    broadcastViolationCreated: vi.fn(),
    broadcastViolationUpdated,
  }))
  vi.doMock('../services/webhookDispatcher.js', () => ({
    dispatchViolationWebhooks: vi.fn(async () => {}),
  }))
  vi.doMock('../services/zoneLifecycle.js', () => ({
    syncZoneActiveFromCameras: vi.fn(async () => ({ activated: [], deactivated: [] })),
  }))
  vi.doMock('../services/zoneResolution.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../services/zoneResolution.js')>()),
    resolveCameraZone: vi.fn(async () => ({
      zoneId: ZONE,
      logicalZoneIds: [ZONE],
      dedupeGroupKey: 'site-a',
    })),
  }))
  vi.doMock('../container.js', () => ({
    container: {
      violationSessionService: {
        recordDeltas: vi.fn(opts.recordDeltas ?? (async () => ({}))),
      },
    },
  }))
  const controller = await import('../controllers/violationController.js')
  return { ...controller, calls, client, broadcastViolationUpdated }
}

const sessionPost = {
  camera_id: '00000000-0000-4000-a002-00000000000a',
  zone_id: ZONE,
  track_id: 'trk_7',
  session_id: '22222222-2222-4222-8222-222222222222',
  event_id: 'evt-merged',
  delta_missing_ppe: ['helmet'],
  missing_ppe: ['helmet'],
  snapshot_url: '/api/media/cam/snap.jpg',
}

afterEach(() => {
  vi.resetModules()
  vi.doUnmock('../config/db.js')
  vi.doUnmock('../realtime/ws.js')
  vi.doUnmock('../services/webhookDispatcher.js')
  vi.doUnmock('../services/zoneLifecycle.js')
  vi.doUnmock('../services/zoneResolution.js')
  vi.doUnmock('../container.js')
})

describe('createViolation session merge response', () => {
  it('includes canonical_event_id when the report merged into an existing session', async () => {
    const { createViolation } = await load({
      recordDeltas: async () => ({
        sessionId: CANON_SESSION,
        createdEvents: [],
        skippedTypes: ['helmet'],
        duplicateOfEventId: {},
        sessionState: 'UPDATED',
        canonicalEventId: 'evt-first',
      }),
    })
    const res = makeRes()

    await createViolation({ body: sessionPost } as Request, res as unknown as Response)

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({
      deduplicated: true,
      session_id: CANON_SESSION,
      canonical_event_id: 'evt-first',
      events: [],
    })
  })

  it('rolls back and releases the client when recording deltas fails', async () => {
    const { createViolation, client } = await load({
      recordDeltas: async () => {
        throw new Error('deadlock detected')
      },
    })
    const res = makeRes()

    await createViolation({ body: sessionPost } as Request, res as unknown as Response)

    expect(res.statusCode).toBe(500)
    expect(client.query).toHaveBeenCalledWith('ROLLBACK')
    expect(client.release).toHaveBeenCalledTimes(1)
  })
})

describe('updateViolationMedia for merged inference events', () => {
  it('resolves a merged event id to its session without overwriting existing evidence', async () => {
    const { updateViolationMedia, calls, broadcastViolationUpdated } = await load({
      mediaSession: { id: CANON_SESSION, is_canonical: false },
    })
    const res = makeRes()

    await updateViolationMedia(
      {
        params: { event_id: 'evt-merged' },
        body: { video_url: '/second.mp4', thumbnail_url: '/second.jpg', snapshot_url: '/second-snap.jpg' },
      } as unknown as Request,
      res as unknown as Response,
    )

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ id: 'evt-row-1', video_url: '/first.mp4', snapshot_url: '/first.jpg' })
    const update = calls.find((c) => c.sql.includes('UPDATE violation_session s'))
    expect(update?.sql).toContain('COALESCE(s.video_url, $1)')
    expect(update?.sql).toContain('COALESCE(s.thumbnail_url, $2)')
    expect(update?.sql).toContain('violation_session_inference_event')
    expect(update?.params).toEqual(['/second.mp4', '/second.jpg', 'evt-merged'])
    expect(calls.some((c) => c.sql.includes('UPDATE violation_event SET snapshot_url'))).toBe(false)
    expect(calls.some((c) => c.sql.includes('UPDATE violation\n'))).toBe(false)
    expect(broadcastViolationUpdated).toHaveBeenCalledTimes(1)
  })

  it('still refreshes the snapshot for the canonical event id', async () => {
    const { updateViolationMedia, calls } = await load({
      mediaSession: { id: CANON_SESSION, is_canonical: true },
    })
    const res = makeRes()

    await updateViolationMedia(
      { params: { event_id: 'evt-first' }, body: { snapshot_url: '/final.jpg' } } as unknown as Request,
      res as unknown as Response,
    )

    expect(res.statusCode).toBe(200)
    expect(calls.some((c) => c.sql.includes('UPDATE violation_event SET snapshot_url'))).toBe(true)
  })

  it('returns 200 with the session media when the session has no violation events', async () => {
    const { updateViolationMedia, calls, broadcastViolationUpdated } = await load({
      mediaSession: {
        id: CANON_SESSION,
        is_canonical: true,
        video_url: '/clip.mp4',
        thumbnail_url: '/thumb.jpg',
      },
      sessionHasEvents: false,
    })
    const res = makeRes()

    await updateViolationMedia(
      {
        params: { event_id: 'evt-first' },
        body: { video_url: '/clip.mp4', thumbnail_url: '/thumb.jpg' },
      } as unknown as Request,
      res as unknown as Response,
    )

    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual({
      session_id: CANON_SESSION,
      event_id: 'evt-first',
      video_url: '/clip.mp4',
      thumbnail_url: '/thumb.jpg',
    })
    expect(calls.some((c) => c.sql.includes('UPDATE violation\n'))).toBe(false)
    expect(broadcastViolationUpdated).not.toHaveBeenCalled()
  })

  it('returns 404 when the event id maps to no session or legacy row', async () => {
    const { updateViolationMedia } = await load({ mediaSession: null })
    const res = makeRes()

    await updateViolationMedia(
      { params: { event_id: 'evt-unknown' }, body: { video_url: '/x.mp4' } } as unknown as Request,
      res as unknown as Response,
    )

    expect(res.statusCode).toBe(404)
  })
})
