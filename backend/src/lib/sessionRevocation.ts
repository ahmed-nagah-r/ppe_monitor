/**
 * Server-side JWT revocation. A user's tokens issued at or before
 * `sessions_revoked_at` are rejected. The map is loaded from the database at
 * startup and updated whenever the backend revokes sessions, so the auth
 * middleware stays synchronous and DB-free.
 */
const revokedAtMsByUser = new Map<string, number>()

export function markSessionsRevoked(userId: string, revokedAt: Date | string | number): void {
  const ms = new Date(revokedAt).getTime()
  if (Number.isFinite(ms)) {
    revokedAtMsByUser.set(userId, ms)
  }
}

export function loadSessionRevocations(
  rows: ReadonlyArray<{ id: string; sessions_revoked_at: Date | string | null }>,
): void {
  revokedAtMsByUser.clear()
  for (const row of rows) {
    if (row.sessions_revoked_at) markSessionsRevoked(row.id, row.sessions_revoked_at)
  }
}

/** JWT `iat` has one-second resolution, so a token minted in the revocation second is also rejected. */
export function isTokenRevoked(payload: { id?: string; iat?: number }): boolean {
  if (!payload.id) return false
  const revokedAtMs = revokedAtMsByUser.get(payload.id)
  if (revokedAtMs === undefined) return false
  if (typeof payload.iat !== 'number') return true
  return payload.iat <= Math.floor(revokedAtMs / 1000)
}

export function clearSessionRevocations(): void {
  revokedAtMsByUser.clear()
}
