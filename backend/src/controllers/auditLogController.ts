import { Request, Response } from 'express'

import { ValidationError } from '../../../shared/errors/index.js'
import pool from '../config/db.js'
import {
  type AuditLogFilters,
  auditLogRepository,
  isUuid,
} from '../repositories/auditLogRepository.js'
import { asyncHandler } from './_base.js'

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200

function optionalString(value: unknown): string | undefined {
  const text = typeof value === 'string' ? value.trim() : ''
  return text || undefined
}

function optionalDate(value: unknown, name: string): Date | undefined {
  const text = optionalString(value)
  if (!text) return undefined
  const date = new Date(text)
  if (Number.isNaN(date.getTime())) {
    throw new ValidationError(`${name} must be an ISO date`)
  }
  return date
}

function boundedInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number(value)
  return Number.isInteger(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback
}

export function parseAuditLogFilters(query: Record<string, unknown>): AuditLogFilters {
  const actorUserId = optionalString(query.actor_user_id)
  if (actorUserId && !isUuid(actorUserId)) {
    throw new ValidationError('actor_user_id must be a UUID')
  }
  return {
    page: boundedInt(query.page, 1, 1, Number.MAX_SAFE_INTEGER),
    limit: boundedInt(query.limit, DEFAULT_LIMIT, 1, MAX_LIMIT),
    action: optionalString(query.action),
    actorUserId,
    targetType: optionalString(query.target_type),
    targetId: optionalString(query.target_id),
    from: optionalDate(query.from, 'from'),
    to: optionalDate(query.to, 'to'),
  }
}

export const getAuditLog = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const filters = parseAuditLogFilters(req.query as Record<string, unknown>)
  res.json(await auditLogRepository.list(pool, filters))
})
