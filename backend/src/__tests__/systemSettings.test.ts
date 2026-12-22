import type { Request, Response } from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface MockRes {
  statusCode?: number
  body?: unknown
  status: (code: number) => MockRes
  json: (body: unknown) => MockRes
}

function makeRes(): MockRes {
  return {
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

interface PoolStub {
  query: ReturnType<typeof vi.fn>
}

function makePool(rows: unknown[] = []): PoolStub {
  return {
    query: vi.fn(async () => ({ rows })),
  }
}

describe('systemSettingsController.getConfidenceMin', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  afterEach(() => {
    vi.resetAllMocks()
  })

  it('returns the seeded value when row exists', async () => {
    const pool = makePool([
      { value: 0.42, updated_at: '2025-01-01T00:00:00Z', updated_by: null },
    ])
    vi.doMock('../config/db.js', () => ({ default: pool }))
    const { getConfidenceMin } = await import('../controllers/systemSettingsController.js')

    const res = makeRes()
    await getConfidenceMin({} as Request, res as unknown as Response)

    expect(res.body).toMatchObject({
      value: 0.42,
      updated_at: '2025-01-01T00:00:00Z',
      updated_by: null,
    })
  })

  it('returns the default when no row exists', async () => {
    vi.doMock('../config/db.js', () => ({ default: makePool([]) }))
    const { getConfidenceMin } = await import('../controllers/systemSettingsController.js')

    const res = makeRes()
    await getConfidenceMin({} as Request, res as unknown as Response)

    expect(res.body).toMatchObject({ value: 0.35, updated_at: null, updated_by: null })
  })

  it('clamps stored values that drift outside the allowed range', async () => {
    const pool = makePool([
      { value: 5, updated_at: '2025-01-01T00:00:00Z', updated_by: null },
    ])
    vi.doMock('../config/db.js', () => ({ default: pool }))
    const { getConfidenceMin } = await import('../controllers/systemSettingsController.js')

    const res = makeRes()
    await getConfidenceMin({} as Request, res as unknown as Response)

    expect((res.body as { value: number }).value).toBe(1)
  })
})

describe('systemSettingsController.updateConfidenceMin', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  afterEach(() => {
    vi.resetAllMocks()
  })

  async function load(rows: unknown[]) {
    const pool = makePool(rows)
    const auditRequest = vi.fn()
    vi.doMock('../config/db.js', () => ({ default: pool }))
    vi.doMock('../services/auditLog.js', () => ({ auditRequest }))
    const { updateConfidenceMin } = await import('../controllers/systemSettingsController.js')
    return { updateConfidenceMin, pool, auditRequest }
  }

  it('rejects non-numeric values with 400', async () => {
    const { updateConfidenceMin } = await load([])
    const res = makeRes()
    await updateConfidenceMin(
      { body: { value: 'high' } } as unknown as Request,
      res as unknown as Response,
    )
    expect(res.statusCode).toBe(400)
  })

  it('rejects values below the floor with 400', async () => {
    const { updateConfidenceMin } = await load([])
    const res = makeRes()
    await updateConfidenceMin(
      { body: { value: 0.01 } } as unknown as Request,
      res as unknown as Response,
    )
    expect(res.statusCode).toBe(400)
  })

  it('rejects values above the ceiling with 400', async () => {
    const { updateConfidenceMin } = await load([])
    const res = makeRes()
    await updateConfidenceMin(
      { body: { value: 1.5 } } as unknown as Request,
      res as unknown as Response,
    )
    expect(res.statusCode).toBe(400)
  })

  it('persists a valid value and returns the new state', async () => {
    const { updateConfidenceMin, pool, auditRequest } = await load([
      { value: 0.5, updated_at: '2025-02-02T00:00:00Z', updated_by: 'admin-uuid' },
    ])
    const res = makeRes()
    const req = {
      body: { value: 0.5 },
      user: { id: 'admin-uuid', email: 'a@b', role: 'admin' },
    } as unknown as Request
    await updateConfidenceMin(req, res as unknown as Response)

    expect(res.body).toMatchObject({
      value: 0.5,
      updated_at: '2025-02-02T00:00:00Z',
      updated_by: 'admin-uuid',
    })
    expect(pool.query).toHaveBeenCalledOnce()
    const sql = String(pool.query.mock.calls[0]?.[0] ?? '')
    expect(sql).toMatch(/INSERT INTO system_setting/)
    expect(sql).toMatch(/ON CONFLICT \(key\)/)
    expect(auditRequest).toHaveBeenCalledWith(
      req,
      'settings.update',
      expect.objectContaining({ type: 'system_setting' }),
      { value: 0.5 },
    )
  })
})
