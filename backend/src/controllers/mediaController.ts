import type { Request, Response } from 'express'

import { ValidationError } from '../../../shared/errors/index.js'
import pool from '../config/db.js'
import { logStructured, serializeError } from '../lib/logger.js'
import { isUuid } from '../repositories/auditLogRepository.js'
import { auditRequest } from '../services/auditLog.js'
import { type MediaPurgeScope, purgeMedia } from '../services/mediaPurge.js'
import { mediaContentType, mediaRoot, realMediaPath } from '../services/mediaStorage.js'
import { asyncHandler } from './_base.js'

const DEFAULT_CACHE_MAX_AGE_SEC = 3_600
const DEFAULT_AUDIT_SAMPLE_MINUTES = 10
const MAX_AUDIT_SAMPLE_KEYS = 5_000

const lastAuditAtByKey = new Map<string, number>()

function positiveNumberEnv(name: string, fallback: number): number {
  const parsed = Number(process.env[name]?.trim())
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

/** Express 5 wildcard params arrive as a segment array. */
function mediaKeyFromParams(req: Request): string {
  const raw = (req.params as Record<string, unknown>).path
  return Array.isArray(raw) ? raw.join('/') : String(raw ?? '')
}

/** One audit row per (actor, camera folder) per sample window keeps access logging cheap. */
function shouldAuditAccess(actorId: string, key: string, nowMs: number): boolean {
  const windowMs = positiveNumberEnv('MEDIA_AUDIT_SAMPLE_MINUTES', DEFAULT_AUDIT_SAMPLE_MINUTES) * 60_000
  const sampleKey = `${actorId}:${key.split('/')[0]}`
  const last = lastAuditAtByKey.get(sampleKey)
  if (last !== undefined && nowMs - last < windowMs) return false
  if (lastAuditAtByKey.size >= MAX_AUDIT_SAMPLE_KEYS) lastAuditAtByKey.clear()
  lastAuditAtByKey.set(sampleKey, nowMs)
  return true
}

export const getMedia = async (req: Request, res: Response): Promise<void> => {
  const key = mediaKeyFromParams(req)
  const contentType = mediaContentType(key)
  const filePath = contentType ? await realMediaPath(key, mediaRoot()) : null
  if (!contentType || !filePath) {
    res.status(404).json({ error: 'Media not found' })
    return
  }

  if (req.user && shouldAuditAccess(req.user.id, key, Date.now())) {
    void auditRequest(req, 'media.access', { type: 'media', id: key })
  }

  const maxAge = positiveNumberEnv('MEDIA_CACHE_MAX_AGE_SEC', DEFAULT_CACHE_MAX_AGE_SEC)
  res.sendFile(
    filePath,
    {
      // Keys are already validated (no leading dots); 'deny' would also reject dotted parent dirs of MEDIA_DIR.
      dotfiles: 'allow',
      cacheControl: false,
      headers: {
        'Content-Type': contentType,
        'Cache-Control': `private, max-age=${maxAge}`,
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': 'inline',
      },
    },
    (error) => {
      if (!error || res.headersSent) return
      const status = (error as { status?: number }).status === 404 ? 404 : 500
      if (status === 500) {
        logStructured('error', 'media_send_failed', serializeError(error))
      }
      res.status(status).json({ error: status === 404 ? 'Media not found' : 'Failed to read media' })
    },
  )
}

function purgeScopeFromBody(body: Record<string, unknown>): MediaPurgeScope {
  const cameraId = typeof body.camera_id === 'string' ? body.camera_id.trim() : ''
  const zoneId = typeof body.zone_id === 'string' ? body.zone_id.trim() : ''
  if (Boolean(cameraId) === Boolean(zoneId)) {
    throw new ValidationError('Provide exactly one of camera_id or zone_id')
  }
  const id = cameraId || zoneId
  if (!isUuid(id)) {
    throw new ValidationError(`${cameraId ? 'camera_id' : 'zone_id'} must be a UUID`)
  }
  return cameraId ? { cameraId } : { zoneId }
}

/** Admin: delete all stored media for one camera or zone (locked evidence kept unless include_locked). */
export const purgeMediaForScope = asyncHandler(async (req: Request, res: Response): Promise<void> => {
  const body = (req.body ?? {}) as Record<string, unknown>
  const scope = purgeScopeFromBody(body)
  const includeLocked = body.include_locked === true
  const result = await purgeMedia(pool, scope, includeLocked)
  void auditRequest(
    req,
    'media.purge',
    'cameraId' in scope ? { type: 'camera', id: scope.cameraId } : { type: 'zone', id: scope.zoneId },
    { include_locked: includeLocked, ...result },
  )
  res.json(result)
})
