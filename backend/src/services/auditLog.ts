import type { Request } from 'express'
import type { Pool, PoolClient } from 'pg'

import pool from '../config/db.js'
import { logStructured, serializeError } from '../lib/logger.js'
import {
  type AuditActorType,
  type AuditEntryInput,
  auditLogRepository,
} from '../repositories/auditLogRepository.js'

export type AuditTarget = { type: string; id?: string | null }

type AuditActor = { actorUserId: string | null; actorType: AuditActorType; ip: string | null }

export function auditActorFromRequest(req: Request): AuditActor {
  const ip = req.ip ?? req.socket?.remoteAddress ?? null
  if (!req.user) {
    return { actorUserId: null, actorType: 'anonymous', ip }
  }
  const serviceUserId = process.env.PPE_INTERNAL_SERVICE_USER_ID?.trim()
  if (serviceUserId && req.user.id === serviceUserId) {
    return { actorUserId: null, actorType: 'service', ip }
  }
  return { actorUserId: req.user.id, actorType: 'user', ip }
}

/** Never throws: an audit write failure must not fail the business operation. */
export async function recordAudit(
  entry: AuditEntryInput,
  db: Pool | PoolClient = pool,
): Promise<void> {
  try {
    await auditLogRepository.insert(db, entry)
  } catch (error) {
    logStructured('warn', 'audit_log_write_failed', {
      action: entry.action,
      ...serializeError(error),
    })
  }
}

export function auditRequest(
  req: Request,
  action: string,
  target?: AuditTarget,
  metadata?: Record<string, unknown>,
): Promise<void> {
  return recordAudit({
    ...auditActorFromRequest(req),
    action,
    targetType: target?.type ?? null,
    targetId: target?.id ?? null,
    metadata,
  })
}
