import bcrypt from 'bcrypt'
import type { Request, Response } from 'express'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

type MockRes = {
  statusCode: number
  body?: unknown
  cookies: Record<string, unknown>
  status: (code: number) => MockRes
  json: (body: unknown) => MockRes
  cookie: (name: string, value: unknown) => MockRes
}

function makeRes(): MockRes {
  return {
    statusCode: 200,
    cookies: {},
    status(code) {
      this.statusCode = code
      return this
    },
    json(body) {
      this.body = body
      return this
    },
    cookie(name, value) {
      this.cookies[name] = value
      return this
    },
  }
}

let passwordHash = ''

function userRow(overrides: Record<string, unknown> = {}) {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    full_name: 'Sam',
    email: 'sam@example.com',
    role: 'supervisor',
    is_active: true,
    force_password_change: false,
    email_verified: true,
    created_at: '2026-01-01T00:00:00Z',
    password_hash: passwordHash,
    email_verification_token_hash: null,
    email_verification_expires_at: null,
    locked_until: null,
    ...overrides,
  }
}

function makePool(user: Record<string, unknown> | null, lockedAfterFailure = false) {
  return {
    query: vi.fn(async (sql: string, _params?: unknown[]) => {
      if (sql.includes('LOWER(email) = LOWER($1)')) return { rows: user ? [user] : [] }
      if (sql.includes('failed_login_count + 1')) return { rows: [{ locked: lockedAfterFailure }] }
      return { rows: [], rowCount: 1 }
    }),
  }
}

async function load(pool: ReturnType<typeof makePool>) {
  const recordAudit = vi.fn()
  vi.doMock('../config/db.js', () => ({ default: pool }))
  vi.doMock('../services/auditLog.js', () => ({
    recordAudit,
    auditRequest: vi.fn(),
    auditActorFromRequest: () => ({ actorUserId: null, actorType: 'anonymous', ip: '127.0.0.1' }),
  }))
  const { login } = await import('../controllers/authController.js')
  return { login, recordAudit }
}

const loginReq = (password: string) =>
  ({ body: { email: 'Sam@Example.com', password } }) as unknown as Request

describe('authController.login lockout', () => {
  beforeAll(async () => {
    passwordHash = await bcrypt.hash('correct horse battery', 4)
  })

  beforeEach(() => {
    vi.resetModules()
    process.env.JWT_SECRET = 'test-secret-value'
    process.env.AUTH_JWT_EXPIRES_IN = '1h'
  })

  afterEach(() => {
    vi.resetAllMocks()
  })

  it('rejects a locked account with 423 even when the password is right', async () => {
    const pool = makePool(userRow({ locked_until: new Date(Date.now() + 60_000).toISOString() }))
    const { login, recordAudit } = await load(pool)
    const res = makeRes()

    await login(loginReq('correct horse battery'), res as unknown as Response)

    expect(res.statusCode).toBe(423)
    expect(res.cookies.access_token).toBeUndefined()
    expect(recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'auth.login.failure', metadata: { reason: 'locked' } }),
    )
  })

  it('counts a bad password and returns 401 below the threshold', async () => {
    const pool = makePool(userRow())
    const { login } = await load(pool)
    const res = makeRes()

    await login(loginReq('wrong password!!'), res as unknown as Response)

    expect(res.statusCode).toBe(401)
    expect(pool.query.mock.calls.some((c) => String(c[0]).includes('failed_login_count + 1'))).toBe(true)
  })

  it('returns 423 on the failure that reaches the threshold', async () => {
    const { login, recordAudit } = await load(makePool(userRow(), true))
    const res = makeRes()

    await login(loginReq('wrong password!!'), res as unknown as Response)

    expect(res.statusCode).toBe(423)
    expect(recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: { reason: 'bad_password_locked' } }),
    )
  })

  it('treats an expired lock as unlocked and resets counters on success', async () => {
    const pool = makePool(userRow({ locked_until: new Date(Date.now() - 1_000).toISOString() }))
    const { login, recordAudit } = await load(pool)
    const res = makeRes()

    await login(loginReq('correct horse battery'), res as unknown as Response)

    expect(res.statusCode).toBe(200)
    expect(res.cookies.access_token).toBeTypeOf('string')
    expect(
      pool.query.mock.calls.some((c) => String(c[0]).includes('failed_login_count = 0')),
    ).toBe(true)
    expect(recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'auth.login.success' }),
    )
  })

  it('answers unknown emails exactly like bad passwords', async () => {
    const { login } = await load(makePool(null))
    const res = makeRes()

    await login(loginReq('whatever password'), res as unknown as Response)

    expect(res.statusCode).toBe(401)
    expect(res.body).toEqual({ error: 'Invalid credentials' })
  })
})
