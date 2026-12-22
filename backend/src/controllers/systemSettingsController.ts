import { Request, Response } from 'express'
import pool from '../config/db.js'
import { auditRequest } from '../services/auditLog.js'
import { sendInternalError } from './_base.js'

const CONFIDENCE_MIN_KEY = 'confidence_min'
const CONFIDENCE_MIN_FLOOR = 0.05
const CONFIDENCE_MIN_CEIL = 1.0
const CONFIDENCE_MIN_DEFAULT = 0.35

interface SystemSettingRow {
  value: unknown
  updated_at: string
  updated_by: string | null
}

function parseConfidence(raw: unknown): number {
  if (raw === null || typeof raw === 'undefined') {
    return CONFIDENCE_MIN_DEFAULT
  }
  const value = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(value)) {
    return CONFIDENCE_MIN_DEFAULT
  }
  return Math.max(CONFIDENCE_MIN_FLOOR, Math.min(CONFIDENCE_MIN_CEIL, value))
}

export const getConfidenceMin = async (req: Request, res: Response): Promise<void> => {
  try {
    const { rows } = await pool.query<SystemSettingRow>(
      `SELECT value, updated_at, updated_by
       FROM system_setting
       WHERE key = $1`,
      [CONFIDENCE_MIN_KEY],
    )
    const row = rows[0]
    if (!row) {
      res.json({
        value: CONFIDENCE_MIN_DEFAULT,
        updated_at: null,
        updated_by: null,
      })
      return
    }
    res.json({
      value: parseConfidence(row.value),
      updated_at: row.updated_at,
      updated_by: row.updated_by,
    })
  } catch (err) {
    sendInternalError(req, res, err)
  }
}

export const updateConfidenceMin = async (req: Request, res: Response): Promise<void> => {
  try {
    const raw = (req.body ?? {}).value
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      res.status(400).json({ error: 'value must be a finite number' })
      return
    }
    if (raw < CONFIDENCE_MIN_FLOOR || raw > CONFIDENCE_MIN_CEIL) {
      res.status(400).json({
        error: `value must be between ${CONFIDENCE_MIN_FLOOR} and ${CONFIDENCE_MIN_CEIL}`,
      })
      return
    }
    const updatedBy = req.user?.id ?? null
    const { rows } = await pool.query<SystemSettingRow>(
      `INSERT INTO system_setting (key, value, updated_at, updated_by)
       VALUES ($1, $2::jsonb, NOW(), $3)
       ON CONFLICT (key)
       DO UPDATE SET value = EXCLUDED.value,
                     updated_at = NOW(),
                     updated_by = EXCLUDED.updated_by
       RETURNING value, updated_at, updated_by`,
      [CONFIDENCE_MIN_KEY, JSON.stringify(raw), updatedBy],
    )
    const row = rows[0]
    void auditRequest(req, 'settings.update', { type: 'system_setting', id: CONFIDENCE_MIN_KEY }, {
      value: raw,
    })
    res.json({
      value: parseConfidence(row?.value),
      updated_at: row?.updated_at ?? null,
      updated_by: row?.updated_by ?? null,
    })
  } catch (err) {
    sendInternalError(req, res, err)
  }
}
