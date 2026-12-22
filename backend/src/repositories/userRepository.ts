import type { Pool, PoolClient } from 'pg'

import type { ManagedUserDto } from '../../../shared/dto/auth.dto.js'

const PUBLIC_COLUMNS = `id, full_name, email, role, is_active, force_password_change, email_verified, created_at`
/** Account-state columns for admin user management; never credentials or token hashes. */
const MANAGED_COLUMNS = `${PUBLIC_COLUMNS}, locked_until, erased_at`

export type UserListFilters = {
  role?: string
  isActive?: boolean
}

export type UserInviteInput = {
  full_name: string
  email: string
  role: string
  password_hash: string
  verify_token_hash: string
  verify_expires_at: Date
}

export type UserUpdateInput = {
  full_name?: string
  role?: string
  is_active?: boolean
}

export type UserExportRow = ManagedUserDto & {
  updated_at: string
  failed_login_count: number
  locked_until: string | null
  sessions_revoked_at: string | null
  erased_at: string | null
  email_verification_expires_at: string | null
}

export type ResolvedViolationRef = {
  id: string
  kind: 'violation' | 'violation_session'
  resolved_at: string | null
}

export interface IUserRepository {
  list(db: Pool | PoolClient, filters?: UserListFilters): Promise<ManagedUserDto[]>
  findById(db: Pool | PoolClient, id: string): Promise<ManagedUserDto | null>
  findRoleById(db: Pool | PoolClient, id: string): Promise<string | null>
  createInvite(db: Pool | PoolClient, input: UserInviteInput): Promise<ManagedUserDto>
  update(db: Pool | PoolClient, id: string, input: UserUpdateInput): Promise<ManagedUserDto | null>
  updatePasswordHash(
    db: Pool | PoolClient,
    id: string,
    password_hash: string,
  ): Promise<ManagedUserDto | null>
  delete(db: Pool | PoolClient, id: string): Promise<boolean>
}

