import pool from '../config/db.js'
import { sendTemplate } from './emailService.js'
import { inviteEmail } from './emailTemplates.js'
import { createOpaqueToken, hashToken } from './tokenService.js'

export type InviteRecipient = { id: string; full_name: string; email: string }

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) {
    throw new Error(`${name} is required`)
  }
  return value
}

function inviteExpiryMinutes(): number {
  const parsed = Number(requiredEnv('AUTH_INVITE_EXPIRES_MINUTES'))
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error('AUTH_INVITE_EXPIRES_MINUTES must be a positive number')
  }
  return parsed
}

/** Replaces the user's setup token (old links stop working) and emails a fresh setup link. */
export async function reissueInvite(user: InviteRecipient): Promise<void> {
  const expiresInMinutes = inviteExpiryMinutes()
  const verifyToken = createOpaqueToken()
  const verifyExpiresAt = new Date(Date.now() + expiresInMinutes * 60 * 1000)
  await pool.query(
    `UPDATE "user"
     SET email_verification_token_hash = $1,
         email_verification_expires_at = $2
     WHERE id = $3`,
    [hashToken(verifyToken), verifyExpiresAt, user.id],
  )
  const setupUrl = `${requiredEnv('APP_BASE_URL')}/setup-account?token=${encodeURIComponent(verifyToken)}`
  await sendTemplate(
    user.email,
    inviteEmail({ fullName: user.full_name, setupUrl, expiresInMinutes, resent: true }),
  )
}
