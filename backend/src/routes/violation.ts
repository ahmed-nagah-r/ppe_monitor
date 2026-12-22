import { Router } from 'express'
import {
  authenticate,
  authorize,
  authorizeViolationResolver,
  requireInternalApiSecret,
} from '../middleware/auth.js'
import {
  validateBulkReviewViolations,
  validateCreateViolation,
  validateReviewViolation,
  validateSnapshotLock,
  validateUpdateViolationMedia,
} from '../middleware/validate.js'
import {
  bulkReviewViolations,
  createViolation,
  setViolationSnapshotLock,
  getViolationAnalytics,
  getViolations,
  getViolationById,
  updateViolation,
  updateViolationMedia,
  deleteViolation,
} from '../controllers/violationController.js'

const router = Router()

/**
 * @swagger
 * /api/violations:
 *   post:
 *     summary: Create a new violation event (ingestion/internal)
 *     tags: [Violations]
 *     security:
 *       - internalApiSecret: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [missing_ppe]
 *             properties:
 *               camera_id:
 *                 type: string
 *                 nullable: true
 *               zone_id:
 *                 type: string
 *                 nullable: true
 *               missing_ppe:
 *                 type: array
 *                 items:
 *                   type: string
 *                 example: [helmet, vest]
 *               snapshot_url:
 *                 type: string
 *                 nullable: true
 *               confidence:
 *                 type: number
 *                 nullable: true
 *               detected_at:
 *                 type: string
 *                 format: date-time
 *               event_id:
 *                 type: string
 *                 description: Inference event id (idempotent upsert on conflict)
 *               identity_fingerprint:
 *                 type: string
 *                 description: 16-char hex (64-bit) person-crop fingerprint for dedupe when zone_id is set
 *     responses:
 *       201:
 *         description: New violation row created (body is the violation DTO)
 *       200:
 *         description: Deduplicated — same zone/recent window/similar fingerprint; body includes canonical_event_id
 *       400:
 *         description: Bad request
 */
router.post('/', requireInternalApiSecret, validateCreateViolation, createViolation)

/**
 * @swagger
 * /api/violations:
 *   get:
 *     summary: Get paginated violations with optional filters
 *     tags: [Violations]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - in: query
 *         name: camera_id
 *         schema:
 *           type: string
 *         description: Filter by camera ID
 *       - in: query
 *         name: zone_id
 *         schema:
 *           type: string
 *         description: Filter by zone ID
 *       - in: query
 *         name: missing_ppe
 *         schema:
 *           type: string
 *         description: Repeatable PPE filter (`?missing_ppe=helmet&missing_ppe=vest`)
 *       - in: query
 *         name: q
 *         schema:
 *           type: string
 *         description: Search by id/camera/zone/PPE
 *       - in: query
 *         name: resolved
 *         schema:
 *           type: boolean
 *         description: true for resolved only, false for open only
 *       - in: query
 *         name: snapshot_locked
 *         schema:
 *           type: boolean
 *         description: true for locked snapshots only, false for unlock/prunable only
 *       - in: query
 *         name: from
 *         schema:
 *           type: string
 *           format: date-time
 *       - in: query
 *         name: to
 *         schema:
 *           type: string
 *           format: date-time
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Paginated violations
 *       500:
 *         description: Server error
 */
router.get('/analytics', authenticate, getViolationAnalytics)
router.get('/', authenticate, getViolations)
router.patch(
  '/',
  authenticate,
  authorizeViolationResolver,
  validateBulkReviewViolations,
  bulkReviewViolations,
)

/**
 * @swagger
 * /api/violations/{id}:
 *   get:
 *     summary: Get violation by ID
 *     tags: [Violations]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         schema:
 *           type: string
 *         required: true
 *         description: Violation ID
 *     responses:
 *       200:
 *         description: Violation information retrieved successfully
 *       404:
 *         description: Violation not found
 *       500:
 *         description: Server error 
 */
router.get('/:id', authenticate, getViolationById)

/**
 * @swagger
 * /api/violations/{id}/review:
 *   patch:
 *     summary: Review a single violation (confirm or dismiss)
 *     tags: [Violations]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         schema:
 *           type: string
 *         required: true
 *         description: Violation ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [status]
 *             properties:
 *               status:
 *                 type: string
 *                 enum: [confirmed, dismissed]
 *     responses:
 *       200:
 *         description: Violation reviewed successfully
 *       400:
 *         description: Bad request
 *       404:
 *         description: Violation not found
 */
/**
 * @swagger
 * /api/violations/by-event/{event_id}/media:
 *   patch:
 *     summary: Attach video / thumbnail / late snapshot URLs to an existing violation
 *     description: |
 *       Internal endpoint called by the ingestion worker once the deferred
 *       MP4 evidence (and final thumbnail) have been encoded and uploaded.
 *       The original POST creates the row at event start with the immediate
 *       snapshot; this PATCH attaches the media without creating duplicates.
 *     tags: [Violations]
 *     security:
 *       - internalApiSecret: []
 *     parameters:
 *       - in: path
 *         name: event_id
 *         schema:
 *           type: string
 *         required: true
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               video_url:
 *                 type: string
 *               thumbnail_url:
 *                 type: string
 *               snapshot_url:
 *                 type: string
 *     responses:
 *       200:
 *         description: Media attached successfully
 *       400:
 *         description: Bad request
 *       404:
 *         description: No violation matches event_id
 */
router.patch(
  '/by-event/:event_id/media',
  requireInternalApiSecret,
  validateUpdateViolationMedia,
  updateViolationMedia,
)

router.patch(
  '/:id/review',
  authenticate,
  authorizeViolationResolver,
  validateReviewViolation,
  updateViolation,
)
router.patch(
  '/:id/snapshot-lock',
  authenticate,
  authorize('admin'),
  validateSnapshotLock,
  setViolationSnapshotLock,
)

/**
 * @swagger
 * /api/violations/{id}:
 *   delete:
 *     summary: Delete a violation
 *     tags: [Violations]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         schema:
 *           type: string
 *         required: true
 *         description: Violation ID
 *     responses:
 *       200:
 *         description: Violation deleted successfully
 *       404:
 *         description: Violation not found
 */
router.delete('/:id', authenticate, authorize('admin'), deleteViolation)

export default router
