import { Router } from 'express'
import {
  authenticate,
  authenticateJwtOrInternalApiSecret,
  authorize,
  requireInternalApiSecret,
} from '../middleware/auth.js'
import { postCameraConnectionReport } from '../controllers/cameraConnectivityController.js'
import { purgeMediaForScope } from '../controllers/mediaController.js'
import { activateModel, getModels, rollbackModel } from '../controllers/modelController.js'
import { getSystemStatus, postServiceHeartbeat } from '../controllers/systemController.js'
import {
  getConfidenceMin,
  updateConfidenceMin,
} from '../controllers/systemSettingsController.js'

const router = Router()

router.get('/status', authenticate, getSystemStatus)
router.post('/heartbeat', requireInternalApiSecret, postServiceHeartbeat)
router.post('/cameras/connection-report', requireInternalApiSecret, postCameraConnectionReport)

// Read is open to JWT users (admins/supervisors) and internal services so the
// ingestion worker can pull the global threshold via its existing secret.
router.get('/settings/confidence-min', authenticateJwtOrInternalApiSecret, getConfidenceMin)
router.patch('/settings/confidence-min', authenticate, authorize('admin'), updateConfidenceMin)

/**
 * @swagger
 * /api/system/models:
 *   get:
 *     summary: Detection model state (admin)
 *     description: |
 *       `{ active: {version, filename, classes, unmapped_classes} | null,
 *          persisted: {filename} | null, available: {weights_dir, files[]} | null,
 *          loaded: [...], inference_ok: boolean }`
 *     tags: [System]
 * /api/system/models/activate:
 *   post:
 *     summary: Activate a weights file on inference and persist it as the preferred model (admin)
 *     tags: [System]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema: { type: object, properties: { filename: { type: string } }, required: [filename] }
 * /api/system/models/rollback:
 *   post:
 *     summary: Roll inference back to the previously active model and persist it (admin)
 *     tags: [System]
 */
router.get('/models', authenticate, authorize('admin'), getModels)
router.post('/models/activate', authenticate, authorize('admin'), activateModel)
router.post('/models/rollback', authenticate, authorize('admin'), rollbackModel)

/**
 * @swagger
 * /api/system/media/purge:
 *   post:
 *     summary: Delete stored snapshots/videos for one camera or zone (admin)
 *     tags: [System]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               camera_id: { type: string, format: uuid }
 *               zone_id: { type: string, format: uuid }
 *               include_locked: { type: boolean, default: false }
 *     responses:
 *       200:
 *         description: "{ camera_ids, rows_cleared, files_deleted }"
 */
router.post('/media/purge', authenticate, authorize('admin'), purgeMediaForScope)

export default router
