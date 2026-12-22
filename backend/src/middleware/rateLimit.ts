import type { Request } from 'express'
import { rateLimit } from 'express-rate-limit'

import { timingSafeEqualUtf8 } from './auth.js'

const DEFAULT_API_WINDOW_MS = 60_000
const DEFAULT_API_MAX = 600
const INTERNAL_HEADER = 'x-ppe-internal-api-secret'

function requirePositiveNumberEnv(name: string): number {
  const rawValue = process.env[name]?.trim()
  if (!rawValue) {
    throw new Error(`${name} is required`)
  }
  const parsed = Number(rawValue)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive number`)
  }
  return parsed
}

function positiveNumberEnv(name: string, fallback: number): number {
  const parsed = Number(process.env[name]?.trim())
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

const authWindowMs = requirePositiveNumberEnv('RATE_LIMIT_AUTH_WINDOW_MS')
const authStrictMax = requirePositiveNumberEnv('RATE_LIMIT_AUTH_STRICT_MAX')
const authWriteMax = requirePositiveNumberEnv('RATE_LIMIT_AUTH_WRITE_MAX')

/**
 * Unauthenticated auth flows (login, email verification, password reset).
 * Per-IP; tune via RATE_LIMIT_AUTH_STRICT_MAX and RATE_LIMIT_AUTH_WINDOW_MS.
 */
export const authStrictLimiter = rateLimit({
  windowMs: authWindowMs,
  limit: authStrictMax,
  message: { error: 'Too many requests. Please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
})

/**
 * Authenticated auth actions (change password, logout).
 */
export const authWriteLimiter = rateLimit({
  windowMs: authWindowMs,
  limit: authWriteMax,
  message: { error: 'Too many requests. Please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
})

/** Server-to-server traffic (ingestion) carries the internal secret header and is exempt. */
function isInternalServiceRequest(req: Request): boolean {
  const secret = process.env.PPE_INTERNAL_API_SECRET?.trim()
  const presented = req.headers[INTERNAL_HEADER]
  return Boolean(secret) && typeof presented === 'string' && timingSafeEqualUtf8(presented, secret!)
}

/**
 * Coarse per-IP ceiling for the whole `/api` surface. Tune via
 * RATE_LIMIT_API_WINDOW_MS and RATE_LIMIT_API_MAX.
 */
export const apiLimiter = rateLimit({
  windowMs: positiveNumberEnv('RATE_LIMIT_API_WINDOW_MS', DEFAULT_API_WINDOW_MS),
  limit: positiveNumberEnv('RATE_LIMIT_API_MAX', DEFAULT_API_MAX),
  message: { error: 'Too many requests. Please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.path === '/health' || isInternalServiceRequest(req),
})
