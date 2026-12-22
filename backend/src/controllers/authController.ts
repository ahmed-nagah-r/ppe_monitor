import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import pool from '../config/db.js';
import { auditActorFromRequest, recordAudit } from '../services/auditLog.js';
import { sendTemplate } from '../services/emailService.js';
import { passwordResetEmail } from '../services/emailTemplates.js';
import { reissueInvite } from '../services/inviteService.js';
import {
  hashPassword,
  passwordPolicyError,
  verifyPassword,
} from '../services/passwordService.js';
import { createOpaqueToken, hashToken } from '../services/tokenService.js';
import { revokeUserSessions } from '../services/userSessions.js';
import type { ManagedUserDto } from '../../../shared/dto.js';
import { sendInternalError } from './_base.js';

const COOKIE_OPTIONS = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
  maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
}

const DEFAULT_LOCKOUT_MAX_ATTEMPTS = 5
const DEFAULT_LOCKOUT_MINUTES = 15

const USER_COLUMNS =
  'id, full_name, email, role, is_active, force_password_change, email_verified, created_at'

const issueAuthToken = (payload: { id: string; email: string; role: string }): string =>
  jwt.sign(payload, process.env.JWT_SECRET!, { expiresIn: requireEnv('AUTH_JWT_EXPIRES_IN') as jwt.SignOptions['expiresIn'] })

function requireEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) {
    throw new Error(`${name} is required`)
  }
  return value
}

