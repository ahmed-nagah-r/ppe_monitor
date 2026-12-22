import type { NextFunction, Request, Response } from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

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

const ACTIVE_M1 = { version: 'm1', filename: 'm1.pt', classes: ['helmet'], unmapped_classes: [] }
const ACTIVE_M2 = { version: 'm2', filename: 'm2.pt', classes: ['vest'], unmapped_classes: ['x'] }

type FetchCall = { url: string; method: string; headers: Record<string, string>; body?: string }

function stubInference(routes: Record<string, () => globalThis.Response>): FetchCall[] {
  const calls: FetchCall[] = []
  globalThis.fetch = vi.fn(async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    calls.push({
      url,
      method,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body as string | undefined,
    })
    const path = new URL(url).pathname
    const handler = routes[`${method} ${path}`]
    if (!handler) throw new Error('connect ECONNREFUSED')
    return handler()
  }) as unknown as typeof fetch
  return calls
}

const json = (body: unknown, status = 200) => (): globalThis.Response =>
  new globalThis.Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

function makePool(persisted: string | null) {
  return {
    query: vi.fn(async (sql: string, _params?: unknown[]) => {
      if (sql.includes('SELECT value FROM system_setting')) {
        return { rows: persisted ? [{ value: { filename: persisted } }] : [] }
      }
      return { rows: [], rowCount: 1 }
    }),
  }
}

const realFetch = globalThis.fetch

async function load(persisted: string | null) {
  const pool = makePool(persisted)
  const auditRequest = vi.fn()
  const recordAudit = vi.fn()
  vi.doMock('../config/db.js', () => ({ default: pool }))
  vi.doMock('../services/auditLog.js', () => ({ auditRequest, recordAudit }))
  const controller = await import('../controllers/modelController.js')
  const service = await import('../services/inferenceModels.js')
  return { pool, auditRequest, recordAudit, ...controller, ...service }
}

async function invoke(
  handler: (req: Request, res: Response, next: NextFunction) => void,
  req: Partial<Request>,
): Promise<MockRes> {
  const res = makeRes()
  await new Promise<void>((resolve, reject) => {
    const originalJson = res.json.bind(res)
    res.json = (body) => {
      originalJson(body)
      resolve()
      return res
    }
    handler(req as Request, res as unknown as Response, (err?: unknown) =>
      err ? reject(err) : resolve(),
    )
  })
  return res
}

const adminReq = { user: { id: 'admin-id', email: 'a@b.c', role: 'admin' as const } }

describe('model management proxy', () => {
  beforeEach(() => {
    vi.resetModules()
    process.env.INFERENCE_URL = 'http://inference:8000'
    process.env.PPE_INTERNAL_API_SECRET = 'internal-secret'
  })

  afterEach(() => {
    globalThis.fetch = realFetch
    vi.resetAllMocks()
  })

  it('GET /api/system/models merges inference state with the persisted preference', async () => {
    const calls = stubInference({
      'GET /models/available': json({ weights_dir: '/app/weights', files: [{ filename: 'm1.pt' }] }),
      'GET /models': json({ models: [{ ...ACTIVE_M1, active: true }] }),
    })
    const { getModels } = await load('m1.pt')

    const res = await invoke(getModels, adminReq)

    expect(res.body).toMatchObject({
      active: ACTIVE_M1,
      persisted: { filename: 'm1.pt' },
      available: { weights_dir: '/app/weights' },
      inference_ok: true,
    })
    expect(calls.every((call) => call.headers['X-Internal-Secret'] === 'internal-secret')).toBe(true)
  })

  it('GET reports inference_ok=false when inference is down', async () => {
    stubInference({})
    const { getModels } = await load(null)

    const res = await invoke(getModels, adminReq)

    expect(res.body).toEqual({
      active: null,
      persisted: null,
      available: null,
      loaded: [],
      inference_ok: false,
    })
  })

  it('activate proxies to inference, persists the filename and audits', async () => {
    const calls = stubInference({ 'POST /models/activate': json({ active: ACTIVE_M2 }) })
    const { activateModel, pool, auditRequest } = await load('m1.pt')
    const req = { ...adminReq, body: { filename: 'm2.pt' } }

    const res = await invoke(activateModel, req)

    expect(res.body).toEqual({ active: ACTIVE_M2, persisted: { filename: 'm2.pt' } })
    expect(JSON.parse(calls[0].body ?? '{}')).toEqual({ filename: 'm2.pt' })
    const upsert = pool.query.mock.calls.find((c) => String(c[0]).includes('INSERT INTO system_setting'))
    expect(upsert?.[1]).toEqual(['active_model', JSON.stringify({ filename: 'm2.pt' }), 'admin-id'])
    expect(auditRequest).toHaveBeenCalledWith(req, 'model.activate', { type: 'model', id: 'm2.pt' }, {
      version: 'm2',
      previous_filename: 'm1.pt',
    })
  })

  it('activate relays inference errors without persisting', async () => {
    stubInference({ 'POST /models/activate': json({ detail: 'Weights file not found' }, 404) })
    const { activateModel, pool } = await load('m1.pt')

    const res = await invoke(activateModel, { ...adminReq, body: { filename: 'nope.pt' } })

    expect(res.statusCode).toBe(404)
    expect(res.body).toEqual({ error: 'Weights file not found' })
    expect(pool.query.mock.calls.some((c) => String(c[0]).includes('INSERT'))).toBe(false)
  })

  it('activate rejects path-like filenames before calling inference', async () => {
    const calls = stubInference({})
    const { activateModel } = await load(null)

    await expect(
      invoke(activateModel, { ...adminReq, body: { filename: '../etc/passwd.pt' } }),
    ).rejects.toThrow(/filename/)
    expect(calls).toHaveLength(0)
  })

  it('rollback persists whatever inference made active', async () => {
    stubInference({ 'POST /models/rollback': json({ active: ACTIVE_M1 }) })
    const { rollbackModel } = await load('m2.pt')

    const res = await invoke(rollbackModel, adminReq)

    expect(res.body).toEqual({ active: ACTIVE_M1, persisted: { filename: 'm1.pt' } })
  })
})

describe('reconcileActiveModel', () => {
  beforeEach(() => {
    vi.resetModules()
    process.env.INFERENCE_URL = 'http://inference:8000'
  })

  afterEach(() => {
    globalThis.fetch = realFetch
    vi.resetAllMocks()
  })

  it('re-activates the persisted model after an inference restart', async () => {
    const calls = stubInference({
      'GET /models': json({ models: [{ ...ACTIVE_M1, active: true }] }),
      'POST /models/activate': json({ active: ACTIVE_M2 }),
    })
    const { reconcileActiveModel, pool, recordAudit } = await load('m2.pt')

    expect(await reconcileActiveModel(pool as never)).toBe('activated')
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      'GET /models',
      'POST /models/activate',
    ])
    expect(recordAudit).toHaveBeenCalledOnce()
  })

  it('does nothing when already in sync, unset, or inference is down', async () => {
    stubInference({ 'GET /models': json({ models: [{ ...ACTIVE_M2, active: true }] }) })
    let loaded = await load('m2.pt')
    expect(await loaded.reconcileActiveModel(loaded.pool as never)).toBe('in_sync')

    vi.resetModules()
    loaded = await load(null)
    expect(await loaded.reconcileActiveModel(loaded.pool as never)).toBe('no_preference')

    vi.resetModules()
    stubInference({})
    loaded = await load('m2.pt')
    expect(await loaded.reconcileActiveModel(loaded.pool as never)).toBe('inference_unavailable')
  })
})
