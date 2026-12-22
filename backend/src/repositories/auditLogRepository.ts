import type { Pool, PoolClient } from 'pg'

export type AuditActorType = 'user' | 'service' | 'system' | 'anonymous'

export type AuditEntryInput = {
  action: string
  actorUserId?: string | null
  actorType: AuditActorType
  targetType?: string | null
  targetId?: string | null
  ip?: string | null
  metadata?: Record<string, unknown>
}

export type AuditLogRow = {
  id: string
  at: string
  actor_user_id: string | null
  actor_type: AuditActorType
  actor_email: string | null
  action: string
  target_type: string | null
  target_id: string | null
  ip: string | null
  metadata: Record<string, unknown>
}

export type AuditLogFilters = {
  page: number
  limit: number
  action?: string
  actorUserId?: string
  targetType?: string
  targetId?: string
  from?: Date
  to?: Date
}

export type AuditLogPage = {
  data: AuditLogRow[]
  total: number
  page: number
  limit: number
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value)
}

function buildWhere(filters: AuditLogFilters): { where: string; params: unknown[] } {
  const conditions: string[] = []
  const params: unknown[] = []
  const add = (sql: string, value: unknown): void => {
    params.push(value)
    conditions.push(sql.replace('?', `$${params.length}`))
  }
  if (filters.action) add('a.action = ?', filters.action)
  if (filters.actorUserId) add('a.actor_user_id = ?::uuid', filters.actorUserId)
  if (filters.targetType) add('a.target_type = ?', filters.targetType)
  if (filters.targetId) add('a.target_id = ?', filters.targetId)
  if (filters.from) add('a.at >= ?', filters.from)
  if (filters.to) add('a.at <= ?', filters.to)
  return { where: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '', params }
}

export class AuditLogRepository {
  /** Unknown actor ids resolve to NULL instead of failing the FK. */
  async insert(db: Pool | PoolClient, entry: AuditEntryInput): Promise<void> {
    await db.query(
      `INSERT INTO audit_log (actor_user_id, actor_type, action, target_type, target_id, ip, metadata)
       VALUES ((SELECT id FROM "user" WHERE id = $1::uuid), $2, $3, $4, $5, $6, $7::jsonb)`,
      [
        isUuid(entry.actorUserId) ? entry.actorUserId : null,
        entry.actorType,
        entry.action,
        entry.targetType ?? null,
        entry.targetId ?? null,
        entry.ip ?? null,
        JSON.stringify(entry.metadata ?? {}),
      ],
    )
  }

  async list(db: Pool | PoolClient, filters: AuditLogFilters): Promise<AuditLogPage> {
    const { where, params } = buildWhere(filters)
    const offset = (filters.page - 1) * filters.limit
    const { rows } = await db.query<AuditLogRow>(
      `SELECT a.id::text AS id, a.at, a.actor_user_id, a.actor_type, u.email AS actor_email,
              a.action, a.target_type, a.target_id, a.ip, a.metadata
       FROM audit_log a
       LEFT JOIN "user" u ON u.id = a.actor_user_id
       ${where}
       ORDER BY a.at DESC, a.id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, filters.limit, offset],
    )
    const { rows: countRows } = await db.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM audit_log a ${where}`,
      params,
    )
    return { data: rows, total: countRows[0]?.total ?? 0, page: filters.page, limit: filters.limit }
  }

  async listForUser(db: Pool | PoolClient, userId: string): Promise<AuditLogRow[]> {
    const { rows } = await db.query<AuditLogRow>(
      `SELECT a.id::text AS id, a.at, a.actor_user_id, a.actor_type, NULL::text AS actor_email,
              a.action, a.target_type, a.target_id, a.ip, a.metadata
       FROM audit_log a
       WHERE a.actor_user_id = $1::uuid
          OR (a.target_type = 'user' AND a.target_id = $1::text)
       ORDER BY a.at DESC`,
      [userId],
    )
    return rows
  }

  /** Deletes entries older than `days`; the guard trigger only allows this inside the purge flag. */
  async purgeOlderThan(db: Pool, days: number): Promise<number> {
    const client = await db.connect()
    try {
      await client.query('BEGIN')
      await client.query(`SET LOCAL ppe.audit_purge = 'on'`)
      const { rowCount } = await client.query(
        `DELETE FROM audit_log WHERE at < NOW() - ($1::int * INTERVAL '1 day')`,
        [days],
      )
      await client.query('COMMIT')
      return rowCount ?? 0
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }
}

export const auditLogRepository = new AuditLogRepository()
