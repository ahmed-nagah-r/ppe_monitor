import type { LoginResponseDto } from '../../types'
import { ApiError, apiRequest } from './request.js'

/** Mirrors the backend password policy so users get feedback before submitting. */
export const PASSWORD_MIN_LENGTH = 10

export function passwordPolicyError(password: string): string | null {
  if (password.length < PASSWORD_MIN_LENGTH) {
    return `Password must be at least ${PASSWORD_MIN_LENGTH} characters`
  }
  return null
}

const INVITE_ERROR_CODES = new Set(['INVITE_PENDING', 'INVITE_EXPIRED', 'EMAIL_NOT_VERIFIED'])

/** True when login was refused because the account invite is still pending or has expired. */
export function isPendingInviteError(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false
  if (err.code && INVITE_ERROR_CODES.has(err.code)) return true
  return err.status === 403 && /invite|setup email|account setup/i.test(err.message)
}

export const authApi = {
  login: (body: { email: string; password: string }) =>
    apiRequest<LoginResponseDto>('/auth/login', { method: 'POST', body }),

  changePassword: (token: string, body: { new_password: string }) =>
    apiRequest<LoginResponseDto>('/auth/change-password', { method: 'POST', token, body }),

  requestPasswordReset: (body: { email: string }) =>
    apiRequest<void>('/auth/request-password-reset', { method: 'POST', body }),

  resetPassword: (body: { token: string; new_password: string }) =>
    apiRequest<void>('/auth/reset-password', { method: 'POST', body }),

  setupAccount: (body: { token: string; new_password: string }) =>
    apiRequest<void>('/auth/setup-account', { method: 'POST', body }),

  resendInvite: (body: { email: string }) =>
    apiRequest<{ message?: string }>('/auth/resend-invite', { method: 'POST', body }),
}