export class UserRepository implements IUserRepository {
  async list(db: Pool | PoolClient, filters: UserListFilters = {}): Promise<ManagedUserDto[]> {
    const conditions: string[] = []
    const params: Array<string | boolean> = []

    if (filters.role) {
      params.push(filters.role)
      conditions.push(`role = $${params.length}`)
    }
    if (typeof filters.isActive === 'boolean') {
      params.push(filters.isActive)
      conditions.push(`is_active = $${params.length}`)
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''

    const { rows } = await db.query<ManagedUserDto>(
      `SELECT ${MANAGED_COLUMNS}
       FROM "user"
       ${where}
       ORDER BY created_at DESC`,
      params,
    )
    return rows
  }

  async findById(db: Pool | PoolClient, id: string): Promise<ManagedUserDto | null> {
    const { rows } = await db.query<ManagedUserDto>(
      `SELECT ${MANAGED_COLUMNS} FROM "user" WHERE id = $1`,
      [id],
    )
    return rows[0] ?? null
  }

  async findRoleById(db: Pool | PoolClient, id: string): Promise<string | null> {
    const { rows } = await db.query<{ role: string }>(
      `SELECT role FROM "user" WHERE id = $1`,
      [id],
    )
    return rows[0]?.role ?? null
  }

  async createInvite(db: Pool | PoolClient, input: UserInviteInput): Promise<ManagedUserDto> {
    const { rows } = await db.query<ManagedUserDto>(
      `INSERT INTO "user" (
         full_name, email, password_hash, role, force_password_change,
         email_verified, email_verification_token_hash, email_verification_expires_at
       )
       VALUES ($1, $2, $3, $4, true, false, $5, $6)
       RETURNING ${PUBLIC_COLUMNS}`,
      [
        input.full_name,
        input.email,
        input.password_hash,
        input.role,
        input.verify_token_hash,
        input.verify_expires_at,
      ],
    )
    return rows[0]
  }

  async update(
    db: Pool | PoolClient,
    id: string,
    input: UserUpdateInput,
  ): Promise<ManagedUserDto | null> {
    const { rows } = await db.query<ManagedUserDto>(
      `UPDATE "user"
       SET full_name = COALESCE($1, full_name),
           role = COALESCE($2, role),
           is_active = COALESCE($3, is_active)
       WHERE id = $4
       RETURNING ${PUBLIC_COLUMNS}`,
      [input.full_name, input.role, input.is_active, id],
    )
    return rows[0] ?? null
  }

  async updatePasswordHash(
    db: Pool | PoolClient,
    id: string,
    password_hash: string,
  ): Promise<ManagedUserDto | null> {
    const { rows } = await db.query<ManagedUserDto>(
      `UPDATE "user"
       SET password_hash = $1, force_password_change = true
       WHERE id = $2
       RETURNING ${PUBLIC_COLUMNS}`,
      [password_hash, id],
    )
    return rows[0] ?? null
  }

  /** Bootstrap/recovery: create an active, verified admin or promote and unlock an existing one. */
  async upsertAdmin(
    db: Pool | PoolClient,
    input: { full_name: string; email: string; password_hash: string },
  ): Promise<ManagedUserDto & { created: boolean }> {
    const { rows } = await db.query<ManagedUserDto & { created: boolean }>(
      `INSERT INTO "user" (full_name, email, password_hash, role, is_active, force_password_change, email_verified)
       VALUES ($1, $2, $3, 'admin', true, false, true)
       ON CONFLICT ((lower(email))) DO UPDATE
         SET full_name = EXCLUDED.full_name,
             password_hash = EXCLUDED.password_hash,
             role = 'admin',
             is_active = true,
             force_password_change = false,
             email_verified = true,
             failed_login_count = 0,
             locked_until = NULL
       RETURNING ${PUBLIC_COLUMNS}, (xmax = 0) AS created`,
      [input.full_name, input.email, input.password_hash],
    )
    return rows[0]
  }

  async delete(db: Pool | PoolClient, id: string): Promise<boolean> {
    const { rowCount } = await db.query(`DELETE FROM "user" WHERE id = $1`, [id])
    return (rowCount ?? 0) > 0
  }

  /** Invalidates every JWT issued to the user up to now. */
  async revokeSessions(db: Pool | PoolClient, id: string): Promise<Date | null> {
    const { rows } = await db.query<{ sessions_revoked_at: Date }>(
      `UPDATE "user" SET sessions_revoked_at = NOW() WHERE id = $1 RETURNING sessions_revoked_at`,
      [id],
    )
    return rows[0]?.sessions_revoked_at ?? null
  }

  async listSessionRevocations(
    db: Pool | PoolClient,
  ): Promise<Array<{ id: string; sessions_revoked_at: Date | null }>> {
    const { rows } = await db.query<{ id: string; sessions_revoked_at: Date | null }>(
      `SELECT id, sessions_revoked_at FROM "user" WHERE sessions_revoked_at IS NOT NULL`,
    )
    return rows
  }

  /** Every stored attribute except credentials and one-time token hashes. */
  async findForExport(db: Pool | PoolClient, id: string): Promise<UserExportRow | null> {
    const { rows } = await db.query<UserExportRow>(
      `SELECT ${PUBLIC_COLUMNS}, updated_at, failed_login_count, locked_until,
              sessions_revoked_at, erased_at, email_verification_expires_at
       FROM "user" WHERE id = $1`,
      [id],
    )
    return rows[0] ?? null
  }

  async listResolvedViolationRefs(db: Pool | PoolClient, id: string): Promise<ResolvedViolationRef[]> {
    const { rows } = await db.query<ResolvedViolationRef>(
      `SELECT id, 'violation_session' AS kind, resolved_at FROM violation_session WHERE resolved_by = $1
       UNION ALL
       SELECT id, 'violation' AS kind, resolved_at FROM violation WHERE resolved_by = $1
       ORDER BY resolved_at DESC NULLS LAST`,
      [id],
    )
    return rows
  }

  /**
   * Anonymizes the account in place so foreign keys (resolved_by, audit_log)
   * stay valid: no name, no email, no credential, deactivated, sessions revoked.
   */
  async erase(db: PoolClient, id: string): Promise<ManagedUserDto | null> {
    const { rows } = await db.query<ManagedUserDto>(
      `UPDATE "user"
       SET full_name = 'Erased user',
           email = 'erased-' || id::text || '@invalid',
           password_hash = NULL,
           is_active = false,
           email_verified = false,
           email_verification_token_hash = NULL,
           email_verification_expires_at = NULL,
           force_password_change = false,
           failed_login_count = 0,
           locked_until = NULL,
           sessions_revoked_at = NOW(),
           erased_at = NOW()
       WHERE id = $1 AND erased_at IS NULL
       RETURNING ${PUBLIC_COLUMNS}`,
      [id],
    )
    if (!rows[0]) return null
    await db.query(`DELETE FROM password_reset_token WHERE user_id = $1`, [id])
    await db.query(`UPDATE audit_log SET ip = NULL WHERE actor_user_id = $1 AND ip IS NOT NULL`, [id])
    return rows[0]
  }
}

export const userRepository = new UserRepository()
