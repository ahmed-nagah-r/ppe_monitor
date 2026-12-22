import { apiRequest } from './request.js'
import type { SystemStatus } from '../systemStatus.js'
import type { ActiveModelDto, ModelsStatusDto } from '../../types'

export const systemApi = {
  status: (token: string) => apiRequest<SystemStatus>('/system/status', { token }),

  confidenceMin: (token: string) =>
    apiRequest<{ value: number; updated_at: string | null; updated_by: string | null }>(
      '/system/settings/confidence-min',
      { token },
    ),

  setConfidenceMin: (token: string, value: number) =>
    apiRequest<{ value: number; updated_at: string | null }>(
      '/system/settings/confidence-min',
      { method: 'PATCH', token, body: { value } },
    ),

  models: (token: string) => apiRequest<ModelsStatusDto>('/system/models', { token }),

  activateModel: (token: string, filename: string) =>
    apiRequest<{ active: ActiveModelDto }>('/system/models/activate', {
      method: 'POST',
      token,
      body: { filename },
    }),

  rollbackModel: (token: string) =>
    apiRequest<{ active: ActiveModelDto }>('/system/models/rollback', { method: 'POST', token }),
}