function requirePositiveNumberEnv(name: string): number {
  const rawValue = requireEnv(name)
  const parsed = Number(rawValue)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive number`)
  }
  return parsed
}

function positiveIntEnv(name: string, fallback: number): number {
  const parsed = Number(process.env[name]?.trim())
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

function requireAppBaseUrl(): string {
  return requireEnv('APP_BASE_URL')
}

function trimEmail(value: unknown): string {
  return String(value ?? '').trim()
}

function hasActiveEmailInvite(row: {
  email_verification_token_hash: string | null
  email_verification_expires_at: Date | string | null
}): boolean {
  if (!row.email_verification_token_hash || !row.email_verification_expires_at) {
    return false
  }
  return new Date(row.email_verification_expires_at) > new Date()
}

type AuthUserRow = ManagedUserDto & {
  password_hash: string | null
  email_verification_token_hash: string | null
  email_verification_expires_at: Date | string | null
  locked_until: Date | string | null
}

function auditLogin(req: Request, success: boolean, userId: string | null, reason?: string): void {
  const { ip } = auditActorFromRequest(req)
  void recordAudit({
    actorUserId: userId,
    actorType: userId ? 'user' : 'anonymous',
    action: success ? 'auth.login.success' : 'auth.login.failure',
    targetType: userId ? 'user' : null,
    targetId: userId,
    ip,
    metadata: reason ? { reason } : {},
  })
}

function isLocked(user: Pick<AuthUserRow, 'locked_until'>): boolean {
  return Boolean(user.locked_until && new Date(user.locked_until) > new Date())
}

function sendLocked(res: Response): void {
  res.status(423).json({
    error: 'Account temporarily locked after repeated failed sign-ins. Try again later or reset your password.',
    code: 'ACCOUNT_LOCKED',
  })
}

/** Increments the failure counter and locks the account once the threshold is reached. */
async function registerFailedLogin(userId: string): Promise<boolean> {
  const maxAttempts = positiveIntEnv('AUTH_LOCKOUT_MAX_ATTEMPTS', DEFAULT_LOCKOUT_MAX_ATTEMPTS)
  const lockMinutes = positiveIntEnv('AUTH_LOCKOUT_MINUTES', DEFAULT_LOCKOUT_MINUTES)
  const { rows } = await pool.query<{ locked: boolean }>(
    `UPDATE "user"
     SET failed_login_count = failed_login_count + 1,
         locked_until = CASE
           WHEN failed_login_count + 1 >= $2 THEN NOW() + ($3::int * INTERVAL '1 minute')
           ELSE locked_until
         END
     WHERE id = $1
     RETURNING (locked_until IS NOT NULL AND locked_until > NOW()) AS locked`,
    [userId, maxAttempts, lockMinutes],
  )
  return Boolean(rows[0]?.locked)
}

export const login = async (req: Request, res: Response): Promise<void> => {
  try {
    const email = trimEmail(req.body.email)
    const password = String(req.body.password ?? '')

    if (!email || !password) {
      res.status(400).json({ error: 'Missing required fields' })
      return
    }

    const { rows } = await pool.query<AuthUserRow>(
      `SELECT ${USER_COLUMNS}, password_hash, email_verification_token_hash,
              email_verification_expires_at, locked_until
       FROM "user" WHERE LOWER(email) = LOWER($1)`,
      [email],
    )

    const user = rows[0]

    if (!user) {
      await verifyPassword(password, null)
      auditLogin(req, false, null, 'unknown_email')
      res.status(401).json({ error: 'Invalid credentials' })
      return
    }

    if (isLocked(user)) {
      auditLogin(req, false, user.id, 'locked')
      sendLocked(res)
      return
    }
    if (!user.is_active) {
      auditLogin(req, false, user.id, 'inactive')
      res.status(403).json({ error: 'Account is disabled', code: 'ACCOUNT_DISABLED' })
      return
    }
    if (!user.email_verified && hasActiveEmailInvite(user)) {
      res.status(403).json({
        error:
          'Finish account setup using the link in your invite email first (password sign-in is disabled until then). You can use “Resend setup email” on the login page if the link expired.',
        code: 'INVITE_PENDING',
      })
      return
    }
    if (!user.email_verified && user.email_verification_token_hash && !hasActiveEmailInvite(user)) {
      res.status(403).json({
        error:
          'Your invite link has expired. Use “Resend setup email” on the login page with this email address.',
        code: 'INVITE_EXPIRED',
      })
      return
    }

    const valid = await verifyPassword(password, user.password_hash)

    if (!valid) {
      const lockedNow = await registerFailedLogin(user.id)
      auditLogin(req, false, user.id, lockedNow ? 'bad_password_locked' : 'bad_password')
      if (lockedNow) {
        sendLocked(res)
        return
      }
      res.status(401).json({ error: 'Invalid credentials' })
      return
    }

    await pool.query(
      `UPDATE "user"
       SET failed_login_count = 0, locked_until = NULL, email_verified = true
       WHERE id = $1`,
      [user.id],
    )
    user.email_verified = true
    auditLogin(req, true, user.id)

    const token = issueAuthToken({ id: user.id, email: user.email, role: user.role })

    res.cookie('access_token', token, COOKIE_OPTIONS)
    res.json({
      token,
      user: {
        id: user.id,
        full_name: user.full_name,
        email: user.email,
        role: user.role,
        is_active: user.is_active,
        force_password_change: user.force_password_change,
        email_verified: user.email_verified,
        created_at: user.created_at,
      },
    })
  } catch (err) {
    sendInternalError(req, res, err)
  }
}

export const logout = (_req: Request, res: Response): void => {
  res.clearCookie('access_token', COOKIE_OPTIONS)
  res.json({ message: 'Logged out' })
}

export const me = async (req: Request, res: Response): Promise<void> => {
  try {
    const { rows } = await pool.query<ManagedUserDto>(
      `SELECT ${USER_COLUMNS} FROM "user" WHERE id = $1`,
      [req.user!.id]
    )

    if (!rows.length) {
      res.status(404).json({ error: 'User not found' })
      return
    }

    res.json({ user: rows[0] })
  } catch (err) {
    sendInternalError(req, res, err)
  }
}

export const changePassword = async (req: Request, res: Response): Promise<void> => {
  try {
    const { new_password } = req.body
    const policyError = passwordPolicyError(new_password)
    if (policyError) {
      res.status(400).json({ error: policyError })
      return
    }

    const password_hash = await hashPassword(new_password)
    const { rows } = await pool.query<ManagedUserDto>(
      `UPDATE "user"
       SET password_hash = $1, force_password_change = false, failed_login_count = 0, locked_until = NULL
       WHERE id = $2
       RETURNING ${USER_COLUMNS}`,
      [password_hash, req.user!.id],
    )

    if (!rows.length) {
      res.status(404).json({ error: 'User not found' })
      return
    }
    void recordAudit({
      ...auditActorFromRequest(req),
      action: 'auth.password.change',
      targetType: 'user',
      targetId: req.user!.id,
    })
    res.json({ user: rows[0] })
  } catch (err) {
    sendInternalError(req, res, err)
  }
}

/** One-step invite: verify email + set first password (token from admin invite email). */
export const setupAccount = async (req: Request, res: Response): Promise<void> => {
  try {
    const { token, new_password } = req.body
    const tokenTrimmed = String(token ?? '').trim()
    if (!tokenTrimmed) {
      res.status(400).json({ error: 'token is required' })
      return
    }
    const policyError = passwordPolicyError(new_password)
    if (policyError) {
      res.status(400).json({ error: policyError })
      return
    }
    const tokenHash = hashToken(tokenTrimmed)
    const password_hash = await hashPassword(String(new_password))
    const { rows } = await pool.query<ManagedUserDto>(
      `UPDATE "user"
       SET password_hash = $1,
           email_verified = true,
           email_verification_token_hash = NULL,
           email_verification_expires_at = NULL,
           force_password_change = false,
           failed_login_count = 0,
           locked_until = NULL
       WHERE email_verification_token_hash = $2
         AND email_verification_expires_at > NOW()
       RETURNING ${USER_COLUMNS}`,
      [password_hash, tokenHash],
    )
    if (!rows.length) {
      res.status(400).json({ error: 'Invalid or expired invite link' })
      return
    }
    void recordAudit({
      actorUserId: rows[0].id,
      actorType: 'user',
      action: 'auth.account.setup',
      targetType: 'user',
      targetId: rows[0].id,
      ip: auditActorFromRequest(req).ip,
    })
    res.json({ message: 'Account activated', user: rows[0] })
  } catch (err) {
    sendInternalError(req, res, err)
  }
}

/** Legacy: verify only (no password). Prefer setup-account from invite emails. */
export const verifyEmail = async (req: Request, res: Response): Promise<void> => {
  try {
    const { token } = req.body
    const tokenTrimmed = String(token ?? '').trim()
    if (!tokenTrimmed) {
      res.status(400).json({ error: 'token is required' })
      return
    }
    const tokenHash = hashToken(tokenTrimmed)
    const { rows } = await pool.query(
      `UPDATE "user"
       SET email_verified = true,
           email_verification_token_hash = NULL,
           email_verification_expires_at = NULL
       WHERE email_verification_token_hash = $1
         AND email_verification_expires_at > NOW()
       RETURNING ${USER_COLUMNS}`,
      [tokenHash],
    )
    if (!rows.length) {
      res.status(400).json({ error: 'Invalid or expired verification token' })
      return
    }
    res.json({ user: rows[0] })
  } catch (err) {
    sendInternalError(req, res, err)
  }
}

export const resendInviteEmail = async (req: Request, res: Response): Promise<void> => {
  try {
    const email = trimEmail(req.body.email)
    if (!email) {
      res.status(400).json({ error: 'email is required' })
      return
    }
    const { rows } = await pool.query<{ id: string; full_name: string; email: string }>(
      `SELECT id, full_name, email
       FROM "user"
       WHERE LOWER(email) = LOWER($1)
         AND email_verified = false
         AND is_active = true
         AND email_verification_token_hash IS NOT NULL`,
      [email],
    )
    if (!rows.length) {
      res.json({ message: 'If an unverified account exists, a new invite was sent.' })
      return
    }
    await reissueInvite(rows[0])
    res.json({ message: 'If an unverified account exists, a new invite was sent.' })
  } catch (err) {
    sendInternalError(req, res, err)
  }
}

export const requestPasswordReset = async (req: Request, res: Response): Promise<void> => {
  try {
    const passwordResetExpiryMinutes = requirePositiveNumberEnv('AUTH_PASSWORD_RESET_EXPIRES_MINUTES')
    const email = trimEmail(req.body.email)
    if (!email) {
      res.status(400).json({ error: 'email is required' })
      return
    }
    const { rows } = await pool.query<{ id: string; full_name: string; email: string }>(
      `SELECT id, full_name, email FROM "user"
       WHERE LOWER(email) = LOWER($1) AND is_active = true AND erased_at IS NULL`,
      [email],
    )
    if (!rows.length) {
      res.json({ message: 'If the account exists, a reset link was sent' })
      return
    }
    const user = rows[0]
    const token = createOpaqueToken()
    const tokenHash = hashToken(token)
    const expiresAt = new Date(Date.now() + passwordResetExpiryMinutes * 60 * 1000)
    await pool.query(
      `INSERT INTO password_reset_token (user_id, token_hash, expires_at)
       VALUES ($1, $2, $3)`,
      [user.id, tokenHash, expiresAt],
    )
    const appBaseUrl = requireAppBaseUrl()
    const resetUrl = `${appBaseUrl}/reset-password?token=${encodeURIComponent(token)}`
    await sendTemplate(
      user.email,
      passwordResetEmail({
        fullName: user.full_name,
        resetUrl,
        expiresInMinutes: passwordResetExpiryMinutes,
      }),
    )
    res.json({ message: 'If the account exists, a reset link was sent' })
  } catch (err) {
    sendInternalError(req, res, err)
  }
}

export const resetPassword = async (req: Request, res: Response): Promise<void> => {
  const { token, new_password } = req.body
  const tokenTrimmed = String(token ?? '').trim()
  if (!tokenTrimmed) {
    res.status(400).json({ error: 'token is required' })
    return
  }
  const policyError = passwordPolicyError(new_password)
  if (policyError) {
    res.status(400).json({ error: policyError })
    return
  }

  let client
  try {
    const password_hash = await hashPassword(new_password)
    client = await pool.connect()
    await client.query('BEGIN')
    const { rows } = await client.query<{ id: string; user_id: string }>(
      `UPDATE password_reset_token
       SET used_at = NOW()
       WHERE token_hash = $1
         AND used_at IS NULL
         AND expires_at > NOW()
       RETURNING id, user_id`,
      [hashToken(tokenTrimmed)],
    )
    if (!rows.length) {
      await client.query('ROLLBACK')
      res.status(400).json({ error: 'Invalid or expired reset token' })
      return
    }
    const userId = rows[0].user_id
    await client.query(
      `UPDATE "user"
       SET password_hash = $1, force_password_change = false, failed_login_count = 0, locked_until = NULL
       WHERE id = $2`,
      [password_hash, userId],
    )
    await client.query(
      `UPDATE password_reset_token SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL`,
      [userId],
    )
    await revokeUserSessions(client, userId)
    await client.query('COMMIT')
    void recordAudit({
      actorUserId: userId,
      actorType: 'user',
      action: 'auth.password.reset',
      targetType: 'user',
      targetId: userId,
      ip: auditActorFromRequest(req).ip,
    })
    res.json({ message: 'Password reset successful' })
  } catch (err) {
    await client?.query('ROLLBACK').catch(() => undefined)
    sendInternalError(req, res, err)
  } finally {
    client?.release()
  }
}
