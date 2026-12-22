import { useEffect, useState } from 'react'
import { websocketBaseUrl } from '../config/runtimeEnv.js'

const WS_BASE = websocketBaseUrl()
const RETRY_BASE_MS = 1_000
const RETRY_MAX_MS = 30_000
// Server closes with 1008 for missing/invalid/forbidden tokens; retrying cannot succeed.
const POLICY_VIOLATION_CODE = 1008

export interface ViolationEvent {
  type: string
  data: Record<string, unknown>
}

export type RealtimeStatus = 'connected' | 'connecting' | 'disconnected'

type EventListener = (event: ViolationEvent) => void
type StatusListener = (status: RealtimeStatus) => void

interface Connection {
  ws: WebSocket | null
  status: RealtimeStatus
  retryTimer: ReturnType<typeof setTimeout> | null
  retryAttempt: number
  eventListeners: Set<EventListener>
  statusListeners: Set<StatusListener>
}

/** One shared socket per token; kept open while any event or status subscriber is attached. */
const connections = new Map<string, Connection>()

function setStatus(conn: Connection, status: RealtimeStatus) {
  if (conn.status === status) return
  conn.status = status
  conn.statusListeners.forEach((listener) => listener(status))
}

function retryDelay(attempt: number): number {
  const capped = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** attempt)
  return capped / 2 + Math.random() * (capped / 2)
}

function dispatchMessage(conn: Connection, payload: unknown) {
  try {
    const raw = JSON.parse(payload as string) as Record<string, unknown>
    const event: ViolationEvent = {
      type: String(raw.type ?? raw.event ?? 'unknown'),
      data: (raw.data ?? {}) as Record<string, unknown>,
    }
    conn.eventListeners.forEach((listener) => listener(event))
  } catch { /* ignore malformed frames */ }
}

function connect(token: string, conn: Connection) {
  if (connections.get(token) !== conn) return
  conn.retryTimer = null
  setStatus(conn, 'connecting')
  let ws: WebSocket
  try {
    ws = new WebSocket(`${WS_BASE}/ws/violations?token=${encodeURIComponent(token)}`)
  } catch {
    scheduleReconnect(token, conn)
    return
  }
  conn.ws = ws
  ws.onopen = () => {
    conn.retryAttempt = 0
    setStatus(conn, 'connected')
  }
  ws.onmessage = (e) => dispatchMessage(conn, e.data)
  ws.onerror = () => {
    try { ws.close() } catch { /* ignore */ }
  }
  ws.onclose = (e) => {
    if (conn.ws === ws) conn.ws = null
    if (e.code === POLICY_VIOLATION_CODE) {
      setStatus(conn, 'disconnected')
      return
    }
    scheduleReconnect(token, conn)
  }
}

function scheduleReconnect(token: string, conn: Connection) {
  if (connections.get(token) !== conn) return
  setStatus(conn, 'disconnected')
  const delay = retryDelay(conn.retryAttempt)
  conn.retryAttempt += 1
  conn.retryTimer = setTimeout(() => connect(token, conn), delay)
}

function acquire(token: string): Connection {
  const existing = connections.get(token)
  if (existing) return existing
  const conn: Connection = {
    ws: null,
    status: 'connecting',
    retryTimer: null,
    retryAttempt: 0,
    eventListeners: new Set(),
    statusListeners: new Set(),
  }
  connections.set(token, conn)
  connect(token, conn)
  return conn
}

function releaseIfUnused(token: string, conn: Connection) {
  if (conn.eventListeners.size > 0 || conn.statusListeners.size > 0) return
  if (connections.get(token) === conn) connections.delete(token)
  if (conn.retryTimer) clearTimeout(conn.retryTimer)
  const ws = conn.ws
  conn.ws = null
  if (ws) {
    ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null
    try { ws.close() } catch { /* ignore */ }
  }
}

export function subscribeToViolationEvents(
  cb: EventListener,
  token: string | null,
): () => void {
  if (!WS_BASE || !token) return () => {}
  const conn = acquire(token)
  conn.eventListeners.add(cb)
  return () => {
    conn.eventListeners.delete(cb)
    releaseIfUnused(token, conn)
  }
}

/** Subscribes to connection status (also keeps the shared socket open). Emits the current status immediately. */
export function subscribeToRealtimeStatus(
  cb: StatusListener,
  token: string | null,
): () => void {
  if (!WS_BASE || !token) {
    cb('disconnected')
    return () => {}
  }
  const conn = acquire(token)
  conn.statusListeners.add(cb)
  cb(conn.status)
  return () => {
    conn.statusListeners.delete(cb)
    releaseIfUnused(token, conn)
  }
}

export function useRealtimeStatus(token: string | null): RealtimeStatus {
  const [status, setStatusState] = useState<RealtimeStatus>('connecting')
  useEffect(() => subscribeToRealtimeStatus(setStatusState, token), [token])
  return status
}
