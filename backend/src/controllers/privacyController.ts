import { Request, Response } from 'express'

import { ConflictError, NotFoundError, ValidationError } from '../../../shared/errors/index.js'
import pool from '../config/db.js'
import { container } from '../container.js'
import { markSessionsRevoked } from '../lib/sessionRevocation.js'
import { auditLogRepository, isUuid } from '../repositories/auditLogRepository.js'
import { auditRequest } from '../services/auditLog.js'
import { asyncHandler } from './_base.js'

function userIdParam(req: Request): string {
  const id = String(req.params.id ?? '').trim()
  if (!isUuid(id)) {
    throw new ValidationError('id must be a UUID')
  }
  return id
}

/** GDPR access request: everything stored about the user except credentials. */
export const exportUserData = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const id = userIdParam(req)
  const user = await container.userRepository.findForExport(pool, id)
  if (!user) {
    throw new NotFoundError('User', id)
  }
  const [auditEntries, resolvedViolations] = await Promise.all([
    auditLogRepository.listForUser(pool, id),
    container.userRepository.listResolvedViolationRefs(pool, id),
  ])
  void auditRequest(req, 'user.export', { type: 'user', id })

  res.setHeader('Content-Disposition', `attachment; filename="user-${id}-export.json"`)
  res.json({
    exported_at: new Date().toISOString(),
    user,
    audit_log: auditEntries,
    resolved_violations: resolvedViolations,
  })
})

/** GDPR erasure: anonymize in place so resolved_by / audit_log references stay valid. */
export const eraseUser = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const id = userIdParam(req)
  if (req.user?.id === id) {
    throw new ValidationError('Cannot erase your own account')
  }

  const client = await pool.connect()
  let erased
  try {
    await client.query('BEGIN')
    erased = await container.userRepository.erase(client, id)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }

  if (!erased) {
    const exists = await container.userRepository.findRoleById(pool, id)
    if (exists) throw new ConflictError('User has already been erased')
    throw new NotFoundError('User', id)
  }

  markSessionsRevoked(id, Date.now())
  void auditRequest(req, 'user.erase', { type: 'user', id })
  res.json({ message: 'User erased', user: erased })
})
