import type { AuditLogPageDto } from '../../types'
import { apiRequest } from './request.js'

export const auditApi = {
  /** `page` is 1-based, matching GET /api/audit-log. */
  list: (token: string, params: { page: number; limit: number }) =>
    apiRequest<AuditLogPageDto>(`/audit-log?page=${params.page}&limit=${params.limit}`, { token }),
}
