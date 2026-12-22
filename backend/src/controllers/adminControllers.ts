import { Request, Response } from 'express'

import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../../shared/errors/index.js'
import pool from '../config/db.js'
import { container } from '../container.js'
import { auditRequest } from '../services/auditLog.js'
import { sendTemplate } from '../services/emailService.js'
import { inviteEmail, temporaryPasswordEmail } from '../services/emailTemplates.js'
import { reissueInvite } from '../services/inviteService.js'
import { generateTemporaryPassword, hashPassword } from '../services/passwordService.js'
import { createOpaqueToken, hashToken } from '../services/tokenService.js'
import { revokeUserSessions } from '../services/userSessions.js'
import { asyncHandler } from './_base.js'

function requireAppBaseUrl(): string {
  const value = process.env.APP_BASE_URL?.trim()
  if (!value) {
    throw new Error('APP_BASE_URL is required')
  }
  return value
}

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

function userIdParam(req: Request): string {
  return String(req.params.id ?? '').trim()
}

export const createUser = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const inviteExpiryMinutes = requirePositiveNumberEnv('AUTH_INVITE_EXPIRES_MINUTES')
  const full_name = String(req.body.full_name ?? '').trim()
  const email = String(req.body.email ?? '').trim()
  const { role } = req.body

  if (!full_name || !email || !role) {
    throw new ValidationError('Missing required fields')
  }

  if (!['admin', 'supervisor'].includes(role)) {
    throw new ValidationError('role must be admin or supervisor')
  }

  const password_hash = await hashPassword(createOpaqueToken())
  const verifyToken = createOpaqueToken()
  const verifyTokenHash = hashToken(verifyToken)
  const verifyExpiresAt = new Date(Date.now() + inviteExpiryMinutes * 60 * 1000)
  const appBaseUrl = requireAppBaseUrl()
  const setupUrl = `${appBaseUrl}/setup-account?token=${encodeURIComponent(verifyToken)}`

  const row = await container.userRepository.createInvite(pool, {
    full_name,
    email,
    role,
    password_hash,
    verify_token_hash: verifyTokenHash,
    verify_expires_at: verifyExpiresAt,
  })

  await sendTemplate(
    email,
    inviteEmail({ fullName: full_name, setupUrl, expiresInMinutes: inviteExpiryMinutes }),
  )
  void auditRequest(req, 'user.create', { type: 'user', id: row.id }, { role })

  res.status(201).json(row)
})

export const getUsers = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const { role, is_active } = req.query
  const filters =
    typeof is_active !== 'undefined'
      ? {
          role: role ? String(role) : undefined,
          isActive: String(is_active) === 'true',
        }
      : { role: role ? String(role) : undefined }

  const rows = await container.userRepository.list(pool, filters)
  res.json(rows)
})

export const getUser = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const id = userIdParam(req)
  const isAdmin = req.user?.role === 'admin'
  if (!isAdmin && req.user?.id !== id) {
    throw new ForbiddenError('Insufficient permissions')
  }

  const row = await container.userRepository.findById(pool, id)
  if (!row) {
    throw new NotFoundError('User', id)
  }

  res.json(row)
})

export const updateUser = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const id = userIdParam(req)
  const { full_name, role, is_active } = req.body
  const before = await container.userRepository.findById(pool, id)
  if (!before) {
    throw new NotFoundError('User', id)
  }

  const row = await container.userRepository.update(pool, id, {
    full_name,
    role,
    is_active,
  })

  if (!row) {
    throw new NotFoundError('User', id)
  }

  const roleChanged = before.role !== row.role
  const deactivated = before.is_active && !row.is_active
  // JWTs carry the role, so old tokens must stop working after a role change or deactivation.
  if (roleChanged || deactivated) {
    await revokeUserSessions(pool, id)
  }
  void auditRequest(req, roleChanged ? 'user.role_change' : 'user.update', { type: 'user', id }, {
    ...(roleChanged ? { from_role: before.role, to_role: row.role } : {}),
    ...(before.is_active !== row.is_active ? { is_active: row.is_active } : {}),
    ...(before.full_name !== row.full_name ? { name_changed: true } : {}),
  })

  res.json(row)
})

export const deleteUser = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const id = userIdParam(req)
  if (req.user?.id === id) {
    throw new ValidationError('Cannot delete your own account')
  }

  const role = await container.userRepository.findRoleById(pool, id)
  if (!role) {
    throw new NotFoundError('User', id)
  }

  if (role === 'admin') {
    throw new ForbiddenError(
      'Administrator accounts cannot be deleted. Deactivate the user instead.',
    )
  }

  await container.userRepository.delete(pool, id)
  void auditRequest(req, 'user.delete', { type: 'user', id }, { role })
  res.status(204).send()
})

/** Re-sends the setup link to a user who has not finished account setup yet. */
export const resendUserInvite = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const id = userIdParam(req)
  const user = await container.userRepository.findById(pool, id)
  if (!user) {
    throw new NotFoundError('User', id)
  }
  if (user.erased_at || !user.is_active) {
    throw new ConflictError('Cannot send a setup email to an inactive or erased account')
  }
  if (user.email_verified) {
    throw new ConflictError('User has already completed account setup')
  }

  await reissueInvite(user)
  void auditRequest(req, 'user.invite_resend', { type: 'user', id })

  res.json({ message: 'A new setup email was sent to the user.' })
})

/** Emails a crypto-random temporary password; the password never appears in the API response. */
export const resetUserPassword = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const id = userIdParam(req)
  const temporaryPassword = generateTemporaryPassword()
  const password_hash = await hashPassword(temporaryPassword)

  const row = await container.userRepository.updatePasswordHash(pool, id, password_hash)

  if (!row) {
    throw new NotFoundError('User', id)
  }

  await revokeUserSessions(pool, id)
  await sendTemplate(
    row.email,
    temporaryPasswordEmail({
      fullName: row.full_name,
      temporaryPassword,
      loginUrl: `${requireAppBaseUrl()}/login`,
    }),
  )
  void auditRequest(req, 'user.password_reset', { type: 'user', id })

  res.json({ message: 'A temporary password was emailed to the user.' })
})
