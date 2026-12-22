import { Router } from 'express'

import { getMedia } from '../controllers/mediaController.js'
import { authenticateJwtOrInternalApiSecret } from '../middleware/auth.js'

const router = Router()

/**
 * @swagger
 * /api/media/{path}:
 *   get:
 *     summary: Stream a stored snapshot, thumbnail, or clip from the local media volume
 *     description: >
 *       Accepts a Bearer JWT, the access_token cookie (so <img>/<video> tags work),
 *       or the internal service secret. Paths are `<camera_id>/<file>`.
 *     tags: [Media]
 *     security:
 *       - cookieAuth: []
 *     responses:
 *       200:
 *         description: File contents with the matching content type
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Media not found
 */
router.get('/*path', authenticateJwtOrInternalApiSecret, getMedia)

export default router
