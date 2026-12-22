import { apiBaseUrl as API_BASE } from '../../config/runtimeEnv.js'
import { apiUrl, authHeaders, parseApiErrorMessage } from './_client.js'

/** Non-2xx API response; keeps HTTP status and backend error code for UI branching. */
export class ApiError extends Error {
  readonly status: number
  readonly code?: string

  constructor(message: string, status: number, code?: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

export type ApiRequestOptions = {
  method?: string
  token?: string | null
  body?: unknown
}

/** Backend `/api/health` URL, or null if `VITE_API_BASE_URL` is unset. */
export function getBackendHealthUrl(): string | null {
  return API_BASE ? `${API_BASE}/health` : null
}

export async function apiRequest<T = unknown>(
  path: string,
  opts: ApiRequestOptions = {},
): Promise<T> {
  const res = await fetch(apiUrl(path), {
    method: opts.method ?? 'GET',
    headers: authHeaders(opts.token),
    credentials: 'include',
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  })

  if (!res.ok) {
    let message = `Request failed: ${res.status}`
    let code: string | undefined
    try {
      const j = (await res.json()) as Parameters<typeof parseApiErrorMessage>[0]
      message = parseApiErrorMessage(j, message)
      code = j.code
    } catch {
      /* ignore */
    }
    throw new ApiError(message, res.status, code)
  }

  if (res.status === 204) return undefined as T
  return res.json() as Promise<T>
}

export const hasApiUrl = (): boolean => Boolean(API_BASE)
