import { Router } from 'express'

import { getAuditLog } from '../controllers/auditLogController.js'
import { authenticate, authorize } from '../middleware/auth.js'

const router = Router()

/**
 * @swagger
 * /api/audit-log:
 *   get:
 *     summary: Paginated audit trail (admin only, newest first)
 *     tags: [Audit]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 50, maximum: 200 } }
 *       - { in: query, name: action, schema: { type: string } }
 *       - { in: query, name: actor_user_id, schema: { type: string, format: uuid } }
 *       - { in: query, name: target_type, schema: { type: string } }
 *       - { in: query, name: target_id, schema: { type: string } }
 *       - { in: query, name: from, schema: { type: string, format: date-time } }
 *       - { in: query, name: to, schema: { type: string, format: date-time } }
 *     responses:
 *       200:
 *         description: "{ data: AuditLogRow[], total, page, limit }"
 */
router.get('/', authenticate, authorize('admin'), getAuditLog)

export default router
