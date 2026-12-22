import type { Pool, PoolClient } from 'pg'

import type { WebhookDto } from '../../../shared/dto/webhook.dto.js'
import { encryptSecret, isEncrypted } from '../lib/dataEncryption.js'

const PUBLIC_COLUMNS = `id, name, url, is_active, created_at`

export type WebhookCreateInput = {
  name: string
  url: string
  secret?: string | null
  is_active?: boolean | null
}

export type WebhookUpdateInput = {
  name?: string
  url?: string
  secret?: string | null
  is_active?: boolean | null
}

export interface IWebhookRepository {
  list(db: Pool | PoolClient): Promise<WebhookDto[]>
  create(db: Pool | PoolClient, input: WebhookCreateInput): Promise<WebhookDto>
  update(db: Pool | PoolClient, id: string, input: WebhookUpdateInput): Promise<WebhookDto | null>
  delete(db: Pool | PoolClient, id: string): Promise<boolean>
  listActiveTargets(db: Pool | PoolClient): Promise<WebhookTarget[]>
  encryptPlaintextSecrets(db: Pool | PoolClient): Promise<number>
}

export type WebhookTarget = { url: string; secret: string | null }

const encryptOptional = (secret: string | null | undefined): string | null | undefined =>
  secret ? encryptSecret(secret) : secret

export class WebhookRepository implements IWebhookRepository {
  async list(db: Pool | PoolClient): Promise<WebhookDto[]> {
    const { rows } = await db.query<WebhookDto>(
      `SELECT ${PUBLIC_COLUMNS}
       FROM alert_webhook
       ORDER BY created_at DESC`,
    )
    return rows
  }

  async create(db: Pool | PoolClient, input: WebhookCreateInput): Promise<WebhookDto> {
    const { rows } = await db.query<WebhookDto>(
      `INSERT INTO alert_webhook (name, url, secret, is_active)
       VALUES ($1, $2, $3, COALESCE($4, true))
       RETURNING ${PUBLIC_COLUMNS}`,
      [input.name, input.url, encryptOptional(input.secret) ?? null, input.is_active ?? null],
    )
    return rows[0]
  }

  async update(
    db: Pool | PoolClient,
    id: string,
    input: WebhookUpdateInput,
  ): Promise<WebhookDto | null> {
    const { rows } = await db.query<WebhookDto>(
      `UPDATE alert_webhook
       SET name = COALESCE($1, name),
           url = COALESCE($2, url),
           secret = COALESCE($3, secret),
           is_active = COALESCE($4, is_active)
       WHERE id = $5
       RETURNING ${PUBLIC_COLUMNS}`,
      [input.name, input.url, encryptOptional(input.secret), input.is_active, id],
    )
    return rows[0] ?? null
  }

  async delete(db: Pool | PoolClient, id: string): Promise<boolean> {
    const { rowCount } = await db.query(`DELETE FROM alert_webhook WHERE id = $1`, [id])
    return (rowCount ?? 0) > 0
  }

  async listActiveTargets(db: Pool | PoolClient): Promise<WebhookTarget[]> {
    const { rows } = await db.query<WebhookTarget>(
      `SELECT url, secret FROM alert_webhook WHERE is_active = true`,
    )
    return rows
  }

  /** One-time upgrade of rows written before encryption existed; no-op without a key. */
  async encryptPlaintextSecrets(db: Pool | PoolClient): Promise<number> {
    const { rows } = await db.query<{ id: string; secret: string }>(
      `SELECT id, secret FROM alert_webhook WHERE secret IS NOT NULL AND secret <> ''`,
    )
    let updated = 0
    for (const row of rows) {
      if (isEncrypted(row.secret)) continue
      const encrypted = encryptSecret(row.secret)
      if (encrypted === row.secret) return updated
      await db.query(`UPDATE alert_webhook SET secret = $1 WHERE id = $2 AND secret = $3`, [
        encrypted,
        row.id,
        row.secret,
      ])
      updated += 1
    }
    return updated
  }
}

export const webhookRepository = new WebhookRepository()
