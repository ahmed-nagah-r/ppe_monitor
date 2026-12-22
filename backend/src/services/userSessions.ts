import type { Pool, PoolClient } from 'pg'

import { loadSessionRevocations, markSessionsRevoked } from '../lib/sessionRevocation.js'
import { userRepository } from '../repositories/userRepository.js'

export async function revokeUserSessions(db: Pool | PoolClient, userId: string): Promise<void> {
  const revokedAt = await userRepository.revokeSessions(db, userId)
  if (revokedAt) markSessionsRevoked(userId, revokedAt)
}

export async function loadSessionRevocationsFromDb(db: Pool | PoolClient): Promise<void> {
  loadSessionRevocations(await userRepository.listSessionRevocations(db))
}
