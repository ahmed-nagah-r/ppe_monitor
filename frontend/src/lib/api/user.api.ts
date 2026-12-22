import type { ManagedUserDto } from '../../types'
import { apiRequest } from './request.js'

export const userApi = {
  list: (token: string) => apiRequest<ManagedUserDto[]>('/users', { token }),

  invite: (token: string, body: { full_name: string; email: string; role: string }) =>
    apiRequest<ManagedUserDto>('/users', { method: 'POST', token, body }),

  update: (token: string, id: string, body: unknown) =>
    apiRequest<ManagedUserDto>(`/users/${id}`, { method: 'PUT', token, body }),

  setActive: (token: string, id: string, isActive: boolean) =>
    apiRequest<ManagedUserDto>(`/users/${id}`, {
      method: 'PUT',
      token,
      body: { is_active: isActive },
    }),

  remove: (token: string, id: string) =>
    apiRequest<void>(`/users/${id}`, { method: 'DELETE', token }),

  /** Emails the user a temporary password; the password is never returned to the admin. */
  resetPassword: (token: string, id: string) =>
    apiRequest<{ message?: string }>(`/users/${id}/reset-password`, { method: 'POST', token }),

  resendInvite: (token: string, id: string) =>
    apiRequest<{ message?: string }>(`/users/${id}/resend-invite`, { method: 'POST', token }),

  exportData: (token: string, id: string) =>
    apiRequest<unknown>(`/users/${id}/export`, { token }),

  erase: (token: string, id: string) =>
    apiRequest<{ message?: string }>(`/users/${id}/erase`, { method: 'POST', token }),
}
