import { Router } from 'express'
import { authenticate, authenticateJwtOrInternalApiSecret, authorize } from '../middleware/auth.js'
import { createCamera, getCameras, getCamera, updateCamera, deleteCamera } from '../controllers/cameraController.js'
import { validateCreateCamera, validateUpdateCamera } from '../middleware/validate.js'

const router = Router()

/**
 * @swagger
 * /api/cameras:
 *   post:
 *     summary: Create a new camera
 *     tags: [Cameras]
 *     security:
 *       - cookieAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [zone_id, name]
 *             properties:
 *               zone_id:
 *                 type: string
 *               name:
 *                 type: string
 *               ip_address:
 *                 type: string
 *               status:
 *                 type: string
 *     responses:
 *       201:
 *         description: Camera created successfully
 *       400:
 *         description: Bad request
 */
router.post('/', authenticate, authorize('admin'), validateCreateCamera, createCamera)

/**
 * @swagger
 * /api/cameras:
 *   get:
 *     summary: Get all cameras
 *     tags: [Cameras]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - in: query
 *         name: zone_id
 *         schema:
 *           type: string
 *         description: Zone ID
 *     responses:
 *       200:
 *         description: List of cameras
 *       500:
 *         description: Server error
 */
router.get('/', authenticateJwtOrInternalApiSecret, getCameras)

/**
 * @swagger
 * /api/cameras/{id}:
 *   get:
 *     summary: Get camera by ID
 *     tags: [Cameras]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         schema:
 *           type: string
 *         required: true
 *         description: Camera ID
 *     responses:
 *       200:
 *         description: Camera information retrieved successfully
 *       404:
 *         description: Camera not found
 */
router.get('/:id', authenticate, getCamera)

/**
 * @swagger
 * /api/cameras/{id}:
 *   put:
 *     summary: Update camera information
 *     tags: [Cameras]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         schema:
 *           type: string
 *         required: true
 *         description: Camera ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               zone_id:
 *                 type: string
 *               name:
 *                 type: string
 *               ip_address:
 *                 type: string
 *               status:
 *                 type: string
 *     responses:
 *       200:
 *         description: Camera information updated successfully
 *       404:
 *         description: Camera not found
 */
router.put('/:id', authenticate, authorize('admin'), validateUpdateCamera, updateCamera)

/**
 * @swagger
 * /api/cameras/{id}:
 *   delete:
 *     summary: Delete a camera
 *     tags: [Cameras]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         schema:
 *           type: string
 *         required: true
 *         description: Camera ID
 *     responses:
 *       200:
 *         description: Camera deleted successfully
 *       404:
 *         description: Camera not found
 */
router.delete('/:id', authenticate, authorize('admin'), deleteCamera)

export default router
