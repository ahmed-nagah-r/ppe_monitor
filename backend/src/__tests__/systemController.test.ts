import type { Request, Response } from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface MockRes {
  statusCode?: number
  body?: unknown
  status: (code: number) => MockRes
  json: (body: unknown) => MockRes
  send: (body?: unknown) => MockRes
}

function makeRes(): MockRes {
  return {
    status(code) { this.statusCode = code; return this },
    json(body) { this.body = body; return this },
    send(body) { this.body = body; return this },
  }
}

interface PoolStub {
  query: ReturnType<typeof vi.fn>
}

function makePool(behaviour: Record<string, unknown>): PoolStub {
  return {
    query: vi.fn(async (sql: string) => {
      if (sql.includes('service_heartbeat') && sql.includes('active_count')) {
        return {
          rows: [
            {
              ingestion_ok: behaviour.ingestionFresh ?? false,
              active_count: behaviour.activeCameras ?? 0,
              connected_count: behaviour.connectedCameras ?? behaviour.activeCameras ?? 0,
              pipeline_idle: behaviour.pipelineIdle ?? false,
            },
          ],
        }
      }
      return { rows: [] }
    }),
  }
}

const realFetch = globalThis.fetch

function stubInferenceFetch(ok: boolean) {
  globalThis.fetch = vi.fn(async () => {
    if (!ok) {
      throw new Error('inference unreachable')
    }
    return new Response('{"status":"ok"}', { status: 200 })
  }) as unknown as typeof fetch
}

describe('systemController.getSystemStatus', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  afterEach(() => {
    globalThis.fetch = realFetch
    vi.resetAllMocks()
  })

  async function load(behaviour: Record<string, unknown>) {
    vi.doMock('../config/db.js', () => ({ default: makePool(behaviour) }))
    return import('../controllers/systemController.js')
  }

  it('returns live_pipeline_ok=true when all stages are up and a camera is connected', async () => {
    stubInferenceFetch(true)
    const { getSystemStatus } = await load({
      ingestionFresh: true,
      activeCameras: 1,
      connectedCameras: 1,
      pipelineIdle: false,
    })

    const req = {} as Request
    const res = makeRes()
    await getSystemStatus(req, res as unknown as Response)

    expect(res.body).toMatchObject({
      db: { ok: true },
      inference: { ok: true },
      ingestion: { ok: true },
      cameras: { active_count: 1, connected_count: 1 },
      live_pipeline_ok: true,
    })
    const database = (res.body as { database: { ok: boolean; latency_ms?: number } }).database
    expect(database.ok).toBe(true)
    expect(typeof database.latency_ms).toBe('number')
  })

  it('returns live_pipeline_ok=false when pipeline is idle', async () => {
    stubInferenceFetch(true)
    const { getSystemStatus } = await load({
      ingestionFresh: true,
      activeCameras: 1,
      connectedCameras: 0,
      pipelineIdle: true,
    })

    const req = {} as Request
    const res = makeRes()
    await getSystemStatus(req, res as unknown as Response)

    expect(res.body).toMatchObject({
      live_pipeline_ok: false,
      ingestion: { pipeline_idle: true },
    })
  })

  it('returns live_pipeline_ok=false when no zoned active camera exists', async () => {
    stubInferenceFetch(true)
    const { getSystemStatus } = await load({ ingestionFresh: true, activeCameras: 0 })

    const req = {} as Request
    const res = makeRes()
    await getSystemStatus(req, res as unknown as Response)

    expect(res.body).toMatchObject({
      live_pipeline_ok: false,
      cameras: { active_count: 0 },
    })
  })

  it('returns live_pipeline_ok=false when ingestion heartbeat is stale', async () => {
    stubInferenceFetch(true)
    const { getSystemStatus } = await load({ ingestionFresh: false, activeCameras: 1 })

    const req = {} as Request
    const res = makeRes()
    await getSystemStatus(req, res as unknown as Response)

    expect(res.body).toMatchObject({
      ingestion: { ok: false },
      live_pipeline_ok: false,
    })
  })

  it('returns live_pipeline_ok=false when inference is unreachable', async () => {
    stubInferenceFetch(false)
    const { getSystemStatus } = await load({ ingestionFresh: true, activeCameras: 1 })

    const req = {} as Request
    const res = makeRes()
    await getSystemStatus(req, res as unknown as Response)

    expect(res.body).toMatchObject({
      inference: { ok: false },
      live_pipeline_ok: false,
    })
  })
})

describe('systemController.postServiceHeartbeat', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  afterEach(() => {
    vi.resetAllMocks()
  })

  it('rejects missing service_name with 400', async () => {
    vi.doMock('../config/db.js', () => ({ default: makePool({}) }))
    const { postServiceHeartbeat } = await import('../controllers/systemController.js')

    const req = { body: {} } as Request
    const res = makeRes()
    await postServiceHeartbeat(req, res as unknown as Response)

    expect(res.statusCode).toBe(400)
  })

  it('upserts on valid body and returns 204', async () => {
    const pool = makePool({})
    vi.doMock('../config/db.js', () => ({ default: pool }))
    const { postServiceHeartbeat } = await import('../controllers/systemController.js')

    const req = { body: { service_name: 'ingestion', meta: { foo: 'bar' } } } as Request
    const res = makeRes()
    await postServiceHeartbeat(req, res as unknown as Response)

    expect(res.statusCode).toBe(204)
    expect(pool.query).toHaveBeenCalled()
    const sqlSeen = pool.query.mock.calls.map((c) => String(c[0]))
    expect(sqlSeen.some((s) => s.includes('INSERT INTO service_heartbeat'))).toBe(true)
  })
})
